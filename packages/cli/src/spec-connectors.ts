/**
 * Spec connectors — the SDD tools a project may already run, behind one
 * `specs` facade. Detection is project-layout (`matchDir`), never remote:
 * speckit's `.specify/` and openspec's `openspec/` claim their repos;
 * native `specs/` claims its configured dir and is also the fallback.
 * `agent` never matches — it is an explicit `connectors.specs: "agent"`
 * pick for projects that want the policy without any tool.
 *
 * For external tools the bead ↔ spec link is the `spec:` reference in
 * the bead description — specState checks it before asking the facade,
 * so every tool's hasSpec only answers "does this tool see a file for
 * this id".
 *
 * The `brose` connector (Brotocol spec protocol + Brose templates,
 * `@broject/spec`) registers last in connectors.ts — `native` defers
 * to it on `*.spec.md` trees via matchDir. The legacy spec-dir index
 * helpers it shares with `native` live in `@broject/spec`.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  facade,
  loadConfig,
  type Connector,
  type SpecNode,
  type SpecStore,
  type TaskStore,
} from '@broject/core';
import {
  findSpec,
  hasSpecDoc,
  hasSpecFile,
  indexSpecDir,
  repoRoot,
  specDirAbs,
  specFilePath,
  specScope,
  validBeadId,
  nativeStatuses,
  resolveNativeStatus,
} from '@broject/spec';

/** Scaffold body — optional parent edge for spec-of-specs trees. */
function scaffoldBody(id: string, title: string, parent?: string): string {
  const fm = parent ? `---\nparent: ${parent}\n---\n\n` : '';
  return `${fm}# ${id} — ${title || 'spec'}\n\n## Problem\n\n## Design\n\n## Plan\n\n- [ ] …\n`;
}

function readStatusBeads(store: TaskStore): {
  rows?: Array<{ id: string; status?: string; title?: string }>;
  backend?: string;
} {
  try {
    return {
      rows: store.list({ all: true, limit: 0 }).map(bead => ({
        id: bead.id,
        status: bead.status,
        title: bead.title,
      })),
      backend: 'tasks',
    };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return {};
  }
}

// --- native: <sdd.dir>/<bead-id>.md -------------------------------------------

export const nativeSpecConnector: Connector = {
  name: 'native',
  // native defers to a recognized tool layout — a speckit repo carries
  // both `.specify/` and a `specs/` dir; sdd.dir existing must not outbid
  // the tool that owns it. Bare repos still fall to native via order.
  matchDir: dir => {
    const root = repoRoot(dir);
    if (existsSync(join(root, '.specify')) || existsSync(join(root, 'openspec'))) {
      return false;
    }
    const base = specDirAbs(dir, loadConfig(dir).sdd.dir);
    // a tree carrying *.spec.md belongs to the brose connector — its
    // merged view still serves the legacy files beside them
    return base !== null && existsSync(base) && !hasSpecDoc(base);
  },
  specs(ctx) {
    const { dir: specDir } = loadConfig(ctx.dir).sdd;
    const root = ctx.dir;
    return {
      // no index cache: a spec file can appear between calls in one
      // store's lifetime (agent writes it, next hasSpec must see it).
      // Specs dirs are tens of small files — a rescan is sub-ms.
      hasSpec: id => hasSpecFile(root, specDir, id),
      scaffold(id, opts) {
        const base = specDirAbs(root, specDir);
        if (base === null) {
          throw new Error(`sdd.dir "${specDir}" escapes the repo root — fix bro.config.json`);
        }
        // a dir-spec parent takes the child positionally — location is
        // the edge, so no parent: frontmatter is needed. A flat-file or
        // absent parent gets the frontmatter edge instead.
        const parent = opts.parent === undefined ? undefined : findSpec(root, specDir, opts.parent);
        // specs resolve at any depth — a same-id file elsewhere in the
        // tree is a collision, not a free slot at the root
        const existing = findSpec(root, specDir, id);
        if (existing !== undefined) {
          throw new Error(
            `a spec for "${id}" already exists at ${existing.path} — refusing to duplicate`
          );
        }
        const path =
          parent?.dirSpec === true
            ? join(dirname(parent.abs), `${id}.spec.md`)
            : specFilePath(root, specDir, id)!;
        if (existsSync(path)) {
          throw new Error(`${path} already exists — refusing to overwrite`);
        }
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(
          // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
          path,
          scaffoldBody(id, opts.title ?? '', parent?.dirSpec === true ? undefined : opts.parent)
        );
        return path;
      },
      remedy: id =>
        `write ${specDir}/${id}.spec.md (\`bro spec new ${id}\`), add a spec: link, or label 'trivial'`,
      policy: () =>
        `spec before code — ${specDir}/<id>.spec.md or <id>/ dir, or a spec: link in the bead (exempt: chore / molecule / 'trivial' / 'debt')`,
      // the tool's explicit scope only — `scope:` frontmatter on the
      // resolved spec file; the commit-refs fallback is the drift
      // engine's, not the connector's
      scope: id => {
        const node = findSpec(root, specDir, id);
        if (node === undefined) {
          return null;
        }
        const entries = specScope(node.abs);
        return entries.length === 0 ? null : entries;
      },
      resolve: id => resolveNativeStatus(specDirAbs(root, loadConfig(root).sdd.dir) ?? root, id),
      list: filter => {
        const nativeRoot = specDirAbs(root, loadConfig(root).sdd.dir) ?? root;
        const taskStore = facade('tasks', { dir: root }, { prefer: loadConfig(root).connectors });
        const beads = readStatusBeads(taskStore);
        const rows = nativeStatuses(nativeRoot, {
          config: { root },
          beads: beads.rows,
          beadBackend: beads.backend,
        });
        return rows.filter(
          row =>
            (filter?.lifecycle === undefined || row.lifecycle === filter.lifecycle) &&
            (filter?.conformance === undefined ||
              row.conformance.assessment === filter.conformance) &&
            (filter?.readiness === undefined || row.readiness.state === filter.readiness) &&
            (filter?.cited === undefined || (row.reachability.state === 'cited') === filter.cited)
        );
      },
      status: id => {
        const nativeRoot = specDirAbs(root, loadConfig(root).sdd.dir) ?? root;
        const resolved = resolveNativeStatus(nativeRoot, id);
        return nativeStatuses(nativeRoot).find(row => row.id === resolved?.id);
      },
      tree() {
        const base = specDirAbs(root, specDir);
        if (base === null || !existsSync(base)) {
          return [];
        }
        const nodes: SpecNode[] = indexSpecDir(base, specDir).map(
          ({ abs: _a, dirSpec: _d, ...n }) => n
        );
        return nodes.sort((a, b) => a.id.localeCompare(b.id));
      },
    } satisfies SpecStore;
  },
};

// --- speckit: .specify/ + specs/<NNN>-<slug>/spec.md ----------------------------

/** Speckit features live in `specs/<NNN>-<slug>/spec.md` — beads reach
 *  them through `spec:` links; a feature dir NAMING the bead also counts
 *  (`specs/012-bro-xk0/spec.md` adopts bead bro-xk0). */
export const speckitConnector: Connector = {
  name: 'speckit',
  matchDir: dir => existsSync(join(repoRoot(dir), '.specify')),
  specs(ctx) {
    const root = repoRoot(ctx.dir);
    const featuresDir = join(root, 'specs');
    const featureFor = (id: string): SpecNode | undefined => {
      if (!validBeadId(id)) {
        return undefined;
      }
      try {
        for (const d of readdirSync(featuresDir)) {
          // exact or -<id> suffix: `b10` must not satisfy `b1`
          if ((d === id || d.endsWith(`-${id}`)) && existsSync(join(featuresDir, d, 'spec.md'))) {
            return { id, path: join('specs', d, 'spec.md') };
          }
        }
      } catch {
        // no specs/ dir — speckit not scaffolded yet
      }
      return undefined;
    };
    return {
      hasSpec: id => featureFor(id) !== undefined,
      remedy: () =>
        'run the speckit flow (/speckit.specify) and link the bead: `spec: specs/<NNN>-<slug>/spec.md` in its description',
      policy: () =>
        'spec before code — speckit features in specs/<NNN>-<slug>/spec.md, linked from the bead via spec:',
      tree() {
        const nodes: SpecNode[] = [];
        try {
          for (const d of readdirSync(featuresDir)) {
            const spec = join(featuresDir, d, 'spec.md');
            if (existsSync(spec)) {
              nodes.push({ id: d, path: join('specs', d, 'spec.md') });
            }
          }
        } catch {
          // fail-open
        }
        return nodes.sort((a, b) => a.id.localeCompare(b.id));
      },
    } satisfies SpecStore;
  },
};

// --- openspec: openspec/changes/<id>/ + openspec/specs/ --------------------------

/** OpenSpec: a change under `openspec/changes/` named for the bead (or
 *  `openspec.spec.md` linked via spec:) counts during work; shipped
 *  capabilities under `openspec/specs/` are the stable spec layer. */
export const openspecConnector: Connector = {
  name: 'openspec',
  matchDir: dir => existsSync(join(repoRoot(dir), 'openspec')),
  specs(ctx) {
    const root = repoRoot(ctx.dir);
    const changesDir = join(root, 'openspec', 'changes');
    const shippedDir = join(root, 'openspec', 'specs');
    const list = (base: string, leaf: string): SpecNode[] => {
      const out: SpecNode[] = [];
      try {
        for (const d of readdirSync(base)) {
          if (existsSync(join(base, d, leaf))) {
            out.push({ id: d, path: join(base.slice(root.length + 1), d, leaf) });
          }
        }
      } catch {
        // fail-open
      }
      return out;
    };
    return {
      hasSpec: id =>
        validBeadId(id) &&
        (existsSync(join(changesDir, id, 'proposal.md')) ||
          existsSync(join(shippedDir, id, 'spec.md'))),
      remedy: () =>
        'open an openspec change named for the bead (`openspec` CLI → openspec/changes/<id>/proposal.md), or add a spec: link',
      policy: () =>
        'spec before code — openspec change in openspec/changes/<id>/proposal.md, or a spec: link in the bead',
      tree: () => [...list(shippedDir, 'spec.md'), ...list(changesDir, 'proposal.md')],
    } satisfies SpecStore;
  },
};

// --- agent: policy without a tool ----------------------------------------------

/** `agent` — SDD enforced by instruction only: no tool owns spec files,
 *  so the connector contributes policy text and the `spec:` link is the
 *  only evidence path. Explicit config pick, never detected. */
export const agentSpecConnector: Connector = {
  name: 'agent',
  specs: () =>
    ({
      hasSpec: () => false,
      remedy: () =>
        'write the design doc first, then add `spec: <path-or-url>` to the bead description',
      policy: () =>
        "spec before code — write the design down first and link it via spec: in the bead (exempt: chore / molecule / 'trivial' / 'debt')",
      tree: () => [],
    }) satisfies SpecStore,
};

export const SPEC_CONNECTORS = [
  nativeSpecConnector,
  speckitConnector,
  openspecConnector,
  agentSpecConnector,
];
