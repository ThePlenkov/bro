/**
 * mirror-github-recovery — BRO-72 marker and external-ref recovery. Recovery
 * evidence is exact and ordered: durable mapping first (the caller checks it),
 * then a unique generated marker, then a canonical externalRef in the target
 * repository. Titles are never evidence.
 */
import { extractMirrorBodyMarkers } from './mirror-github-format.ts';
import {
  mirrorProjectionItem,
  upsertMirrorProjectionItem,
  type MirrorGitHubProjectedItemV1,
  type MirrorGitHubProjectionStateV1,
  type MirrorGitHubProjectionStore,
} from './mirror-github-state.ts';
import type { MirrorGitHubRuntime } from './mirror-github-runtime.ts';
import type { MirrorEventV1 } from './mirror-event.ts';
import {
  MirrorProjectionFailure,
  parseMirrorExternalIssueRef,
  type RemoteIssue,
} from './mirror-github-types.ts';

interface RecoveryScan {
  byBackend: Map<string, RemoteIssue[]>;
  markerBackendsById: Map<string, Set<string>>;
  byNumber: Map<number, RemoteIssue>;
}

export interface MirrorRecoveryOptions {
  runtime: MirrorGitHubRuntime;
  projectionStore: MirrorGitHubProjectionStore;
  recoverByMarker?: boolean;
}

function emptyScan(): RecoveryScan {
  return { byBackend: new Map(), markerBackendsById: new Map(), byNumber: new Map() };
}

function backendMarkerKey(input: { backend: string; id: string }): string {
  return `${input.backend}\u0000${input.id}`;
}

/** Repository scan plus exact adoption rules for one drain. */
export class MirrorRecoveryScanner {
  private readonly runtime: MirrorGitHubRuntime;
  private readonly projectionStore: MirrorGitHubProjectionStore;
  private readonly recoverByMarker: boolean;
  private scanCache: RecoveryScan | undefined;

  constructor(options: MirrorRecoveryOptions) {
    this.runtime = options.runtime;
    this.projectionStore = options.projectionStore;
    this.recoverByMarker = options.recoverByMarker ?? true;
  }

  reset(): void {
    this.scanCache = undefined;
  }

  private recordMarker(
    scan: RecoveryScan,
    row: RemoteIssue,
    marker: { backend: string; id: string }
  ): void {
    const key = backendMarkerKey(marker);
    scan.byBackend.set(key, [...(scan.byBackend.get(key) ?? []), row]);
    const backends = scan.markerBackendsById.get(marker.id) ?? new Set<string>();
    backends.add(marker.backend);
    scan.markerBackendsById.set(marker.id, backends);
  }

  private async scan(event: MirrorEventV1): Promise<RecoveryScan> {
    if (this.scanCache !== undefined) return this.scanCache;
    const rows = (
      await this.runtime.readPaginatedIssues({
        event,
        operationClass: 'recovery',
        stage: 'scan-issues',
        path: `${this.runtime.repoPath()}/issues?state=all`,
      })
    ).filter(issue => !issue.pullRequest);
    const scan = emptyScan();
    for (const row of rows) {
      scan.byNumber.set(row.number, row);
      for (const marker of extractMirrorBodyMarkers({ value: row.body })) {
        this.recordMarker(scan, row, marker);
      }
    }
    this.scanCache = scan;
    return scan;
  }

  private markerConflict(event: MirrorEventV1, stage: string): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'recovery',
      stage,
      code: 'mirror.duplicate_marker',
      failureClass: 'duplicate-marker',
      remediation:
        'choose one canonical GitHub issue manually, remove conflicting bro mirror markers, then run full reconciliation',
    });
  }

  validateIssueMarker(event: MirrorEventV1, issue: RemoteIssue): void {
    const markers = extractMirrorBodyMarkers({ value: issue.body });
    if (markers.length === 0) return;
    const first = markers.at(0);
    const valid = [
      markers.length === 1,
      first?.backend === event.backend,
      first?.id === event.subject.id,
    ];
    if (!valid.every(Boolean)) throw this.markerConflict(event, 'verify-issue-marker');
  }

  adoptRemoteIssue(event: MirrorEventV1, issue: RemoteIssue): MirrorGitHubProjectedItemV1 {
    return this.projectionStore.mutate(state => {
      const item = upsertMirrorProjectionItem(state, event.subject.id);
      item.issueId = issue.id;
      item.issueNumber = issue.number;
      item.nodeId = issue.nodeId;
      return { state, value: structuredClone(item) };
    });
  }

  private markerMatch(event: MirrorEventV1, scan: RecoveryScan): RemoteIssue | undefined {
    const backends = scan.markerBackendsById.get(event.subject.id);
    if (backends === undefined) return undefined;
    if (backends.size !== 1) throw this.markerConflict(event, 'scan-repository-markers');
    if (!backends.has(event.backend)) throw this.markerConflict(event, 'scan-repository-markers');
    const rows =
      scan.byBackend.get(backendMarkerKey({ backend: event.backend, id: event.subject.id })) ?? [];
    if (rows.length > 1) throw this.markerConflict(event, 'scan-repository-markers');
    return rows.at(0);
  }

  private externalRefNumber(event: MirrorEventV1): number | undefined {
    if (!('externalRef' in event.subject) || event.subject.externalRef === undefined) {
      return undefined;
    }
    return parseMirrorExternalIssueRef({
      externalRef: event.subject.externalRef,
      repository: this.runtime.config.repository,
      apiUrl: this.runtime.config.apiUrl,
    });
  }

  private missingExternal(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'recovery',
      stage: 'adopt-external-ref',
      code: 'mirror.missing_remote',
      failureClass: 'missing-remote',
      remediation:
        'restore the external-ref GitHub issue or remove the stale backend external reference, then run full reconciliation',
    });
  }

  private externalRefMatch(event: MirrorEventV1, scan: RecoveryScan): RemoteIssue | undefined {
    const number = this.externalRefNumber(event);
    if (number === undefined) return undefined;
    const external = scan.byNumber.get(number);
    if (external === undefined) throw this.missingExternal(event);
    const markers = extractMirrorBodyMarkers({ value: external.body });
    if (markers.length > 0) throw this.markerConflict(event, 'verify-external-ref-marker');
    return external;
  }

  /** Return adoption evidence only when durable state has no mapping. The
   *  object projector owns reading the adopted/current issue afterwards. */
  async recoverRemoteIssue(input: {
    event: MirrorEventV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): Promise<RemoteIssue | undefined> {
    const mapped = mirrorProjectionItem(input.projectionState, input.event.subject.id);
    if (mapped?.issueNumber !== undefined) return undefined;
    if (!this.recoverByMarker) return undefined;
    const scan = await this.scan(input.event);
    const marker = this.markerMatch(input.event, scan);
    const externalNumber = this.externalRefNumber(input.event);
    if (marker !== undefined) {
      if (externalNumber !== undefined && externalNumber !== marker.number) {
        throw this.markerConflict(input.event, 'verify-external-ref-agreement');
      }
      return marker;
    }
    return this.externalRefMatch(input.event, scan);
  }
}
