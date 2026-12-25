import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  facade,
  registerConnector,
  type ApprovalVerdict,
  type ReviewThreadMutationOutcome,
} from '@broject/core';
import { githubConnector, githubReview } from './index.ts';
import { headApprovalVerdict, mergeAsync, standingVetoes, type PrReviewNode } from './reviews.ts';
import { splitRepo } from './repo.ts';

const WIN32 = process.platform === 'win32';

const SCAN_NODE = `{"title":"did the thing","url":"https://github.com/acme/widgets/pull/7","mergedAt":"2026-01-02T00:00:00Z","updatedAt":"2026-01-03T00:00:00Z","mergeCommit":{"oid":"abc123"},"labels":{"nodes":[{"name":"bug"}]},"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"THR_1","isResolved":false,"isOutdated":false,"comments":{"nodes":[{"author":{"login":"reviewer-bot","__typename":"Bot"},"path":"a.ts","line":3,"body":"fix this","createdAt":"2026-01-01"}]}}]}}`;

const ZERO_ANNOTATION_RUNS = {
  check_runs: [
    { id: 10, name: 'clean', output: { annotations_count: 0 } },
    { id: 11, name: 'dirty', output: { annotations_count: 1 } },
  ],
};

function assertZeroAnnotationEvidence(log: string, got: Map<string, number | null>): void {
  assert.deepEqual(Object.fromEntries(got), { clean: 0, dirty: 0 });
  const lines = readFileSync(log, 'utf8');
  assert.doesNotMatch(lines, /check-runs\/10\/annotations/);
  assert.match(lines, /check-runs\/11\/annotations/);
}

const PARTIAL_ANNOTATION_SCAN_ENV: Record<string, string> = { FAKE_GH_ANN_SCAN_PARTIAL: '1' };

function assertAnnotationFallbackEvidence(
  log: string,
  got: Map<string, number | null>,
  restReads: number[],
  reusedReads: number[]
): void {
  assert.deepEqual(Object.fromEntries(got), { build: 2 });
  const lines = readFileSync(log, 'utf8');
  assert.match(lines, /checkSuites/);
  assert.match(lines, /commits\/abc123\/check-runs/);
  for (const id of restReads) {
    assert.ok(lines.includes(`check-runs/${id}/annotations`));
  }
  for (const id of reusedReads) {
    assert.equal(lines.includes(`check-runs/${id}/annotations`), false);
  }
}

function assertPartialAnnotationEvidence(log: string): void {
  const got = githubReview().checkAnnotations('acme/widgets', 'abc123', new Set(['build']));
  assertAnnotationFallbackEvidence(log, got, [3], [1]);
}

async function assertPartialAnnotationEvidenceAsync(log: string): Promise<void> {
  const got = await githubReview().checkAnnotationsAsync!(
    'acme/widgets',
    'abc123',
    new Set(['build'])
  );
  assertAnnotationFallbackEvidence(log, got, [3], [1]);
}

/** Scripted gh on PATH — records argv to $FAKE_GH_LOG, answers by $1 $2.
 *  The merge-async family is env-driven: FAKE_GH_PULL (the PR read that
 *  carries `.stack`), FAKE_GH_QUEUE (a non-null GraphQL mergeQueue),
 *  FAKE_GH_ASYNC / FAKE_GH_ASYNC_ERR (the PUT's body / a failing one on
 *  stderr, as gh reports a 4xx), FAKE_GH_ASYNC_POLL / FAKE_GH_POLL_ERR
 *  (the result GET), FAKE_GH_PR_MERGE_ERR, FAKE_GH_PR_STATE.
 *  The linkCloses family is stateful: FAKE_GH_BODY_FILE makes `pr view`
 *  /`pr edit` a real body store (raw text), FAKE_GH_SWAP_VIEW +
 *  FAKE_GH_SWAP_BODY rewrite it just before the Nth `pr view` answers
 *  (an edit landing between our calls), FAKE_GH_EDIT_CLOBBER overwrites
 *  it once right after our first `pr edit` (a racing write landing
 *  behind ours), FAKE_GH_CHURN mutates it on every view. */
const FAKE_GH = `#!/bin/sh
echo "$@" >> "$FAKE_GH_LOG"
if [ -z "$FAKE_GH_PULL" ]; then FAKE_GH_PULL='{}'; fi
if [ -z "$FAKE_GH_PR_META" ]; then FAKE_GH_PR_META='{"data":{"repository":{"pullRequest":{"headRefOid":"abc123","headRefName":"work/x","baseRefName":"main","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","state":"OPEN","url":"https://github.com/acme/widgets/pull/42","isDraft":false}}}}'; fi
if [ -z "$FAKE_GH_ASYNC" ]; then FAKE_GH_ASYNC='{"status":"merged","details":{"sha":"abc123"}}'; fi
if [ -z "$FAKE_GH_ASYNC_POLL" ]; then FAKE_GH_ASYNC_POLL='{"status":"merged","details":{"sha":"abc123"}}'; fi
case "$1 $2" in
  "pr checks") if [ "$FAKE_GH_NO_CHECKS" = "1" ]; then echo 'no checks reported' >&2; exit 8; fi
      echo '[{"name":"build","state":"SUCCESS","bucket":"pass"},{"name":"kilo","state":"PENDING","bucket":"pending"}]' ;;
  "repo view") echo '{"owner":{"login":"acme"},"name":"widgets"}' ;;
  "pr view") if [ -n "$FAKE_GH_BODY_FILE" ]; then
      if [ "$FAKE_GH_CHURN" = "1" ]; then printf ' churn' >> "$FAKE_GH_BODY_FILE"; fi
      if [ "$(grep -c '^pr view' "$FAKE_GH_LOG")" = "$FAKE_GH_SWAP_VIEW" ]; then
        printf %s "$FAKE_GH_SWAP_BODY" > "$FAKE_GH_BODY_FILE"; fi
      node -e 'process.stdout.write(JSON.stringify({body:require("fs").readFileSync(process.argv[1],"utf8")})+"\\n")' "$FAKE_GH_BODY_FILE"; exit 0; fi
      if [ -n "$FAKE_GH_PR_STATE" ]; then echo '{"state":"'"$FAKE_GH_PR_STATE"'"}'; exit 0; fi
      if [ -n "$FAKE_GH_PR_VIEW_FAIL" ]; then case ",$FAKE_GH_PR_VIEW_FAIL," in
      *",$3,"*) echo 'gh: authentication required' >&2; exit 1 ;; esac; fi
      if [ "$FAKE_GH_NO_MERGED_AT" = "1" ]; then echo '{"state":"MERGED"}';
      else echo '{"state":"MERGED","title":"did the thing","url":"https://github.com/acme/widgets/pull/7","mergedAt":"2026-01-02T00:00:00Z","mergeCommit":{"oid":"abc123"}}'; fi ;;
  "pr list") if [ -n "$FAKE_GH_PR_LIST" ]; then echo "$FAKE_GH_PR_LIST"; else echo '[{"number":9,"mergedAt":"2026-01-02T00:00:00Z","updatedAt":null,"author":{"login":"dev"},"labels":[],"headRefName":"x","headRefOid":"s1"}]'; fi ;;
  "pr create") echo "\${FAKE_GH_PR_CREATE_URL:-https://github.com/acme/widgets/pull/42}" ;;
  "pr merge") case "$*" in *--auto*) ;; *) if [ -n "$FAKE_GH_PR_MERGE_ERR" ]; then echo "$FAKE_GH_PR_MERGE_ERR" >&2; exit 1; fi ;; esac
      echo 'Merging pull request' ;;
  "api graphql") case "$@" in
      *viewer*mergeCommit*labels*) case "$@" in
          *statusCheckRollup*) if [ "$FAKE_GH_PR_META_FULL_FORBIDDEN" = "1" ]; then
            echo 'gh: Resource not accessible by integration' >&2; exit 1; fi ;;
        esac
        if [ -n "$FAKE_GH_PR_META" ]; then echo "$FAKE_GH_PR_META";
          else echo '{"data":{"viewer":{"login":"devin"},"repository":{"pullRequest":{"headRefOid":"abc123","headRefName":"feat/x","baseRefName":"main","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","state":"OPEN","url":"https://github.com/acme/widgets/pull/42","isDraft":false,"isMergeQueueEnabled":false,"stack":null,"reviews":{"pageInfo":{"hasNextPage":false},"nodes":[]},"labels":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}}' ; fi ;;
      *isMergeQueueEnabled*stack{number}*) if [ -n "$FAKE_GH_MERGE_PROBE_ERR" ]; then echo 'gh: GraphQL schema does not support merge probe fields' >&2; exit 1; fi
          node -e 'const pull=JSON.parse(process.env.FAKE_GH_PULL||"{}");const pr={baseRefName:(pull.base&&pull.base.ref)||"main",isMergeQueueEnabled:process.env.FAKE_GH_QUEUE==="1",stack:pull.stack?{number:pull.stack.number||1}:null};process.stdout.write(JSON.stringify({data:{repository:{pullRequest:pr}}}))' ;;
      *checkSuites*) if [ -n "$FAKE_GH_ANN_SCAN_ERR" ]; then echo "$FAKE_GH_ANN_SCAN_ERR" >&2; exit 1; fi
          if [ "$FAKE_GH_ANN_SCAN_PARTIAL" = "1" ]; then echo '{"data":{"repository":{"object":{"checkSuites":{"pageInfo":{"hasNextPage":true},"nodes":[{"checkRuns":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"CR_1","name":"build","annotations":{"totalCount":1,"pageInfo":{"hasNextPage":false},"nodes":[{"annotationLevel":"FAILURE"}]}}]}}]}}}}}' ;
          elif [ "$FAKE_GH_ANN_SCAN_INCOMPLETE" = "1" ]; then echo '{"data":{"repository":{"object":{"checkSuites":{"pageInfo":{"hasNextPage":true},"nodes":[]}}}}}' ; else echo '{"data":{"repository":{"object":{"checkSuites":{"pageInfo":{"hasNextPage":false},"nodes":[{"checkRuns":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"CR_1","name":"build","annotations":{"totalCount":2,"pageInfo":{"hasNextPage":false},"nodes":[{"annotationLevel":"FAILURE"},{"annotationLevel":"WARNING"}]}},{"id":"CR_2","name":"kilo","annotations":{"totalCount":1,"pageInfo":{"hasNextPage":false},"nodes":[{"annotationLevel":"FAILURE"}]}},{"id":"CR_3","name":"build","annotations":{"totalCount":1,"pageInfo":{"hasNextPage":false},"nodes":[{"annotationLevel":"FAILURE"}]}},{"id":"CR_4","name":"lint","annotations":{"totalCount":0,"pageInfo":{"hasNextPage":false},"nodes":[]}}]}}]}}}}}' ; fi ;;
      *"mergeQueue(branch:"*) if [ "$FAKE_GH_QUEUE" = "1" ]; then echo '{"data":{"repository":{"mergeQueue":{"id":7}}}}';
          else echo '{"data":{"repository":{"mergeQueue":null}}}'; fi ;;
      *"s0: pullRequest"*) if [ -n "$FAKE_GH_SCAN_NODE" ]; then
          node -e 'const n=JSON.parse(process.env.FAKE_GH_SCAN_NODE);process.stdout.write(JSON.stringify({data:{repository:{s0:n,s1:n}}}))';
        else echo '{"data":{"repository":{"s0":${SCAN_NODE},"s1":${SCAN_NODE}}}}'; fi ;;
      *"u0: pullRequest"*) echo '{"data":{"repository":{"u0":{"updatedAt":"2026-02-02T00:00:00Z"},"u1":{"updatedAt":"2026-02-02T00:00:00Z"}}}}' ;;
      *'pullRequest(number: $pr)'*'comments(first: $n'*) case "$@" in
          *'after: "'*) if [ -n "$FAKE_GH_NOTES_P2" ]; then echo "$FAKE_GH_NOTES_P2";
              else echo '{"data":{"repository":{"pullRequest":{"comments":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}' ; fi ;;
          *) if [ -n "$FAKE_GH_NOTES" ]; then echo "$FAKE_GH_NOTES";
              else echo '{"data":{"repository":{"pullRequest":{"comments":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"IC_1","author":{"login":"kody-ai","__typename":"Bot"},"body":"top-level verdict","createdAt":"2026-01-02T00:00:00Z","updatedAt":"2026-01-02T00:01:00Z","url":"https://github.com/acme/widgets/pull/42#issuecomment-1"}]}}}}}' ; fi ;;
        esac ;;
      *"reviews(first:100"*) case "$@" in
          *'after: "'*) echo "\${FAKE_GH_REVIEWS_P2:-{\\}}";;
          *) echo "\${FAKE_GH_REVIEWS_P1:-{\\}}";;
        esac ;;
      *'node(id: $id)'*) case "$@" in
          *'after: "ccur2"'*) echo "\${FAKE_GH_VETO_COMMENTS_P2:-{\\}}";;
          *) echo "\${FAKE_GH_VETO_COMMENTS:-{\\}}";;
        esac ;;
      *"pullRequestReview { id }"*) case "$@" in
          *'after: "'*) echo "\${FAKE_GH_VETO_THREADS_P2:-{\\}}";;
          *) echo "\${FAKE_GH_VETO_THREADS:-{\\}}";;
        esac ;;
      *"dismissPullRequestReview"*) if [ -n "$FAKE_GH_DISMISS_ERR" ]; then echo "$FAKE_GH_DISMISS_ERR" >&2; exit 1; fi
          echo '{"data":{"dismissPullRequestReview":{"pullRequestReview":{"id":"PRR_dismissed","state":"DISMISSED"}}}}' ;;
      *"m0:"*) if [ -n "$FAKE_GH_BATCH_TRANSPORT_ERR" ]; then echo "\${FAKE_GH_BATCH_TRANSPORT_TEXT:-transport offline}" >&2; exit 1; fi
          if [ -n "$FAKE_GH_BATCH_QUOTA_AFTER" ]; then
            count=0; if [ -f "$FAKE_GH_BATCH_COUNT_FILE" ]; then count=$(cat "$FAKE_GH_BATCH_COUNT_FILE"); fi
            count=$((count + 1)); echo "$count" > "$FAKE_GH_BATCH_COUNT_FILE"
            if [ "$count" -gt "$FAKE_GH_BATCH_QUOTA_AFTER" ]; then
              echo 'gh was blocked by Devin, not by GitHub. retry in 12s' >&2; exit 1
            fi
          fi
          case "$@" in
            *addPullRequestReviewThreadReply*) if [ -n "$FAKE_GH_REPLY_BATCH_OUT" ]; then echo "$FAKE_GH_REPLY_BATCH_OUT"; exit 0; fi ;;
            *resolveReviewThread*) if [ -n "$FAKE_GH_RESOLVE_BATCH_OUT" ]; then echo "$FAKE_GH_RESOLVE_BATCH_OUT"; exit 0; fi ;;
          esac
          if [ -n "$FAKE_GH_BATCH_OUT" ]; then echo "$FAKE_GH_BATCH_OUT";
          else echo '{"data":{"m0":{"thread":{"isResolved":true}}}}'; fi ;;
      *addPullRequestReviewThreadReply*|*resolveReviewThread*) if [ -n "$FAKE_GH_DIRECT_QUOTA_AFTER" ]; then
            count=0; if [ -f "$FAKE_GH_DIRECT_COUNT_FILE" ]; then count=$(cat "$FAKE_GH_DIRECT_COUNT_FILE"); fi
            count=$((count + 1)); echo "$count" > "$FAKE_GH_DIRECT_COUNT_FILE"
            if [ "$count" -gt "$FAKE_GH_DIRECT_QUOTA_AFTER" ]; then
              echo 'gh was blocked by Devin, not by GitHub. retry in 12s' >&2; exit 1
            fi
          fi
          echo '{}' ;;
      *"headRefOid headRefName baseRefName"*) echo "$FAKE_GH_PR_META" ;;
      *) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"THR_1","isResolved":false,"isOutdated":false,"comments":{"nodes":[{"author":{"login":"reviewer-bot","__typename":"Bot"},"path":"a.ts","line":3,"body":"fix this","createdAt":"2026-01-01"}]}}]}}}}}' ;;
    esac ;;
  "api -X") if [ "$3" = "PUT" ]; then case "$4" in
      *merge-async) if [ -n "$FAKE_GH_ASYNC_ERR" ]; then echo "$FAKE_GH_ASYNC_ERR" >&2; exit 1; fi
          echo "$FAKE_GH_ASYNC" ;;
      *) echo '{}' ;;
    esac; fi ;;
  "api repos/"* ) case "$2" in
      *pulls\\?*) echo '[{"number":9,"head":"work/x"},{"number":11,"head":"loop/y"}]' ;;
      *check-runs\\?*) if [ -n "$FAKE_GH_RUNS" ]; then echo "$FAKE_GH_RUNS";
          else echo '{"check_runs":[{"id":1,"node_id":"CR_1","name":"build"},{"id":2,"node_id":"CR_2","name":"kilo"},{"id":3,"node_id":"CR_3","name":"build"},{"id":4,"node_id":"CR_4","name":"lint"}]}'; fi ;;
      *git/commits/*) if [ -n "$FAKE_GH_COMMIT" ]; then echo "$FAKE_GH_COMMIT"; else echo '{"tree":{"sha":"tree123"}}'; fi ;;
      *commits/*/status\\?*) if [ -n "$FAKE_GH_STATUS" ]; then echo "$FAKE_GH_STATUS"; else echo '{}'; fi ;;
      *commits/*) echo '{"commit":{"committer":{"date":"2026-01-01T00:00:00Z"},"author":{"date":"2025-12-31T00:00:00Z"}}}' ;;
      *merge-async/*) if [ -n "$FAKE_GH_POLL_ERR" ]; then echo "$FAKE_GH_POLL_ERR" >&2; exit 1; fi
          echo "$FAKE_GH_ASYNC_POLL" ;;
      *rules/branches/*) echo "$FAKE_GH_BRANCH_RULES" ;;
      *rulesets/101) echo "$FAKE_GH_RULESET_101" ;;
      *rulesets/102) echo "$FAKE_GH_RULESET_102" ;;
      */pulls/*) if [ -z "$3" ]; then
          # a bare repos/{o}/{r}/pulls/{n} read is the stack probe; a
          # pulls/{n}/subresource keeps the empty default
          if [ -n "$FAKE_GH_PULL_ERR" ]; then echo 'gh: API rate limit exceeded' >&2; exit 1; fi
          echo "$FAKE_GH_PULL"
        else
          echo '{}'
        fi ;;
      *) echo '{}' ;;
    esac ;;
  "api --paginate") if [ -n "$FAKE_GH_MARK" ]; then echo "ANN-BEGIN $*" >> "$FAKE_GH_LOG"; fi
      if [ -n "$FAKE_GH_ANN_SLEEP" ]; then sleep "$FAKE_GH_ANN_SLEEP"; fi
      # the endpoint is the one argument that names a repo path — the flags
      # around it differ per call (--slurp for the annotations, --jq for
      # the PR listing)
      endpoint=""
      for a in "$@"; do case "$a" in repos/*) endpoint="$a" ;; esac; done
      case "$endpoint" in
      *rules/branches/*) echo "$FAKE_GH_BRANCH_RULES" ;;
      *rulesets\\?includes_parents=true*) echo "$FAKE_GH_RULESETS_LIST" ;;
      *pulls\\?*) printf '9\twork/x\n11\tloop/y\n13\twork/nb\\302\\240\n' ;;
      *pulls/42/reviews\\?*) if [ -n "$FAKE_GH_REVIEWS_REST" ]; then echo "$FAKE_GH_REVIEWS_REST"; else echo '[[]]'; fi ;;
      *check-runs/1/annotations*) echo '[[{"annotation_level":"failure"},{"annotation_level":"warning"}]]' ;;
      *check-runs/2/annotations*) if [ "$FAKE_GH_ANN_FAIL" = "1" ]; then echo "\${FAKE_GH_ANN_ERR:-rate limit}" >&2; exit 1; fi
          echo '[[{"annotation_level":"failure"}]]' ;;
      *check-runs/3/annotations*) echo '[[{"annotation_level":"failure"}]]' ;;
      *check-runs/4/annotations*) echo '{"message":"Not Found"}' ;;
      *check-runs/*/annotations*) echo '[[]]' ;;
    esac
    if [ -n "$FAKE_GH_MARK" ]; then echo "ANN-END $*" >> "$FAKE_GH_LOG"; fi ;;
  "pr edit"|"label create") if [ "$2" = "edit" ] && [ -n "$FAKE_GH_BODY_FILE" ]; then
      node -e 'const a=process.argv,i=a.indexOf("--body");if(i>0)require("fs").writeFileSync(a[1],a[i+1])' "$FAKE_GH_BODY_FILE" "$@"
      if [ -n "$FAKE_GH_EDIT_CLOBBER" ] && [ ! -e "$FAKE_GH_BODY_FILE.clob" ]; then
        printf %s "$FAKE_GH_EDIT_CLOBBER" > "$FAKE_GH_BODY_FILE"; touch "$FAKE_GH_BODY_FILE.clob"; fi
      fi ;;
esac
`;

/** Arms the fake gh + env, returns the log path and the teardown. The
 *  async probes' spawned child must still find the script on PATH when
 *  it settles, so callers awaiting a promise hold the fixture open. */
function armFakeGh(env: Record<string, string>): { log: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bro-fake-gh-'));
  const log = join(dir, 'gh.log');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'gh'), FAKE_GH);
  chmodSync(join(dir, 'gh'), 0o755);
  const { FAKE_GH_BODY, ...vars } = env;
  if (FAKE_GH_BODY !== undefined) {
    vars.FAKE_GH_BODY_FILE = join(dir, 'pr.body');
    writeFileSync(vars.FAKE_GH_BODY_FILE, FAKE_GH_BODY);
  }
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}:${prevPath}`;
  const prevEnv = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, { FAKE_GH_LOG: log, ...vars });
  return {
    log,
    restore: () => {
      process.env.PATH = prevPath;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      delete process.env.FAKE_GH_LOG;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function withFakeGh(env: Record<string, string>, fn: (log: string) => void): void {
  const { log, restore } = armFakeGh(env);
  try {
    fn(log);
  } finally {
    restore();
  }
}

function withQuotaCounter(
  lane: 'BATCH' | 'DIRECT',
  quotaAfter: string,
  extraEnv: Record<string, string>,
  fn: (log: string) => void
): void {
  const dir = mkdtempSync(join(tmpdir(), `bro-${lane.toLowerCase()}-quota-`));
  try {
    withFakeGh(
      {
        ...extraEnv,
        [`FAKE_GH_${lane}_QUOTA_AFTER`]: quotaAfter,
        [`FAKE_GH_${lane}_COUNT_FILE`]: join(dir, 'count'),
      },
      fn
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertMutationOks(
  outcomes: readonly ReviewThreadMutationOutcome[] | undefined,
  expected: readonly boolean[]
): void {
  assert.deepEqual(
    outcomes?.map(o => o.ok),
    expected
  );
}

function assertQuotaOutcome(outcome: ReviewThreadMutationOutcome | undefined): void {
  assert.equal(outcome?.ok, false);
  if (outcome !== undefined && outcome.ok === false) {
    assert.match(outcome.error, /gh was blocked by Devin/);
  }
}

function graphqlInvocationCount(log: string): number {
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(l => l.startsWith('api graphql')).length;
}

const target = { repo: 'acme/widgets', pr: 42 };

describe('github connector', () => {
  test('splitRepo rejects whitespace inside owner or name', () => {
    assert.deepEqual(splitRepo('acme/widgets'), { owner: 'acme', name: 'widgets' });
    for (const repo of [
      'ac me/widgets',
      'acme/wid gets',
      'acme/',
      '/widgets',
      'acme/widgets/extra',
    ]) {
      assert.throws(() => splitRepo(repo), /invalid GitHub repository identity/);
    }
  });

  test('matchRemote claims github hosts only', () => {
    assert.equal(githubConnector.matchRemote?.('git@github.com:acme/widgets.git'), true);
    assert.equal(githubConnector.matchRemote?.('https://github.com/acme/widgets.git'), true);
    assert.equal(githubConnector.matchRemote?.('git@gitlab.com:acme/widgets.git'), false);
    assert.equal(githubConnector.matchRemote?.('git@evilgithub.com:acme/widgets.git'), false);
    assert.equal(githubConnector.matchRemote?.('git@api.github.com:acme/w.git'), true);
    // right-edge lookalikes — a `github` label off the github.com edge is
    // indistinguishable from phishing, so GHES goes through config instead
    assert.equal(githubConnector.matchRemote?.('git@github.com.evil.com:acme/w.git'), false);
    assert.equal(githubConnector.matchRemote?.('git@foo.github.attacker.tld:a/w.git'), false);
    assert.equal(githubConnector.matchRemote?.('git@github.corp.internal:acme/w.git'), false);
  });

  test('parsePrRef extracts repo/pr from a GitHub pull URL only', () => {
    const rev = githubReview();
    assert.deepEqual(rev.parsePrRef('see https://github.com/acme/widgets/pull/42 please'), {
      repo: 'acme/widgets',
      pr: 42,
    });
    assert.equal(rev.parsePrRef('fix the thing'), null);
    assert.equal(rev.parsePrRef('github.com/acme/widgets/issues/9'), null);
    assert.equal(rev.parsePrRef('https://gitlab.com/acme/widgets/-/merge_requests/42'), null);
  });
});

function prMetaFixture(pullRequest: Record<string, unknown>): string {
  const sha = 'a'.repeat(40);
  return JSON.stringify({
    data: {
      viewer: { login: 'devin' },
      repository: {
        pullRequest: {
          headRefOid: sha,
          headRefName: 'feat/x',
          baseRefName: 'main',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          state: 'OPEN',
          url: 'https://github.com/acme/widgets/pull/42',
          isDraft: false,
          reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          ...pullRequest,
        },
      },
    },
  });
}

const closedPage = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes });

function prMetaQueryFromLog(log: string): string {
  const line = readFileSync(log, 'utf8').trim().split('\n')[0] ?? '';
  const start = line.indexOf('-f query=');
  const end = line.indexOf(' -f o=', start);
  assert.notEqual(start, -1, 'the prMeta invocation carries an inline GraphQL query');
  assert.notEqual(end, -1, 'the query argument ends before the owner variable');
  return line.slice(start + '-f query='.length, end);
}

function assertBalancedGraphqlBraces(query: string): void {
  // The generated document has no string literals containing braces, so a
  // depth scan is an exact structural check here. It catches interpolation
  // suffix mistakes that fragment regexes cannot see.
  let depth = 0;
  for (const char of query) {
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    assert.ok(depth >= 0, `GraphQL closes a selection before opening it: ${query}`);
  }
  assert.equal(depth, 0, `GraphQL selection braces are unbalanced: ${query}`);
}

const headCommit = (rollup: unknown) => ({
  commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
});

function inlineCheckRun(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    __typename: 'CheckRun',
    name: 'build',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    startedAt: '2026-01-02T00:00:00Z',
    isRequired: false,
    checkSuite: {
      app: { databaseId: 15368 },
      workflowRun: { event: 'pull_request', workflow: { name: 'CI' } },
    },
    ...overrides,
  };
}

function assertBatchedPrMetaQuery(log: string): void {
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assertBalancedGraphqlBraces(prMetaQueryFromLog(log));
  const line = lines[0] ?? '';
  assert.match(line, /viewer\{login\}/);
  assert.match(line, /reviews\(first:100\)/);
  assert.match(line, /labels\(first:100\)/);
  assert.match(line, /reviewThreads\(first:100\)/);
  assert.match(line, /files\(first:100\)/);
  assert.match(line, /commits\(last:1\)\{nodes\{commit\{statusCheckRollup/);
}

function projectionCommentFields(body: string): Record<string, unknown> {
  return {
    path: 'a.ts',
    line: 3,
    body,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

function projectionComment(body: string): Record<string, unknown> {
  return {
    author: { login: 'reviewer-bot', __typename: 'Bot' },
    ...projectionCommentFields(body),
  };
}

function projectionCheckSuite(
  workflow: string,
  app: unknown = { databaseId: 15368 }
): Record<string, unknown> {
  return {
    app,
    workflowRun: { event: 'pull_request', workflow: { name: workflow } },
  };
}

function inlineProjectionRows(): unknown[] {
  return [
    inlineCheckRun({
      name: 'lint',
      status: 'IN_PROGRESS',
      conclusion: null,
      startedAt: '2026-01-02T00:05:00Z',
      checkSuite: projectionCheckSuite('Lint'),
    }),
    inlineCheckRun({
      conclusion: 'NEUTRAL',
      startedAt: '2026-01-02T00:04:00Z',
      checkSuite: projectionCheckSuite('Other', null),
    }),
    inlineCheckRun({
      startedAt: '2026-01-02T00:03:00Z',
      isRequired: true,
    }),
    inlineCheckRun({
      conclusion: 'FAILURE',
      startedAt: '2026-01-02T00:02:00Z',
      isRequired: true,
    }),
    {
      __typename: 'StatusContext',
      context: 'netlify/widgets/deploy-preview',
      state: 'SUCCESS',
      isRequired: false,
    },
    {
      __typename: 'StatusContext',
      context: 'expected-check',
      state: 'EXPECTED',
      isRequired: true,
    },
  ];
}

function inlineProjectionThread(): Record<string, unknown> {
  return {
    id: 'THR_1',
    isResolved: false,
    isOutdated: true,
    comments: { nodes: [projectionComment('fix this'), projectionComment('second')] },
  };
}

function projectedComment(body: string): Record<string, unknown> {
  return {
    author: 'reviewer-bot',
    bot: true,
    ...projectionCommentFields(body),
  };
}

const EXPECTED_INLINE_THREAD = {
  id: 'THR_1',
  resolved: false,
  outdated: true,
  comment: projectedComment('fix this'),
  comments: [projectedComment('fix this'), projectedComment('second')],
};

const EXPECTED_INLINE_CHECKS = [
  { name: 'lint', state: 'IN_PROGRESS', bucket: 'pending', app: '15368' },
  { name: 'build', state: 'NEUTRAL', bucket: 'skipping' },
  { name: 'build', state: 'SUCCESS', bucket: 'pass', app: '15368' },
  { name: 'netlify/widgets/deploy-preview', state: 'SUCCESS', bucket: 'pass' },
  { name: 'expected-check', state: 'EXPECTED', bucket: 'pending' },
];

const EXPECTED_INLINE_REQUIRED_CHECKS = [
  { name: 'build', state: 'SUCCESS', bucket: 'pass', app: '15368' },
  { name: 'expected-check', state: 'EXPECTED', bucket: 'pending' },
];

type ProjectedPrMeta = ReturnType<ReturnType<typeof githubReview>['prMeta']>;

function assertPrMetaPermissionFallback(meta: ProjectedPrMeta, log: string): void {
  assert.equal(meta.state, 'OPEN');
  assert.equal(meta.headSha, 'abc123');
  assert.equal(meta.checks, undefined);
  const queries = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter(line => line.startsWith('api graphql'));
  assert.equal(queries.length, 2);
  assert.match(queries[0] ?? '', /statusCheckRollup/);
  assert.doesNotMatch(queries[1] ?? '', /statusCheckRollup/);
}

function assertInlineProjection(meta: ProjectedPrMeta, log: string): void {
  assert.deepEqual(meta.threads, [EXPECTED_INLINE_THREAD]);
  assert.deepEqual(meta.files, ['docs/guide.md', 'README.md']);
  assert.deepEqual(meta.checks, EXPECTED_INLINE_CHECKS);
  assert.deepEqual(meta.requiredChecks, EXPECTED_INLINE_REQUIRED_CHECKS);
  const line = readFileSync(log, 'utf8');
  assert.match(line, /startedAt isRequired\(pullRequestNumber:\$pr\)/);
  assert.match(line, /workflowRun\{event workflow\{name\}\}/);
}

describe('githubReview', { skip: WIN32 }, () => {
  test('prMeta batches viewer, labels, merge route, review heads, and gate evidence fields', () => {
    const first = 'a'.repeat(40);
    const second = 'b'.repeat(40);
    const payload = prMetaFixture({
      headRefOid: first,
      isMergeQueueEnabled: true,
      stack: null,
      reviews: closedPage([
        { commit: { oid: first } },
        { commit: { oid: first } },
        { commit: { oid: second } },
      ]),
      labels: closedPage([{ name: 'bug' }, { name: 'bro:managed' }]),
    });
    withFakeGh({ FAKE_GH_PR_META: payload }, log => {
      const meta = githubReview().prMeta(target);
      assert.equal(meta.viewerLogin, 'devin');
      assert.deepEqual(meta.reviewedShas, [first, second]);
      assert.deepEqual(meta.labels, ['bug', 'bro:managed']);
      assert.deepEqual(meta.mergeRoute, { base: 'main', stacked: false, queued: true });
      assertBatchedPrMetaQuery(log);
    });
  });

  test('prMeta falls back to essential metadata when optional CI fields are not accessible', () => {
    withFakeGh({ FAKE_GH_PR_META_FULL_FORBIDDEN: '1' }, log => {
      assertPrMetaPermissionFallback(githubReview().prMeta(target), log);
    });
  });

  test('prMeta pagination evidence is fail-closed while legitimate empties stay empty', () => {
    const sha = 'a'.repeat(40);
    const fixture = (reviews: unknown, labels: unknown) =>
      JSON.stringify({
        data: {
          viewer: { login: 'devin' },
          repository: {
            pullRequest: {
              headRefOid: sha,
              headRefName: 'feat/x',
              baseRefName: 'main',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              state: 'OPEN',
              url: 'https://github.com/acme/widgets/pull/42',
              isDraft: false,
              reviews,
              labels,
            },
          },
        },
      });
    const validReviews = { pageInfo: { hasNextPage: false }, nodes: [{ commit: { oid: sha } }] };
    const validLabels = { pageInfo: { hasNextPage: false }, nodes: [{ name: 'bug' }] };
    const cases = [
      [{ pageInfo: { hasNextPage: true }, nodes: [] }, validLabels, undefined, ['bug']],
      [{ pageInfo: { hasNextPage: false }, nodes: [null] }, validLabels, undefined, ['bug']],
      [validReviews, { pageInfo: { hasNextPage: false }, nodes: [{ name: '' }] }, [sha], undefined],
      [
        { pageInfo: { hasNextPage: false }, nodes: [] },
        { pageInfo: { hasNextPage: false }, nodes: [] },
        [],
        [],
      ],
    ] as const;
    for (const [reviews, labels, expectedReviews, expectedLabels] of cases) {
      withFakeGh({ FAKE_GH_PR_META: fixture(reviews, labels) }, () => {
        const meta = githubReview().prMeta(target);
        assert.deepEqual(meta.reviewedShas, expectedReviews);
        assert.deepEqual(meta.labels, expectedLabels);
      });
    }
  });

  test('prMeta projects complete inline threads, files, checks, and required checks', () => {
    const payload = prMetaFixture({
      reviewThreads: closedPage([inlineProjectionThread()]),
      files: closedPage([
        { path: 'docs/guide.md', changeType: 'MODIFIED' },
        { path: 'README.md', changeType: 'ADDED' },
      ]),
      ...headCommit({ contexts: closedPage(inlineProjectionRows()) }),
    });

    withFakeGh({ FAKE_GH_PR_META: payload }, log => {
      assertInlineProjection(githubReview().prMeta(target), log);
    });
  });

  test('prMeta inline evidence is fail-closed on incomplete or malformed first pages', () => {
    const validThread = {
      id: 'THR_1',
      isResolved: false,
      isOutdated: false,
      comments: { nodes: [] },
    };
    const validFile = { path: 'docs/guide.md', changeType: 'MODIFIED' };
    const validCheck = inlineCheckRun({});
    const base = (): Record<string, unknown> => ({
      reviewThreads: closedPage([]),
      files: closedPage([validFile]),
      ...headCommit({ contexts: closedPage([validCheck]) }),
    });
    const metaFor = (patch: Record<string, unknown>) => {
      let meta: ReturnType<ReturnType<typeof githubReview>['prMeta']> | undefined;
      withFakeGh({ FAKE_GH_PR_META: prMetaFixture({ ...base(), ...patch }) }, () => {
        meta = githubReview().prMeta(target);
      });
      if (meta === undefined) throw new Error('fixture did not run');
      return meta;
    };

    const cases: Array<[Record<string, unknown>, Array<'threads' | 'files' | 'checks'>]> = [
      [{ reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [validThread] } }, ['threads']],
      [{ reviewThreads: closedPage([{ ...validThread, comments: {} }]) }, ['threads']],
      [{ files: { pageInfo: { hasNextPage: true }, nodes: [validFile] } }, ['files']],
      [{ files: closedPage([null]) }, ['files']],
      [{ ...headCommit({ contexts: { pageInfo: { hasNextPage: true }, nodes: [] } }) }, ['checks']],
      [{ ...headCommit({ contexts: closedPage([{ __typename: 'CheckRun' }]) }) }, ['checks']],
      [{ ...headCommit({ contexts: closedPage([inlineCheckRun({ name: '' })]) }) }, ['checks']],
      [{ commits: { nodes: [{ commit: {} }] } }, ['checks']],
    ];

    for (const [patch, absent] of cases) {
      const meta = metaFor(patch);
      assert.equal(meta.threads !== undefined, !absent.includes('threads'));
      assert.equal(meta.files !== undefined, !absent.includes('files'));
      assert.equal(meta.checks !== undefined, !absent.includes('checks'));
      assert.equal(meta.requiredChecks !== undefined, !absent.includes('checks'));
    }
  });

  test('a null rollup is complete empty check evidence while a missing one falls back', () => {
    for (const [value, expected] of [
      [null, []],
      [undefined, undefined],
    ] as const) {
      const pullRequest: Record<string, unknown> = {
        reviewThreads: closedPage([]),
        files: closedPage([]),
      };
      if (value !== undefined) {
        Object.assign(pullRequest, headCommit(value));
      } else {
        pullRequest.commits = { nodes: [{ commit: {} }] };
      }
      withFakeGh({ FAKE_GH_PR_META: prMetaFixture(pullRequest) }, () => {
        const meta = githubReview().prMeta(target);
        assert.deepEqual(meta.checks, expected);
        assert.deepEqual(meta.requiredChecks, expected);
      });
    }
  });

  test('a renamed inline file leaves file evidence absent so REST can supply both paths', () => {
    const payload = prMetaFixture({
      files: closedPage([{ path: 'docs/new-name.md', changeType: 'RENAMED' }]),
    });
    withFakeGh({ FAKE_GH_PR_META: payload }, () => {
      assert.equal(githubReview().prMeta(target).files, undefined);
    });
  });

  test('reviewedShas uses one paginated REST probe and malformed evidence throws', () => {
    const first = 'a'.repeat(40);
    const second = 'b'.repeat(40);
    const pages = JSON.stringify([
      [{ commit_id: first }, { commit_id: first }],
      [{ commit_id: second }],
    ]);
    withFakeGh({ FAKE_GH_REVIEWS_REST: pages }, log => {
      assert.deepEqual(githubReview().reviewedShas(target), [first, second]);
      const lines = readFileSync(log, 'utf8').trim().split('\n');
      assert.equal(lines.length, 1);
      assert.match(lines[0] ?? '', /api --paginate --slurp .*pulls\/42\/reviews\?per_page=100/);
    });
    for (const raw of ['[]', '[[{"state":"APPROVED"}]]', '[{}]']) {
      withFakeGh({ FAKE_GH_REVIEWS_REST: raw }, () => {
        assert.throws(
          () => githubReview().reviewedShas(target),
          /reviewed-sha history (incomplete|unreadable)/
        );
      });
    }
  });

  test('checks parses the JSON gh pr checks emits', () => {
    withFakeGh({}, log => {
      const got = githubReview().checks(target);
      assert.deepEqual(
        got.map(c => c.name),
        ['build', 'kilo']
      );
      assert.match(
        readFileSync(log, 'utf8'),
        /pr checks 42 --repo acme\/widgets --json name,state,bucket/
      );
    });
  });

  test('checks returns [] when the host reports no checks', () => {
    withFakeGh({ FAKE_GH_NO_CHECKS: '1' }, () => {
      assert.deepEqual(githubReview().checks(target), []);
    });
  });

  test('prsForBranchAsync lists through the async gh edge and preserves the state filter', async () => {
    await withFakeGhAsync(async log => {
      const list = githubReview().prsForBranchAsync;
      assert.equal(typeof list, 'function');
      const rows = await list?.('work/x', 'all');
      assert.deepEqual(rows, [9]);
      const args = readFileSync(log, 'utf8');
      assert.match(args, /repo view --json owner,name/);
      assert.match(args, /pr list --head work\/x --state all --repo acme\/widgets --json number/);
    });
  });

  test('createPr creates once for a missing head with the connector-neutral input', () => {
    withFakeGh({ FAKE_GH_PR_LIST: '[]' }, log => {
      const created = githubReview().createPr?.({
        repo: 'acme/widgets',
        head: 'ship/bro-99-spec',
        title: 'spec(BRO-99): x',
        body: 'body',
      });
      assert.deepEqual(created, { pr: 42, url: 'https://github.com/acme/widgets/pull/42' });
      const args = readFileSync(log, 'utf8');
      assert.match(args, /pr create --repo acme\/widgets --head ship\/bro-99-spec/);
    });
  });

  test('createPr finds the externally created PR by head instead of duplicating it', () => {
    withFakeGh(
      { FAKE_GH_PR_LIST: '[{"number":17,"url":"https://github.com/acme/widgets/pull/17"}]' },
      log => {
        const created = githubReview().createPr?.({
          repo: 'acme/widgets',
          head: 'ship/bro-99-spec',
          title: 'spec(BRO-99): x',
          body: 'body',
        });
        assert.deepEqual(created, { pr: 17, url: 'https://github.com/acme/widgets/pull/17' });
        const args = readFileSync(log, 'utf8');
        assert.match(args, /pr list --repo acme\/widgets --head ship\/bro-99-spec --state open/);
        assert.equal(args.includes('pr create'), false);
      }
    );
  });

  test('createPr matches the intended base — a same-head PR on another base never satisfies it', () => {
    const rows = JSON.stringify([
      { number: 16, url: 'https://github.com/acme/widgets/pull/16', baseRefName: 'release' },
      { number: 17, url: 'https://github.com/acme/widgets/pull/17', baseRefName: 'main' },
    ]);
    withFakeGh({ FAKE_GH_PR_LIST: rows }, log => {
      const created = githubReview().createPr?.({
        repo: 'acme/widgets',
        head: 'work/bro-s1',
        base: 'main',
        title: 'slice',
        body: 'body',
      });
      assert.deepEqual(created, { pr: 17, url: 'https://github.com/acme/widgets/pull/17' });
      const args = readFileSync(log, 'utf8');
      assert.match(args, /pr list .*--base main/);
      assert.equal(args.includes('pr create'), false);
    });
  });

  test('createPr rejects ambiguous open matches instead of guessing', () => {
    const rows = JSON.stringify([
      { number: 16, url: 'https://github.com/acme/widgets/pull/16', baseRefName: 'main' },
      { number: 17, url: 'https://github.com/acme/widgets/pull/17', baseRefName: 'main' },
    ]);
    withFakeGh({ FAKE_GH_PR_LIST: rows }, () => {
      assert.throws(
        () =>
          githubReview().createPr?.({
            repo: 'acme/widgets',
            head: 'work/bro-s1',
            base: 'main',
            title: 'slice',
            body: 'body',
          }),
        /matched 2 open PRs/
      );
    });
  });

  test('openPrs reads the NARROW listing gh projects', () => {
    withFakeGh({}, log => {
      const rows = githubReview().openPrs?.('acme/widgets');
      assert.deepEqual(rows, [
        { pr: 9, headRef: 'work/x' },
        { pr: 11, headRef: 'loop/y' },
        // a branch name may end in Unicode whitespace (git allows a
        // trailing NBSP) — trimming the line would name a DIFFERENT
        // branch than the PR carries, and the exact-match gate would
        // miss the PR
        { pr: 13, headRef: 'work/nb\u00a0' },
      ]);
      // the projection IS the contract — the full REST pull objects carry
      // every body, and one busy page of them crosses Node's spawnSync
      // buffer, which killed the child and read as a bare 'gh api failed'.
      // --paginate walks every page: the ceiling counts this listing as
      // complete.
      const args = readFileSync(log, 'utf8');
      assert.ok(args.includes('--paginate'), 'openPrs must page the full listing');
      assert.ok(
        args.includes('--jq .[] | [.number, .head.ref] | @tsv'),
        'openPrs must ask gh for the projected listing'
      );
      // gh refuses --slurp together with --jq (the --slurp option is not
      // supported with --jq or --template): the refusal killed the whole
      // listing — and with it the act gate, which reads it.
      assert.ok(!args.includes('--slurp'), 'openPrs must not ask gh for --slurp and --jq together');
    });
  });

  test('checkAnnotations accumulates failure counts across re-run attempts', () => {
    withFakeGh({ FAKE_GH_ANN_SCAN_INCOMPLETE: '1' }, () => {
      const got = githubReview().checkAnnotations('acme/widgets', 'abc123');
      // build ran twice (ids 1+3) — 1 failure each; kilo once — 1 failure;
      // lint's endpoint answered a non-array error body, which counts as
      // unknown rather than throwing.
      assert.deepEqual(Object.fromEntries(got), { build: 2, kilo: 1, lint: null });
    });
  });

  test('checkAnnotations marks only the failed run unknown — other counts survive', () => {
    withFakeGh({ FAKE_GH_ANN_FAIL: '1', FAKE_GH_ANN_SCAN_INCOMPLETE: '1' }, () => {
      const got = githubReview().checkAnnotations('acme/widgets', 'abc123');
      assert.equal(got.get('build'), 2);
      assert.equal(got.get('kilo'), null);
      assert.equal(got.get('lint'), null);
      assert.equal(got.size, 3);
    });
  });

  test("commitChecks maps a commit's check-runs to rollup buckets", () => {
    const runs = {
      check_runs: [
        { name: 'build', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'completed', conclusion: 'failure' },
        { name: 'e2e', status: 'in_progress', conclusion: null },
        { name: 'docs', status: 'completed', conclusion: 'skipped' },
        { name: 'flaky', status: 'completed', conclusion: 'cancelled' },
        { name: 'odd', status: 'completed', conclusion: 'stale' },
      ],
    };
    const status = {
      statuses: [
        { context: 'legacy/ci', state: 'success' },
        { context: 'legacy/deploy', state: 'pending' },
        { context: 'legacy/scan', state: 'error' },
      ],
    };
    withFakeGh(
      { FAKE_GH_RUNS: JSON.stringify(runs), FAKE_GH_STATUS: JSON.stringify(status) },
      log => {
        const got = githubReview().commitChecks!('acme/widgets', 'abc123');
        assert.deepEqual(
          got.map(c => [c.name, c.bucket]),
          [
            ['build', 'pass'],
            ['lint', 'fail'],
            ['e2e', 'pending'],
            ['docs', 'skipping'],
            ['flaky', 'cancel'],
            ['odd', 'fail'],
            ['legacy/ci', 'pass'],
            ['legacy/deploy', 'pending'],
            ['legacy/scan', 'fail'],
          ]
        );
        const lines = readFileSync(log, 'utf8');
        assert.match(
          lines,
          /repos\/acme\/widgets\/commits\/abc123\/check-runs\?per_page=100&page=1/
        );
        assert.match(lines, /repos\/acme\/widgets\/commits\/abc123\/status\?per_page=100&page=1/);
      }
    );
  });

  test('commitTree reads the commit object tree sha', () => {
    const tree = 'b'.repeat(40);
    withFakeGh({ FAKE_GH_COMMIT: JSON.stringify({ tree: { sha: tree } }) }, log => {
      assert.equal(githubReview().commitTree?.('acme/widgets', 'a'.repeat(40)), tree);
      assert.match(readFileSync(log, 'utf8'), /repos\/acme\/widgets\/git\/commits\/[a-f]{40}/);
    });
    assert.throws(
      () => githubReview().commitTree?.('acme/widgets', 'not-a-sha'),
      /invalid commit sha/
    );
  });

  test('commitChecks carries the reporting app identity of each check-run', () => {
    const runs = {
      check_runs: [
        { name: 'build', status: 'completed', conclusion: 'success', app: { id: 12345 } },
        { name: 'legacy', status: 'completed', conclusion: 'success' },
      ],
    };
    withFakeGh({ FAKE_GH_RUNS: JSON.stringify(runs), FAKE_GH_STATUS: '{"statuses":[]}' }, () => {
      const got = githubReview().commitChecks!('acme/widgets', 'abc123');
      assert.equal(got.find(c => c.name === 'build')?.app, '12345');
      assert.equal(got.find(c => c.name === 'legacy')?.app, undefined);
    });
  });

  test('requiredStatusCheckSpecs carries the ruleset integration pin per context', () => {
    const detail = JSON.stringify({
      enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
      rules: [
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'build-test', integration_id: 12345 },
              { context: 'CodeQL' },
            ],
          },
        },
      ],
    });
    const env = {
      FAKE_GH_RULESETS_LIST: JSON.stringify([[{ id: 101, enforcement: 'active', name: 'main' }]]),
      FAKE_GH_RULESET_101: detail,
    };
    withFakeGh(env, () => {
      assert.deepEqual(githubReview().requiredStatusCheckSpecs?.(target), [
        { name: 'build-test', app: '12345' },
        { name: 'CodeQL' },
      ]);
    });
  });

  const pinDetail = (
    include: string[],
    checks: Array<{ context: string; integration_id?: number | null }>
  ) =>
    JSON.stringify({
      enforcement: 'active',
      conditions: { ref_name: { include, exclude: [] } },
      rules: [
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: checks },
        },
      ],
    });

  test('requiredStatusCheckSpecs prefers a pinned declaration over an unpinned duplicate', () => {
    // the SAME context unpinned in the earlier ruleset, pinned in the
    // later one — merging must never lose the pin
    const env = {
      FAKE_GH_RULESETS_LIST: JSON.stringify([
        [
          { id: 101, enforcement: 'active', name: 'main' },
          { id: 102, enforcement: 'active', name: 'main-extra' },
        ],
      ]),
      FAKE_GH_RULESET_101: pinDetail(['refs/heads/main'], [{ context: 'build-test' }]),
      FAKE_GH_RULESET_102: pinDetail(
        ['refs/heads/main'],
        [{ context: 'build-test', integration_id: 12345 }]
      ),
    };
    withFakeGh(env, () => {
      assert.deepEqual(githubReview().requiredStatusCheckSpecs?.(target), [
        { name: 'build-test', app: '12345' },
      ]);
    });
    // and the reverse order — a pin never downgrades to unpinned either
    const reversed = {
      ...env,
      FAKE_GH_RULESET_101: pinDetail(
        ['refs/heads/main'],
        [{ context: 'build-test', integration_id: 12345 }]
      ),
      FAKE_GH_RULESET_102: pinDetail(['refs/heads/main'], [{ context: 'build-test' }]),
    };
    withFakeGh(reversed, () => {
      assert.deepEqual(githubReview().requiredStatusCheckSpecs?.(target), [
        { name: 'build-test', app: '12345' },
      ]);
    });
  });

  test('requiredStatusCheckSpecs treats a null integration_id as no pin', () => {
    const env = {
      FAKE_GH_RULESETS_LIST: JSON.stringify([[{ id: 101, enforcement: 'active', name: 'main' }]]),
      FAKE_GH_RULESET_101: pinDetail(
        ['refs/heads/main'],
        [{ context: 'build-test', integration_id: null }]
      ),
    };
    withFakeGh(env, () => {
      const specs = githubReview().requiredStatusCheckSpecs?.(target);
      assert.deepEqual(specs, [{ name: 'build-test' }]);
      assert.notEqual(specs?.[0]?.app, 'null');
    });
  });

  test('requiredCheckSnapshot derives contexts and specs from ONE ruleset fetch', () => {
    const env = {
      FAKE_GH_RULESETS_LIST: JSON.stringify([[{ id: 101, enforcement: 'active', name: 'main' }]]),
      FAKE_GH_RULESET_101: pinDetail(
        ['refs/heads/main'],
        [{ context: 'build-test', integration_id: 12345 }, { context: 'CodeQL' }]
      ),
    };
    withFakeGh(env, log => {
      const snap = githubReview().requiredCheckSnapshot?.(target);
      assert.deepEqual(snap?.contexts, ['build-test', 'CodeQL']);
      assert.deepEqual(snap?.specs, [{ name: 'build-test', app: '12345' }, { name: 'CodeQL' }]);
      const lines = readFileSync(log, 'utf8');
      const listFetches = lines.match(/rulesets\?includes_parents=true/g) ?? [];
      assert.equal(listFetches.length, 1, 'one ruleset-list fetch per snapshot');
    });
  });

  test('requiredStatusChecks prefers effective branch rules, including default-branch rulesets', () => {
    const branchRules = JSON.stringify([
      {
        type: 'required_status_checks',
        parameters: {
          required_status_checks: [
            { context: 'main', integration_id: 15368 },
            { context: 'SonarCloud Code Analysis', integration_id: 12526 },
          ],
        },
      },
    ]);
    withFakeGh({ FAKE_GH_BRANCH_RULES: branchRules }, log => {
      assert.deepEqual(githubReview().requiredStatusChecks?.(target), [
        'main',
        'SonarCloud Code Analysis',
      ]);
      const lines = readFileSync(log, 'utf8');
      assert.match(lines, /repos\/acme\/widgets\/rules\/branches\/main/);
      assert.doesNotMatch(lines, /rulesets\?includes_parents=true/);
    });
  });

  test('requiredStatusChecks reads every slurped branch-rules page', () => {
    const page = (context: string) => [
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context }] },
      },
    ];
    withFakeGh(
      { FAKE_GH_BRANCH_RULES: JSON.stringify([page('page-one'), page('page-two')]) },
      log => {
        assert.deepEqual(githubReview().requiredStatusChecks?.(target), ['page-one', 'page-two']);
        const lines = readFileSync(log, 'utf8');
        assert.match(
          lines,
          /api --paginate --slurp repos\/acme\/widgets\/rules\/branches\/main\?per_page=100/
        );
      }
    );
  });

  test('requiredStatusChecks falls back when a branch required-check rule is malformed', () => {
    const detail = JSON.stringify({
      enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
      rules: [
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: [{ context: 'build-test' }] },
        },
      ],
    });
    withFakeGh(
      {
        FAKE_GH_BRANCH_RULES: JSON.stringify([
          { type: 'required_status_checks', parameters: { required_status_checks: [{}] } },
        ]),
        FAKE_GH_RULESETS_LIST: JSON.stringify([[{ id: 101, enforcement: 'active', name: 'main' }]]),
        FAKE_GH_RULESET_101: detail,
      },
      log => {
        assert.deepEqual(githubReview().requiredStatusChecks?.(target), ['build-test']);
        const lines = readFileSync(log, 'utf8');
        assert.match(lines, /repos\/acme\/widgets\/rules\/branches\/main/);
        assert.match(lines, /rulesets\?includes_parents=true/);
        assert.match(lines, /repos\/acme\/widgets\/rulesets\/101/);
      }
    );
  });

  test('requiredStatusChecks resolves detail documents, never summary-only list rows', () => {
    const detail = (include: string[], contexts: string[]) =>
      JSON.stringify({
        enforcement: 'active',
        conditions: { ref_name: { include, exclude: [] } },
        rules: [
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: contexts.map(context => ({ context })),
            },
          },
        ],
      });
    const env = {
      FAKE_GH_RULESETS_LIST: JSON.stringify([
        [
          { id: 101, enforcement: 'active', name: 'main' },
          { id: 102, enforcement: 'active', name: 'release' },
          { id: 103, enforcement: 'disabled', name: 'off' },
        ],
      ]),
      FAKE_GH_RULESET_101: detail(['refs/heads/main'], ['build-test', 'CodeQL']),
      FAKE_GH_RULESET_102: detail(['refs/heads/release'], ['release-only']),
    };
    withFakeGh(env, log => {
      assert.deepEqual(githubReview().requiredStatusChecks?.(target), ['build-test', 'CodeQL']);
      const lines = readFileSync(log, 'utf8');
      assert.match(lines, /repos\/acme\/widgets\/rulesets\/101/);
      assert.match(lines, /repos\/acme\/widgets\/rulesets\/102/);
      assert.doesNotMatch(lines, /repos\/acme\/widgets\/rulesets\/103/);
    });
  });

  test('checkAnnotations batches annotation levels in one GraphQL scan', () => {
    withFakeGh({}, log => {
      const got = githubReview().checkAnnotations('acme/widgets', 'abc123', new Set(['build']));
      assert.deepEqual(Object.fromEntries(got), { build: 2 });
      const lines = readFileSync(log, 'utf8');
      assert.match(lines, /checkSuites/);
      assert.doesNotMatch(lines, /check-runs\/1\/annotations/);
      assert.doesNotMatch(lines, /check-runs\/3\/annotations/);
      assert.doesNotMatch(lines, /commits\/abc123\/check-runs/);
    });
  });

  test('checkAnnotationsAsync batches annotation levels in one GraphQL scan', async () => {
    await withFakeGhAsync(async log => {
      const got = await githubReview().checkAnnotationsAsync!(
        'acme/widgets',
        'abc123',
        new Set(['kilo'])
      );
      assert.deepEqual(Object.fromEntries(got), { kilo: 1 });
      const lines = readFileSync(log, 'utf8');
      assert.match(lines, /checkSuites/);
      assert.doesNotMatch(lines, /check-runs\/2\/annotations/);
      assert.doesNotMatch(lines, /commits\/abc123\/check-runs/);
    });
  });

  test('checkAnnotations falls back to the REST scan when the GraphQL scan is incomplete', () => {
    withFakeGh({ FAKE_GH_ANN_SCAN_INCOMPLETE: '1' }, log => {
      const got = githubReview().checkAnnotations('acme/widgets', 'abc123', new Set(['build']));
      assertAnnotationFallbackEvidence(log, got, [1], []);
    });
  });

  test('checkAnnotations reuses complete per-run GraphQL evidence inside a partial REST fallback', () => {
    withFakeGh(PARTIAL_ANNOTATION_SCAN_ENV, assertPartialAnnotationEvidence);
  });

  test('partial annotation evidence correlates by stable node id, never by check name', () => {
    const runs = {
      check_runs: [
        { id: 1, node_id: 'CR_DIFFERENT', name: 'build' },
        { id: 3, node_id: 'CR_3', name: 'build' },
      ],
    };
    withFakeGh({ FAKE_GH_ANN_SCAN_PARTIAL: '1', FAKE_GH_RUNS: JSON.stringify(runs) }, log => {
      const got = githubReview().checkAnnotations('acme/widgets', 'abc123', new Set(['build']));
      // CR_1's GraphQL evidence belongs to a different run id even though
      // the check name matches; both REST runs must pay their own reads.
      assertAnnotationFallbackEvidence(log, got, [1, 3], []);
    });
  });

  test('checkAnnotationsAsync reuses complete per-run GraphQL evidence inside a partial REST fallback', async () => {
    await withFakeGhAsync(assertPartialAnnotationEvidenceAsync, PARTIAL_ANNOTATION_SCAN_ENV);
  });

  test('checkAnnotations stops on the gh wrapper quota instead of cascading into REST', () => {
    const quota =
      'Error: this Devin session has used all 50 of its gh calls for the current hour. ' +
      'gh was blocked by Devin, not by GitHub, to protect the shared GitHub API quota. retry in 60s.';
    withFakeGh({ FAKE_GH_ANN_SCAN_ERR: quota }, log => {
      assert.throws(
        () => githubReview().checkAnnotations('acme/widgets', 'abc123', new Set(['build'])),
        /gh was blocked by Devin, not by GitHub/
      );
      assert.doesNotMatch(readFileSync(log, 'utf8'), /commits\/abc123\/check-runs/);
    });
  });

  test('checkAnnotationsAsync stops on the gh wrapper quota instead of cascading into REST', async () => {
    const quota =
      'Error: this Devin session made 10 gh calls in the current minute, its limit. ' +
      'gh was blocked by Devin, not by GitHub. Retry in 12s.';
    await withFakeGhAsync(
      async log => {
        await assert.rejects(
          githubReview().checkAnnotationsAsync!('acme/widgets', 'abc123', new Set(['build'])),
          /gh was blocked by Devin, not by GitHub/
        );
        assert.doesNotMatch(readFileSync(log, 'utf8'), /commits\/abc123\/check-runs/);
      },
      { FAKE_GH_ANN_SCAN_ERR: quota }
    );
  });

  test('checkAnnotations propagates the wrapper quota from a REST annotation read', () => {
    const quota =
      'Error: this Devin session has used all 50 of its gh calls for the current hour. ' +
      'gh was blocked by Devin, not by GitHub. retry in 60s.';
    withFakeGh(
      {
        FAKE_GH_ANN_SCAN_INCOMPLETE: '1',
        FAKE_GH_ANN_FAIL: '1',
        FAKE_GH_ANN_ERR: quota,
      },
      () => {
        assert.throws(
          () => githubReview().checkAnnotations('acme/widgets', 'abc123', new Set(['kilo'])),
          /gh was blocked by Devin, not by GitHub/
        );
      }
    );
  });

  test('checkAnnotations treats a zero annotation count as complete evidence', () => {
    const env = {
      FAKE_GH_RUNS: JSON.stringify(ZERO_ANNOTATION_RUNS),
      FAKE_GH_ANN_SCAN_INCOMPLETE: '1',
    };
    withFakeGh(env, log => {
      assertZeroAnnotationEvidence(log, githubReview().checkAnnotations('acme/widgets', 'abc123'));
    });
  });

  test('checkAnnotationsAsync treats a zero annotation count as complete evidence', async () => {
    const env = {
      FAKE_GH_RUNS: JSON.stringify(ZERO_ANNOTATION_RUNS),
      FAKE_GH_ANN_SCAN_INCOMPLETE: '1',
    };
    await withFakeGhAsync(async log => {
      const got = await githubReview().checkAnnotationsAsync!('acme/widgets', 'abc123');
      assertZeroAnnotationEvidence(log, got);
    }, env);
  });

  // bro-2l7r9: an unbounded Promise.all spawned one gh child per check-run —
  // a 40-run CI suite was a ~2GB transient inside the caller's cgroup
  test('checkAnnotationsAsync bounds its in-flight annotation fetches', async () => {
    const runs = {
      check_runs: Array.from({ length: 8 }, (_, i) => ({ id: 10 + i, name: `r${i}` })),
    };
    await withFakeGhAsync(
      async log => {
        await githubReview().checkAnnotationsAsync!('acme/widgets', 'abc123');
        let inFlight = 0;
        let max = 0;
        for (const l of readFileSync(log, 'utf8').split('\n')) {
          if (l.startsWith('ANN-BEGIN')) {
            inFlight += 1;
            max = Math.max(max, inFlight);
          } else if (l.startsWith('ANN-END')) {
            inFlight -= 1;
          }
        }
        assert.ok(max > 1, `expected overlapped fetches, saw max ${max}`);
        assert.ok(max <= 4, `expected fan-out ≤4, saw ${max}`);
      },
      {
        FAKE_GH_RUNS: JSON.stringify(runs),
        FAKE_GH_ANN_SCAN_INCOMPLETE: '1',
        FAKE_GH_MARK: '1',
        FAKE_GH_ANN_SLEEP: '0.2',
      }
    );
  });

  // the per-call pool alone lets N overlapping probes fan 4N gh children
  // into one cgroup — the global budget in gh.ts caps the real total
  test('concurrent checkAnnotationsAsync calls share one gh child budget', async () => {
    const runs = {
      check_runs: Array.from({ length: 8 }, (_, i) => ({ id: 10 + i, name: `r${i}` })),
    };
    await withFakeGhAsync(
      async log => {
        await Promise.all([
          githubReview().checkAnnotationsAsync!('acme/widgets', 'aaa111'),
          githubReview().checkAnnotationsAsync!('acme/widgets', 'bbb222'),
          githubReview().checkAnnotationsAsync!('acme/widgets', 'ccc333'),
        ]);
        let inFlight = 0;
        let max = 0;
        for (const l of readFileSync(log, 'utf8').split('\n')) {
          if (l.startsWith('ANN-BEGIN')) {
            inFlight += 1;
            max = Math.max(max, inFlight);
          } else if (l.startsWith('ANN-END')) {
            inFlight -= 1;
          }
        }
        assert.ok(max > 4, `expected overlap across calls, saw max ${max}`);
        assert.ok(max <= 8, `expected shared fan-out ≤8, saw ${max}`);
      },
      {
        FAKE_GH_RUNS: JSON.stringify(runs),
        FAKE_GH_ANN_SCAN_INCOMPLETE: '1',
        FAKE_GH_MARK: '1',
        FAKE_GH_ANN_SLEEP: '0.2',
      }
    );
  });

  test('reviewThreads normalizes the graphql shape onto domain types', async () => {
    await withFakeGhAsync(async () => {
      const threads = await githubReview().reviewThreads(target);
      assert.equal(threads.length, 1);
      const [t] = threads;
      assert.deepEqual(
        { id: t!.id, resolved: t!.resolved, outdated: t!.outdated },
        { id: 'THR_1', resolved: false, outdated: false }
      );
      assert.deepEqual(
        {
          author: t!.comment!.author,
          bot: t!.comment!.bot,
          path: t!.comment!.path,
          line: t!.comment!.line,
        },
        { author: 'reviewer-bot', bot: true, path: 'a.ts', line: 3 }
      );
    });
  });

  test('reviewNotes reads pullRequest.comments as top-level issue notes', async () => {
    await withFakeGhAsync(async log => {
      const notes = await githubReview().reviewNotes!(target);
      assert.equal(notes.length, 1);
      assert.deepEqual(notes[0], {
        id: 'IC_1',
        author: 'kody-ai',
        bot: true,
        body: 'top-level verdict',
        createdAt: '2026-01-02T00:00:00Z',
        updatedAt: '2026-01-02T00:01:00Z',
        url: 'https://github.com/acme/widgets/pull/42#issuecomment-1',
      });
      assert.match(readFileSync(log, 'utf8'), /comments\(first: \$n/);
      // one terminal-page query total: the positive comments evidence above
      // is therefore the whole read, with no hidden reviewThreads fallback
      assert.equal(graphqlInvocationCount(log), 1);
    });
  });

  const notePage = (id: string, hasNextPage: boolean, endCursor: string | null) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage, endCursor },
              nodes: [
                {
                  id,
                  author: { login: 'kody-ai', __typename: 'Bot' },
                  body: `verdict ${id}`,
                  createdAt: '2026-01-02T00:00:00Z',
                },
              ],
            },
          },
        },
      },
    });

  test('reviewNotes follows comments pagination', async () => {
    await withFakeGhAsync(
      async log => {
        const notes = await githubReview().reviewNotes!(target);
        assert.deepEqual(
          notes.map(n => n.id),
          ['IC_1', 'IC_2']
        );
        assert.equal(graphqlInvocationCount(log), 2);
      },
      {
        FAKE_GH_NOTES: notePage('IC_1', true, 'cursor-1'),
        FAKE_GH_NOTES_P2: notePage('IC_2', false, null),
      }
    );
  });

  test('reviewNotes refuses a non-advancing comments cursor', async () => {
    await withFakeGhAsync(
      async () => {
        await assert.rejects(
          githubReview().reviewNotes!(target),
          /comments pagination did not advance/
        );
      },
      {
        FAKE_GH_NOTES: notePage('IC_1', true, 'cursor-1'),
        FAKE_GH_NOTES_P2: notePage('IC_1', true, 'cursor-1'),
      }
    );
  });

  test('reviewNotes refuses a truncated comments page without a cursor', async () => {
    await withFakeGhAsync(
      async () => {
        await assert.rejects(githubReview().reviewNotes!(target), /no next cursor/);
      },
      { FAKE_GH_NOTES: notePage('IC_1', true, null) }
    );
  });

  test('commitTime reads the committer clock and refuses malformed SHAs', async () => {
    await withFakeGhAsync(async () => {
      const sha = 'a'.repeat(40);
      assert.equal(githubReview().commitTime!('acme/widgets', sha), '2026-01-01T00:00:00Z');
      assert.equal(
        await githubReview().commitTimeAsync!('acme/widgets', sha),
        '2026-01-01T00:00:00Z'
      );
      assert.throws(() => githubReview().commitTime!('acme/widgets', 'not-a-sha'), /invalid/);
    });
  });

  test('scanMergedPrs folds a chunk of PRs into one aliased query', async () => {
    await withFakeGhAsync(async log => {
      const scans = await githubReview().scanMergedPrs!([
        { repo: 'acme/widgets', pr: 7 },
        { repo: 'acme/widgets', pr: 8 },
      ]);
      assert.equal(scans.size, 2);
      const s = scans.get(7)!;
      assert.equal(s.info.mergeSha, 'abc123');
      assert.equal(s.info.mergedAt, '2026-01-02T00:00:00Z');
      assert.equal(s.updatedAt, '2026-01-03T00:00:00Z');
      assert.deepEqual(s.labels, ['bug']);
      assert.equal(s.threads.length, 1);
      assert.equal(s.threads[0]!.id, 'THR_1');
      assert.equal(s.threads[0]!.comment!.author, 'reviewer-bot');
      // both PRs ride ONE graphql call — the per-PR serial probes are
      // what made a wide collect crawl (the logged query is multi-line,
      // so assertions match the whole log)
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      assert.equal(calls.filter(l => l.startsWith('api graphql')).length, 1);
      assert.match(readFileSync(log, 'utf8'), /s0: pullRequest\(number: 7\)/);
      assert.match(readFileSync(log, 'utf8'), /s1: pullRequest\(number: 8\)/);
    });
  });

  test('scanMergedPrs treats one malformed scan row as a miss, not a chunk failure', async () => {
    const malformed = {
      title: 'bad row',
      url: 'https://github.com/acme/widgets/pull/7',
      mergedAt: '2026-01-02T00:00:00Z',
      updatedAt: '2026-01-03T00:00:00Z',
      mergeCommit: { oid: 'abc123' },
      labels: { nodes: [] },
      reviewThreads: {
        pageInfo: { hasNextPage: false },
        nodes: [{ id: 'THR_BAD', isResolved: false, isOutdated: false }],
      },
    };
    await withFakeGhAsync(
      async () => {
        const scans = await githubReview().scanMergedPrs!([{ repo: 'acme/widgets', pr: 7 }]);
        assert.equal(scans.size, 0);
      },
      { FAKE_GH_SCAN_NODE: JSON.stringify(malformed) }
    );
  });

  test('scanMergedPrs reports progress per chunk', async () => {
    await withFakeGhAsync(async () => {
      const marks: Array<[number, number]> = [];
      await githubReview().scanMergedPrs!([{ repo: 'acme/widgets', pr: 7 }], {
        onProgress: (d, t) => marks.push([d, t]),
      });
      assert.deepEqual(marks, [[1, 1]]);
    });
  });

  test('labelPrs writes add+remove in one pr edit and re-queries updatedAt', async () => {
    await withFakeGhAsync(async log => {
      const out = await githubReview().labelPrs!([
        {
          t: { repo: 'acme/widgets', pr: 7 },
          add: ['debt:collected'],
          remove: ['debt:clean'],
        },
        {
          t: { repo: 'acme/widgets', pr: 8 },
          add: ['debt:clean'],
          remove: [],
        },
      ]);
      assert.deepEqual([...out.entries()].sort(), [
        [7, '2026-02-02T00:00:00Z'],
        [8, '2026-02-02T00:00:00Z'],
      ]);
      const lines = readFileSync(log, 'utf8');
      assert.match(
        lines,
        /pr edit 7 --repo acme\/widgets --add-label debt:collected --remove-label debt:clean/
      );
      assert.match(lines, /pr edit 8 --repo acme\/widgets --add-label debt:clean/);
      assert.doesNotMatch(lines, /--remove-label $|--remove-label\n/m);
      // one batched updatedAt re-query — no per-PR `pr view`
      assert.match(lines, /u0: pullRequest\(number: \d+\) \{ updatedAt \}/);
      assert.equal(lines.split('\n').filter(l => l.startsWith('pr view')).length, 0);
    });
  });

  test('resolveThread picks the mutation by the unresolve flag', () => {
    withFakeGh({}, log => {
      githubReview().resolveThread('THR_1');
      githubReview().resolveThread('THR_2', true);
      const lines = readFileSync(log, 'utf8');
      assert.match(lines, /resolveReviewThread/);
      assert.match(lines, /unresolveReviewThread/);
    });
  });

  test('applyThreadMutations runs reply and resolve phases as separate aliased calls', () => {
    const replyBatch = { data: { m0: { comment: { id: 'C1' } } } };
    const resolveBatch = {
      data: {
        m0: { thread: { isResolved: true } },
        m1: { thread: { isResolved: true } },
      },
    };
    withFakeGh(
      {
        FAKE_GH_REPLY_BATCH_OUT: JSON.stringify(replyBatch),
        FAKE_GH_RESOLVE_BATCH_OUT: JSON.stringify(resolveBatch),
      },
      log => {
        const outcomes = githubReview().applyThreadMutations?.([
          { action: 'reply', threadId: 'THR_1', body: 'fixed' },
          { action: 'resolve', threadId: 'THR_1' },
          { action: 'resolve', threadId: 'THR_2' },
        ]);
        assert.deepEqual(outcomes, [{ ok: true }, { ok: true }, { ok: true }]);
        const calls = readFileSync(log, 'utf8')
          .split('\n')
          .filter(l => l.startsWith('api graphql'));
        assert.equal(calls.length, 2);
        assert.match(calls[0] ?? '', /m0: addPullRequestReviewThreadReply/);
        assert.doesNotMatch(calls[0] ?? '', /resolveReviewThread/);
        assert.match(calls[1] ?? '', /m0: resolveReviewThread/);
        assert.match(calls[1] ?? '', /m1: resolveReviewThread/);
        assert.doesNotMatch(calls[1] ?? '', /addPullRequestReviewThreadReply/);
      }
    );
  });

  test('a failed reply vetoes only its own thread resolve — other threads still resolve', () => {
    const replyBatch = {
      data: { m0: null },
      errors: [{ message: 'host rejected the reply', path: ['m0'] }],
    };
    const resolveBatch = { data: { m0: { thread: { isResolved: true } } } };
    withFakeGh(
      {
        FAKE_GH_REPLY_BATCH_OUT: JSON.stringify(replyBatch),
        FAKE_GH_RESOLVE_BATCH_OUT: JSON.stringify(resolveBatch),
      },
      log => {
        const outcomes = githubReview().applyThreadMutations?.([
          { action: 'reply', threadId: 'THR_1', body: 'fixed' },
          { action: 'resolve', threadId: 'THR_1' },
          { action: 'resolve', threadId: 'THR_2' },
        ]);
        assert.deepEqual(
          outcomes?.map(o => o.ok),
          [false, false, true]
        );
        assert.match(outcomes?.[1]?.ok === false ? outcomes[1].error : '', /resolve skipped/);
        const calls = readFileSync(log, 'utf8')
          .split('\n')
          .filter(l => l.startsWith('api graphql'));
        assert.equal(calls.length, 2);
        assert.match(calls[1] ?? '', /id0=THR_2/);
        assert.doesNotMatch(calls[1] ?? '', /THR_1/);
      }
    );
  });

  test('applyThreadMutations degrades a transport-wide batch failure to the per-thread path', () => {
    withFakeGh({ FAKE_GH_BATCH_TRANSPORT_ERR: '1' }, log => {
      const outcomes = githubReview().applyThreadMutations?.([
        { action: 'reply', threadId: 'THR_1', body: 'fixed' },
        { action: 'resolve', threadId: 'THR_2' },
      ]);
      assert.deepEqual(outcomes, [{ ok: true }, { ok: true }]);
      const lines = readFileSync(log, 'utf8');
      const calls = lines.split('\n').filter(l => l.startsWith('api graphql'));
      // failed reply batch + direct reply retry, then failed resolve batch +
      // direct resolve retry — the phase boundary survives the fallback path
      assert.equal(calls.length, 4);
      assert.equal(calls.filter(l => l.includes('m0:')).length, 2);
    });
  });

  const resolveMutations = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ action: 'resolve' as const, threadId: `THR_${i}` }));
  const resolvedThreadData = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`m${i}`, { thread: { isResolved: true } }])
    );

  test('applyThreadMutations chunks aliases instead of crossing the batch bound', () => {
    const data = resolvedThreadData(25);
    withFakeGh({ FAKE_GH_BATCH_OUT: JSON.stringify({ data }) }, log => {
      const outcomes = githubReview().applyThreadMutations?.(resolveMutations(26));
      assert.equal(outcomes?.length, 26);
      assert.equal(
        outcomes?.every(o => o.ok),
        true
      );
      const lines = readFileSync(log, 'utf8');
      assert.equal(lines.split('\n').filter(l => l.startsWith('api graphql')).length, 2);
    });
  });

  test('applyThreadMutations preserves completed chunk outcomes when quota stops a later chunk', () => {
    withQuotaCounter(
      'BATCH',
      '1',
      { FAKE_GH_BATCH_OUT: JSON.stringify({ data: resolvedThreadData(25) }) },
      log => {
        const outcomes = githubReview().applyThreadMutations?.(resolveMutations(26));
        assert.equal(outcomes?.length, 26);
        const errors = outcomes?.map(o => (o.ok ? 'ok' : o.error)) ?? [];
        assert.deepEqual(errors.slice(0, 25), Array(25).fill('ok'));
        assert.match(errors[25] ?? '', /gh was blocked by Devin, not by GitHub/);
        assert.equal(graphqlInvocationCount(log), 2);
      }
    );
  });

  test('applyThreadMutations does not start the resolve phase after quota stops replies', () => {
    withQuotaCounter('BATCH', '0', {}, log => {
      const outcomes = githubReview().applyThreadMutations?.([
        { action: 'reply', threadId: 'THR_1', body: 'fixed' },
        { action: 'resolve', threadId: 'THR_1' },
      ]);
      assert.equal(outcomes?.length, 2);
      assertMutationOks(outcomes, [false, false]);
      for (const outcome of outcomes ?? []) {
        assertQuotaOutcome(outcome);
      }
      assert.equal(graphqlInvocationCount(log), 1);
    });
  });

  test('applyThreadMutations preserves direct writes that landed before fallback quota', () => {
    withQuotaCounter('DIRECT', '1', { FAKE_GH_BATCH_TRANSPORT_ERR: '1' }, log => {
      const outcomes = githubReview().applyThreadMutations?.([
        { action: 'reply', threadId: 'THR_1', body: 'fixed' },
        { action: 'reply', threadId: 'THR_2', body: 'fixed' },
        { action: 'reply', threadId: 'THR_3', body: 'fixed' },
      ]);
      assertMutationOks(outcomes, [true, false, false]);
      for (const outcome of outcomes?.slice(1) ?? []) {
        assertQuotaOutcome(outcome);
      }
      assert.equal(graphqlInvocationCount(log), 3);
    });
  });

  test('mergedPrInfo returns the mergedAt the API reports', () => {
    withFakeGh({}, () => {
      const info = githubReview().mergedPrInfo(target);
      assert.equal(info.mergedAt, '2026-01-02T00:00:00Z');
      assert.equal(info.mergeSha, 'abc123');
    });
  });

  test('mergedPrInfo throws when a MERGED PR reports no mergedAt', () => {
    withFakeGh({ FAKE_GH_NO_MERGED_AT: '1' }, () => {
      assert.throws(() => githubReview().mergedPrInfo(target), /no mergedAt/);
    });
  });

  test('mergedPrs explicit ids throws when every fetch fails — an outage, not N unmerged PRs', () => {
    withFakeGh({ FAKE_GH_PR_VIEW_FAIL: '7,8' }, () => {
      assert.throws(
        () => githubReview().mergedPrs('acme/widgets', { ids: [7, 8] }),
        /authentication required/
      );
    });
  });

  test('mergedPrs explicit ids deduplicates — one fetch, one row per id', () => {
    withFakeGh({}, log => {
      const prs = githubReview().mergedPrs('acme/widgets', { ids: [7, 7, 8, 7] });
      assert.equal(prs.length, 2);
      const lines = readFileSync(log, 'utf8');
      assert.equal(lines.split('\n').filter(l => l.startsWith('pr view 7 ')).length, 1);
      assert.equal(lines.split('\n').filter(l => l.startsWith('pr view 8 ')).length, 1);
    });
  });

  test('mergedPrs mergedSince goes into the search query — the cap cannot crowd the window out', () => {
    withFakeGh({}, log => {
      const prs = githubReview().mergedPrs('acme/widgets', {
        limit: 10,
        mergedSince: '2026-01-01T00:00:00Z',
      });
      assert.equal(prs.length, 1);
      assert.match(readFileSync(log, 'utf8'), /pr list .*--search merged:>=2026-01-01\n/);
    });
  });

  test('mergedPrs state=closed adds is:unmerged — merged rows cannot crowd the cap out', () => {
    withFakeGh({}, log => {
      githubReview().mergedPrs('acme/widgets', { limit: 10, state: 'closed' });
      const lines = readFileSync(log, 'utf8');
      assert.match(lines, /pr list .*--state closed/);
      assert.match(lines, /--search is:unmerged\n/);
    });
  });

  test('mergedPrs state=all adds is:closed — open rows cannot crowd the cap out', () => {
    withFakeGh({}, log => {
      githubReview().mergedPrs('acme/widgets', { limit: 10, state: 'all' });
      assert.match(readFileSync(log, 'utf8'), /--search is:closed\n/);
    });
  });

  test('mergedPrs explicit ids keeps partial results and warns with the gh error', () => {
    withFakeGh({ FAKE_GH_PR_VIEW_FAIL: '8' }, () => {
      const errs: string[] = [];
      const origError = console.error;
      console.error = (msg: unknown) => errs.push(String(msg));
      try {
        const prs = githubReview().mergedPrs('acme/widgets', { ids: [7, 8] });
        assert.equal(prs.length, 1);
        assert.equal(prs[0]!.mergedAt, '2026-01-02T00:00:00Z');
      } finally {
        console.error = origError;
      }
      assert.match(errs.join('\n'), /fetch failed — .*authentication required/);
    });
  });

  test('mergePr pins the head and returns the post-merge state', () => {
    withFakeGh({}, log => {
      const state = githubReview().mergePr(target, {
        method: 'squash',
        expectedHeadSha: 'abc123',
        deleteBranch: true,
      });
      assert.equal(state, 'MERGED');
      assert.match(
        readFileSync(log, 'utf8'),
        /pr merge 42 --squash --repo acme\/widgets --match-head-commit abc123 --delete-branch/
      );
    });
  });

  // --- stacks: the async merge endpoint is the only way in ----------------------
  //
  // GitHub rejects GraphQL mergePullRequest (what `gh pr merge` is) and the
  // sync REST merge for a stack member. Both detection signals are covered:
  // the `.stack` field on the PR read, and the rejection itself.

  const STACK_PULL =
    '{"base":{"ref":"stack/s/1-a"},"stack":{"base":{"ref":"main"},"id":9,"number":3,"position":2,"size":4}}';

  test('mergePr sends a stack member to merge-async, never `gh pr merge`', () => {
    withFakeGh({ FAKE_GH_PULL: STACK_PULL }, log => {
      const state = githubReview().mergePr(target, {
        method: 'squash',
        expectedHeadSha: 'abc123',
        // a lower layer's deletion closes every PR stacked on it — the
        // async path must not carry the flag
        deleteBranch: true,
      });
      assert.equal(state, 'MERGED');
      const calls = readFileSync(log, 'utf8');
      assert.doesNotMatch(calls, /pr merge 42/);
      assert.doesNotMatch(calls, /delete-branch/);
      assert.match(
        calls,
        /api -X PUT repos\/acme\/widgets\/pulls\/42\/merge-async -f sha=abc123 -f merge_action=direct_merge -f merge_method=squash/
      );
    });
  });

  test('mergePr reports an enqueued stack merge as the state the PR is really in', () => {
    withFakeGh(
      {
        FAKE_GH_PULL: STACK_PULL,
        FAKE_GH_ASYNC: '{"status":"enqueued","details":{"message":"added to queue"}}',
        FAKE_GH_PR_STATE: 'OPEN',
      },
      () => {
        // enqueued is final for the REQUEST, not for the PR — the
        // authoritative re-read is what the caller sees, so a queue hold
        // reads as "still open" instead of a landed merge
        assert.equal(
          githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' }),
          'OPEN'
        );
      }
    );
  });

  test('mergeAsync waits out a pending request by polling its uuid', () => {
    withFakeGh(
      {
        FAKE_GH_ASYNC:
          '{"status":"pending","details":{"uuid":"u-1","merge_action":"direct_merge"}}',
        FAKE_GH_ASYNC_POLL: '{"status":"merged","details":{"sha":"abc123"}}',
      },
      log => {
        const naps: number[] = [];
        mergeAsync(
          target,
          { method: 'squash', expectedHeadSha: 'abc123' },
          { base: 'main' },
          {
            sleep: ms => naps.push(ms),
          }
        );
        assert.deepEqual(naps, [2_000]);
        assert.match(
          readFileSync(log, 'utf8'),
          /api repos\/acme\/widgets\/pulls\/42\/merge-async\/u-1/
        );
      }
    );
  });

  test('mergeAsync never naps past the watch deadline', () => {
    // a 1s budget with the default 2s gap: an unclamped sleep carries the
    // loop a whole interval past the deadline before it can notice
    withFakeGh(
      {
        FAKE_GH_ASYNC: '{"status":"pending","details":{"uuid":"u-4"}}',
        FAKE_GH_ASYNC_POLL: '{"status":"merged","details":{"sha":"abc123"}}',
      },
      () => {
        const naps: number[] = [];
        // pin the clock: `started` reads T, every later read T+600 — the
        // nap must be the 400ms left, not the full 1s budget nor the 2s
        // gap (the only in-process Date.now calls on this path are
        // pollAsyncMerge's started/elapsed reads)
        const realNow = Date.now;
        let clockReads = 0;
        Date.now = () => (clockReads++ === 0 ? 1_000_000 : 1_000_600);
        try {
          mergeAsync(
            target,
            { method: 'squash', expectedHeadSha: 'abc123' },
            { base: 'main' },
            {
              sleep: ms => naps.push(ms),
              deadlineMs: 1_000,
            }
          );
        } finally {
          Date.now = realNow;
        }
        assert.deepEqual(naps, [400]);
      }
    );
  });

  test('mergePr asks for the merge queue when the base branch requires one', () => {
    withFakeGh({ FAKE_GH_PULL: STACK_PULL, FAKE_GH_QUEUE: '1' }, log => {
      githubReview().mergePr(target, {
        method: 'rebase',
        expectedHeadSha: 'abc123',
        admin: true,
      });
      const call = readFileSync(log, 'utf8')
        .split('\n')
        .find(l => l.includes('merge-async'));
      assert.match(call ?? '', /-f merge_action=merge_queue/);
      // the queue owns the strategy — a custom merge_method is rejected
      assert.doesNotMatch(call ?? '', /merge_method/);
      assert.match(call ?? '', /-F bypass_rules=true/);
    });
  });

  test('the legacy fallback asks for the queue on the PR base, not the stack target', () => {
    // STACK_PULL is position 2 of 4: it merges INTO stack/s/1-a while the
    // stack targets main. The queue that governs this merge is the one on
    // the branch it lands on, so the fallback query names stack/s/1-a.
    // Asking about main instead would push the PR at a queue that does not
    // govern its own base -- and miss one that does, if stack/s/1-a ever
    // requires it.
    withFakeGh({ FAKE_GH_PULL: STACK_PULL, FAKE_GH_MERGE_PROBE_ERR: '1' }, log => {
      githubReview().mergePr(target, {
        method: 'squash',
        expectedHeadSha: 'abc123',
      });
      const query = readFileSync(log, 'utf8')
        .split('\n')
        .find(l => l.includes('mergeQueue(branch:'));
      assert.match(query ?? '', /b=stack\/s\/1-a/);
      assert.doesNotMatch(query ?? '', /b=main/);
    });
  });

  test('a merge rejected as stack-only falls back to merge-async (no `.stack` field seen)', () => {
    withFakeGh(
      {
        FAKE_GH_PR_MERGE_ERR:
          'GraphQL: This pull request must be merged using the asynchronous merge REST API.',
        FAKE_GH_ASYNC: '{"status":"merged","details":{"sha":"abc123"}}',
      },
      log => {
        assert.equal(
          githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' }),
          'MERGED'
        );
        assert.match(
          readFileSync(log, 'utf8'),
          /api -X PUT repos\/acme\/widgets\/pulls\/42\/merge-async/
        );
      }
    );
  });

  test('an ordinary merge failure propagates — no async retry behind a red gate', () => {
    withFakeGh({ FAKE_GH_PR_MERGE_ERR: 'Base branch is missing required checks' }, log => {
      assert.throws(
        () => githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' }),
        /missing required checks/
      );
      assert.doesNotMatch(readFileSync(log, 'utf8'), /merge-async/);
    });
  });

  test('a branch-policy refusal retries through host auto-merge', () => {
    withFakeGh(
      { FAKE_GH_PR_MERGE_ERR: 'base branch policy prohibits the merge — add --auto' },
      log => {
        assert.equal(
          githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' }),
          'MERGED'
        );
        const calls = readFileSync(log, 'utf8');
        assert.match(calls, /pr merge 42 --squash --repo acme\/widgets --match-head-commit abc123/);
        assert.match(
          calls,
          /pr merge 42 --squash --repo acme\/widgets --match-head-commit abc123 --auto/
        );
      }
    );
  });

  test('autoMerge never keeps a branch-policy refusal final', () => {
    withFakeGh(
      { FAKE_GH_PR_MERGE_ERR: 'base branch policy prohibits the merge — add --auto' },
      log => {
        assert.throws(
          () =>
            githubReview().mergePr(target, {
              method: 'squash',
              expectedHeadSha: 'abc123',
              autoMerge: 'never',
            }),
          /base branch policy prohibits the merge/
        );
        assert.doesNotMatch(readFileSync(log, 'utf8'), /--auto/);
      }
    );
  });

  test('mergeAsync resolves a 409 by polling the uuid the rejection carries', () => {
    withFakeGh(
      {
        FAKE_GH_ASYNC_ERR:
          '{"status":"pending","details":{"uuid":"u-9","merge_action":"direct_merge"}}',
        FAKE_GH_ASYNC_POLL: '{"status":"merged","details":{"sha":"abc123"}}',
      },
      log => {
        mergeAsync(
          target,
          { method: 'squash', expectedHeadSha: 'abc123' },
          { base: 'main' },
          {
            sleep: () => {},
          }
        );
        assert.match(readFileSync(log, 'utf8'), /merge-async\/u-9/);
      }
    );
  });

  test('mergeAsync throws the API reason on a failed request', () => {
    withFakeGh(
      {
        FAKE_GH_ASYNC: '{"status":"failed","details":{"message":"Base branch is protected"}}',
      },
      () => {
        assert.throws(
          () =>
            mergeAsync(
              target,
              { method: 'squash', expectedHeadSha: 'abc123' },
              { base: 'main' },
              {
                sleep: () => {},
              }
            ),
          /failed — Base branch is protected/
        );
      }
    );
  });

  test('mergeAsync preserves the gh wrapper quota retry hint instead of inventing an unobservable merge', () => {
    const quota =
      'Error: this Devin session has used all 50 of its gh calls for the current hour. ' +
      'gh was blocked by Devin, not by GitHub, to protect the shared GitHub API quota. retry in 60s.';
    withFakeGh({ FAKE_GH_ASYNC_ERR: quota }, () => {
      assert.throws(
        () =>
          mergeAsync(
            target,
            { method: 'squash', expectedHeadSha: 'abc123' },
            { base: 'main' },
            { sleep: () => {} }
          ),
        /gh was blocked by Devin, not by GitHub\. Retry in 60s\./
      );
    });
  });

  test('mergeAsync never reports an unsettled merge as landed', () => {
    const opts = { method: 'squash' as const, expectedHeadSha: 'abc123' };
    // pending with no uuid — nothing to poll
    withFakeGh({ FAKE_GH_ASYNC: '{"status":"pending","details":{}}' }, () => {
      assert.throws(
        () => mergeAsync(target, opts, { base: 'main' }, { sleep: () => {} }),
        /pending with no uuid/
      );
    });
    // a result GET that 404s (the record is gone) is unobservable, not merged
    withFakeGh(
      {
        FAKE_GH_ASYNC_ERR: '',
        FAKE_GH_ASYNC: '{"status":"pending","details":{"uuid":"u-2"}}',
        FAKE_GH_POLL_ERR: 'gh: Not Found (HTTP 404)',
      },
      () => {
        assert.throws(
          () => mergeAsync(target, opts, { base: 'main' }, { sleep: () => {} }),
          /no observable status/
        );
      }
    );
    // the watch gives up rather than blocking forever; the merge itself
    // keeps running on GitHub's side
    withFakeGh({ FAKE_GH_ASYNC: '{"status":"pending","details":{"uuid":"u-3"}}' }, () => {
      assert.throws(
        () =>
          mergeAsync(
            target,
            opts,
            { base: 'main' },
            {
              sleep: () => {},
              deadlineMs: 0,
            }
          ),
        /still pending/
      );
    });
  });

  test('an unreadable merge probe falls back to the sync merge, not a blind async one', () => {
    withFakeGh({ FAKE_GH_PULL_ERR: '1', FAKE_GH_MERGE_PROBE_ERR: '1' }, log => {
      assert.equal(
        githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' }),
        'MERGED'
      );
      const calls = readFileSync(log, 'utf8');
      assert.match(calls, /pr merge 42 --squash/);
      assert.doesNotMatch(calls, /merge-async/);
    });
  });

  // --- queues on unstacked PRs (spec bro-huy5o.6) ---------------------------

  test('mergePr enqueues a NON-stack PR whose base requires the queue', () => {
    withFakeGh({ FAKE_GH_PULL: '{"base":{"ref":"main"}}', FAKE_GH_QUEUE: '1' }, log => {
      githubReview().mergePr(target, {
        method: 'rebase',
        expectedHeadSha: 'abc123',
      });
      const calls = readFileSync(log, 'utf8');
      assert.doesNotMatch(calls, /pr merge 42/);
      assert.doesNotMatch(calls, /delete-branch/);
      const call = calls.split('\n').find(l => l.includes('merge-async -f'));
      assert.match(call ?? '', /-f sha=abc123 -f merge_action=merge_queue/);
      // the queue owns the strategy — merge_method is rejected with it
      assert.doesNotMatch(call ?? '', /merge_method/);
    });
  });

  test('a non-stack PR on a queue-less base still merges directly — and pays one probe', () => {
    withFakeGh({ FAKE_GH_PULL: '{"base":{"ref":"main"}}' }, log => {
      githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' });
      const calls = readFileSync(log, 'utf8');
      // current GitHub answers stack membership, base, and the base-scoped
      // queue verdict in one pull-request GraphQL probe; the older branch
      // probe is only the GHES fallback
      assert.equal(calls.split('\n').filter(l => l.includes('isMergeQueueEnabled')).length, 1);
      assert.equal(calls.split('\n').filter(l => l.includes('mergeQueue(branch:')).length, 0);
      assert.match(calls, /pr merge 42 --squash/);
      assert.doesNotMatch(calls, /merge-async/);
    });
  });

  test('merge routing evidence from the gate snapshot replaces a second probe', () => {
    withFakeGh({}, log => {
      githubReview().mergePr(target, {
        method: 'squash',
        expectedHeadSha: 'abc123',
        route: { base: 'main', stacked: false, queued: false },
      });
      const calls = readFileSync(log, 'utf8');
      assert.equal(
        calls
          .split('\n')
          .filter(l => l.includes('isMergeQueueEnabled') || l.includes('mergeQueue(branch:'))
          .length,
        0
      );
      assert.match(calls, /pr merge 42 --squash/);
    });
  });

  test('the queue verdict the caller computed reaches mergeAsync — no second probe', () => {
    withFakeGh({ FAKE_GH_PULL: '{"base":{"ref":"main"}}', FAKE_GH_QUEUE: '1' }, log => {
      githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' });
      assert.equal(
        readFileSync(log, 'utf8')
          .split('\n')
          .filter(l => l.includes('isMergeQueueEnabled') || l.includes('mergeQueue(branch:'))
          .length,
        1
      );
    });
  });

  test('a sync refusal naming the merge queue enqueues without re-probing', () => {
    withFakeGh(
      {
        FAKE_GH_PULL: '{"base":{"ref":"main"}}',
        FAKE_GH_PR_MERGE_ERR:
          'GraphQL: the base branch requires a merge queue. Add the pull request to the merge queue.',
        FAKE_GH_ASYNC: '{"status":"enqueued","details":{"message":"added to queue"}}',
        FAKE_GH_PR_STATE: 'OPEN',
      },
      log => {
        assert.equal(
          githubReview().mergePr(target, { method: 'squash', expectedHeadSha: 'abc123' }),
          'OPEN'
        );
        const calls = readFileSync(log, 'utf8');
        const call = calls.split('\n').find(l => l.includes('merge-async -f'));
        assert.match(call ?? '', /-f merge_action=merge_queue/);
        assert.doesNotMatch(call ?? '', /merge_method/);
        // GitHub just gave the queue verdict — the proactive probe ran
        // once up front, and the refusal doesn't pay a second one
        assert.equal(
          calls
            .split('\n')
            .filter(l => l.includes('isMergeQueueEnabled') || l.includes('mergeQueue(branch:'))
            .length,
          1
        );
      }
    );
  });

  test('mergeAsync honors a precomputed queue verdict with no base to probe', () => {
    withFakeGh({ FAKE_GH_ASYNC: '{"status":"enqueued","details":{}}' }, log => {
      mergeAsync(target, { method: 'squash', expectedHeadSha: 'abc123' }, { queued: true });
      const calls = readFileSync(log, 'utf8');
      assert.match(calls, /merge_action=merge_queue/);
      assert.doesNotMatch(calls, /mergeQueue\(branch:/);
    });
  });

  test('facade resolution picks github via connectors.reviews config', () => {
    registerConnector(githubConnector);
    const dir = mkdtempSync(join(tmpdir(), 'bro-gh-facade-'));
    try {
      const f = facade('reviews', { dir }, { prefer: { reviews: 'github' } });
      assert.equal(typeof f.prMeta, 'function');
      assert.equal(f.prLink('acme/widgets', 7), '[#7](https://github.com/acme/widgets/pull/7)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- the projection's Fixes wiring (spec bro-z2z7f) -------------------------

  test('linkCloses stamps Fixes refs ahead of the bro trailer, which stays last', () => {
    withFakeGh({ FAKE_GH_BODY: 'the work\n\n<!-- bro: {"type":"feature"} -->' }, log => {
      githubReview().linkCloses!(target, ['7', '9']);
      const calls = readFileSync(log, 'utf8');
      assert.match(
        calls,
        /pr edit 42 --repo acme\/widgets --body the work\n\nFixes #7\nFixes #9\n\n<!-- bro: \{"type":"feature"\} -->/
      );
      assert.equal(calls.split('pr edit').length - 1, 1);
    });
  });

  test('linkCloses is idempotent — an already-wired ref is not re-stamped', () => {
    withFakeGh({ FAKE_GH_BODY: 'closes #7 — done deal\n\nmore prose' }, log => {
      githubReview().linkCloses!(target, ['7', '8']);
      const calls = readFileSync(log, 'utf8');
      assert.match(calls, /--body closes #7 — done deal\n\nmore prose\n\nFixes #8/);
      assert.equal(calls.split('Fixes #7').length - 1, 0);
    });
  });

  test('linkCloses on a fully-wired body edits nothing', () => {
    withFakeGh({ FAKE_GH_BODY: 'fixes #7 and resolves #8' }, log => {
      githubReview().linkCloses!(target, ['7', '8']);
      const calls = readFileSync(log, 'utf8');
      assert.match(calls, /pr view 42 --repo acme\/widgets --json body/);
      assert.doesNotMatch(calls, /pr edit/);
    });
  });

  test('a keyword embedded in a longer word does not count as wired', () => {
    // 'unresolved #7' must not satisfy the closer check — without the
    // word boundary 'resolved' inside 'unresolved' would match
    withFakeGh({ FAKE_GH_BODY: 'unresolved #7 and prefixes #9' }, log => {
      githubReview().linkCloses!(target, ['7', '9']);
      assert.match(
        readFileSync(log, 'utf8'),
        /pr edit 42 --repo acme\/widgets --body unresolved #7 and prefixes #9\n\nFixes #7\nFixes #9/
      );
    });
  });

  test('linkCloses remerges onto a body that moved under the stamp', () => {
    // the author's edit lands between the merge read and the guard
    // re-read — the stamp must merge into THEIR body, not overwrite it
    // with the stale snapshot (bro-g29ww)
    withFakeGh(
      { FAKE_GH_BODY: 'v1', FAKE_GH_SWAP_VIEW: '2', FAKE_GH_SWAP_BODY: 'author edit' },
      log => {
        githubReview().linkCloses!(target, ['7']);
        const calls = readFileSync(log, 'utf8');
        assert.equal(calls.split('pr edit').length - 1, 1);
        assert.match(calls, /--body author edit\n\nFixes #7/);
        assert.doesNotMatch(calls, /--body v1/);
      }
    );
  });

  test('linkCloses re-stamps a stamp a racing write clobbered', () => {
    // the concurrent write lands behind our edit on a stale snapshot —
    // the post-write read sees our refs missing and remerges into the
    // fresher body, preserving their content (bro-g29ww)
    withFakeGh({ FAKE_GH_BODY: 'orig', FAKE_GH_EDIT_CLOBBER: 'concurrent rewrite' }, log => {
      githubReview().linkCloses!(target, ['7']);
      const calls = readFileSync(log, 'utf8');
      assert.equal(calls.split('pr edit').length - 1, 2);
      assert.match(calls, /--body orig\n\nFixes #7/);
      assert.match(calls, /--body concurrent rewrite\n\nFixes #7/);
    });
  });

  test('linkCloses gives up bounded when the body churns under it', () => {
    withFakeGh({ FAKE_GH_BODY: 'x', FAKE_GH_CHURN: '1' }, log => {
      assert.throws(() => githubReview().linkCloses!(target, ['7']), /kept changing/);
      assert.doesNotMatch(readFileSync(log, 'utf8'), /pr edit/);
    });
  });

  test('linkCloses on an empty body stamps bare Fixes lines', () => {
    withFakeGh({ FAKE_GH_BODY: '' }, log => {
      githubReview().linkCloses!(target, ['7', '9']);
      assert.match(
        readFileSync(log, 'utf8'),
        /pr edit 42 --repo acme\/widgets --body Fixes #7\nFixes #9/
      );
    });
  });

  test('linkCloses with no refs never touches the host', () => {
    withFakeGh({}, log => {
      githubReview().linkCloses!(target, []);
      assert.equal(readFileSync(log, 'utf8').trim(), '');
    });
  });
});

async function withFakeGhAsync(
  fn: (log: string) => Promise<void>,
  env: Record<string, string> = {}
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'bro-fake-gh-'));
  const log = join(dir, 'gh.log');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'gh'), FAKE_GH);
  chmodSync(join(dir, 'gh'), 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}:${prevPath}`;
  const prevEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, { FAKE_GH_LOG: log, ...env });
  try {
    await fn(log);
  } finally {
    process.env.PATH = prevPath;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.FAKE_GH_LOG;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('prMetaAsync falls back to essential metadata when optional CI fields are not accessible', async () => {
  await withFakeGhAsync(
    async log => {
      const meta = await githubReview().prMetaAsync!(target);
      assertPrMetaPermissionFallback(meta, log);
    },
    { FAKE_GH_PR_META_FULL_FORBIDDEN: '1' }
  );
});

// --- act.requireApproval: current-head / latest-per-reviewer verdict ------
// (bro-3vy93 round 2 — principal audit): the approval that counts names the
// head being merged, bots never count, a standing objection vetoes, and the
// approvers allowlist narrows "trusted" to named logins.

const HEAD_SHA = 'b'.repeat(40);
const STALE_SHA = 'a'.repeat(40);
const T = (d: string): string => `2026-01-${d}T00:00:00Z`;

const review = (
  login: string | null,
  typename: string,
  state: string,
  sha: string,
  submittedAt: string
): PrReviewNode => ({
  state,
  submittedAt,
  commit: { oid: sha },
  author: login === null ? null : { __typename: typename, login },
});

describe('headApprovalVerdict', () => {
  test('a human approval on the current head passes', () => {
    const v = headApprovalVerdict(
      [review('alice', 'User', 'APPROVED', HEAD_SHA, T('02'))],
      HEAD_SHA
    );
    assert.deepEqual(v, { approved: true });
  });

  test('a human approval on a superseded head is stale — not a sign-off', () => {
    const v = headApprovalVerdict(
      [review('alice', 'User', 'APPROVED', STALE_SHA, T('02'))],
      HEAD_SHA
    );
    assert.equal(v.approved, false);
    assert.match(v.reason!, /predates the current head/);
  });

  test("an approval overridden by the same reviewer's newer objection blocks", () => {
    const v = headApprovalVerdict(
      [
        review('alice', 'User', 'APPROVED', STALE_SHA, T('01')),
        review('alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('02')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, false);
    assert.match(v.reason!, /changes requested by alice/);
  });

  test("another reviewer's standing objection vetoes a current-head approval", () => {
    const v = headApprovalVerdict(
      [
        review('bob', 'User', 'CHANGES_REQUESTED', STALE_SHA, T('01')),
        review('alice', 'User', 'APPROVED', HEAD_SHA, T('02')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, false);
    assert.match(v.reason!, /changes requested by bob/);
  });

  test('re-approval on the current head clears the veto', () => {
    const v = headApprovalVerdict(
      [
        review('bob', 'User', 'CHANGES_REQUESTED', STALE_SHA, T('01')),
        review('bob', 'User', 'APPROVED', HEAD_SHA, T('02')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, true);
  });

  test('bot-only approvals never satisfy the gate', () => {
    const v = headApprovalVerdict(
      [review('ci-bot', 'Bot', 'APPROVED', HEAD_SHA, T('02'))],
      HEAD_SHA
    );
    assert.equal(v.approved, false);
    assert.match(v.reason!, /bot approvals/);
  });

  test('the approvers allowlist narrows which humans count', () => {
    const reviews = [review('bob', 'User', 'APPROVED', HEAD_SHA, T('02'))];
    const denied = headApprovalVerdict(reviews, HEAD_SHA, ['alice']);
    assert.equal(denied.approved, false);
    assert.match(denied.reason!, /outside act\.approvers/);
    assert.equal(headApprovalVerdict(reviews, HEAD_SHA, ['bob']).approved, true);
    // host logins are case-insensitive
    assert.equal(headApprovalVerdict(reviews, HEAD_SHA, ['BOB']).approved, true);
  });

  test('a stale approval from an untrusted login names the allowlist, not the head', () => {
    // telling the operator "re-approve" would be wrong — bob's
    // re-approval still falls outside act.approvers
    const v = headApprovalVerdict(
      [review('bob', 'User', 'APPROVED', STALE_SHA, T('02'))],
      HEAD_SHA,
      ['alice']
    );
    assert.equal(v.approved, false);
    assert.match(v.reason!, /outside act\.approvers/);
    // but a stale approval from a TRUSTED login still names the head
    const t = headApprovalVerdict(
      [review('alice', 'User', 'APPROVED', STALE_SHA, T('02'))],
      HEAD_SHA,
      ['alice']
    );
    assert.match(t.reason!, /predates the current head/);
  });

  test('unattributable and non-decision reviews are ignored', () => {
    const v = headApprovalVerdict(
      [
        review(null, 'User', 'APPROVED', HEAD_SHA, T('02')),
        review('alice', 'User', 'COMMENTED', HEAD_SHA, T('03')),
        review('alice', 'User', 'DISMISSED', HEAD_SHA, T('04')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, false);
    assert.equal(v.reason, 'no approving reviews');
  });

  test('a later comment never disturbs a standing approval', () => {
    const v = headApprovalVerdict(
      [
        review('alice', 'User', 'APPROVED', HEAD_SHA, T('01')),
        review('alice', 'User', 'COMMENTED', HEAD_SHA, T('02')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, true);
  });

  test('a dismissed latest review suppresses that reviewer — an older approval cannot resurface', () => {
    const v = headApprovalVerdict(
      [
        review('alice', 'User', 'APPROVED', HEAD_SHA, T('01')),
        review('alice', 'User', 'APPROVED', HEAD_SHA, T('02')),
        review('alice', 'User', 'DISMISSED', HEAD_SHA, T('03')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, false);
  });

  test('a re-approval after a dismissal stands again', () => {
    const v = headApprovalVerdict(
      [
        review('alice', 'User', 'APPROVED', HEAD_SHA, T('01')),
        review('alice', 'User', 'DISMISSED', HEAD_SHA, T('02')),
        review('alice', 'User', 'APPROVED', HEAD_SHA, T('03')),
      ],
      HEAD_SHA
    );
    assert.equal(v.approved, true);
  });

  test('no reviews is not approved', () => {
    const v = headApprovalVerdict([], HEAD_SHA);
    assert.equal(v.approved, false);
    assert.equal(v.reason, 'no approving reviews');
  });
});

describe('githubReview humanApproved', { skip: WIN32 }, () => {
  const page = (headSha: string, nodes: PrReviewNode[], next: string | null) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            headRefOid: headSha,
            reviews: {
              pageInfo: { hasNextPage: next !== null, endCursor: next },
              nodes,
            },
          },
        },
      },
    });

  test('paginates the reviews connection to the verdict', () => {
    // the qualifying human approval sits on the SECOND page — a
    // first-page-only read is the regression this guards (audit r2)
    const p1 = page(HEAD_SHA, [review('ci-bot', 'Bot', 'APPROVED', HEAD_SHA, T('01'))], 'cur2');
    const p2 = page(HEAD_SHA, [review('alice', 'User', 'APPROVED', HEAD_SHA, T('02'))], null);
    withFakeGh({ FAKE_GH_REVIEWS_P1: p1, FAKE_GH_REVIEWS_P2: p2 }, log => {
      const v = githubReview().humanApproved!(target) as ApprovalVerdict;
      assert.equal(v.approved, true);
      const calls = readFileSync(log, 'utf8');
      assert.match(calls, /after: "cur2"/);
    });
  });

  test('binds the approval to the live headSha — a stale approval refuses', () => {
    const p1 = page(HEAD_SHA, [review('alice', 'User', 'APPROVED', STALE_SHA, T('01'))], null);
    withFakeGh({ FAKE_GH_REVIEWS_P1: p1 }, () => {
      const v = githubReview().humanApproved!(target) as ApprovalVerdict;
      assert.equal(v.approved, false);
      assert.match(v.reason!, /predates the current head/);
      // and the bound head rides the verdict so the fetch can prove the
      // approval named the head being merged
      assert.equal(v.headSha, HEAD_SHA);
    });
  });

  test('a page without the reviews connection throws — incomplete, not complete', () => {
    // a missing `reviews` field used to read as "history complete" —
    // a CHANGES_REQUESTED sitting on the unread connection would pass
    const p1 = JSON.stringify({
      data: { repository: { pullRequest: { headRefOid: HEAD_SHA } } },
    });
    withFakeGh({ FAKE_GH_REVIEWS_P1: p1 }, () => {
      assert.throws(() => githubReview().humanApproved!(target), /reviews page incomplete/);
    });
  });

  test('hasNextPage with no endCursor throws — it cannot read the rest', () => {
    const p1 = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            headRefOid: HEAD_SHA,
            reviews: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    withFakeGh({ FAKE_GH_REVIEWS_P1: p1 }, () => {
      assert.throws(() => githubReview().humanApproved!(target), /pagination did not advance/);
    });
  });

  test('a cursor that repeats the one just consumed throws instead of spinning', () => {
    // p2 claims another page but hands back the same cursor — the loop
    // would otherwise request page 2 forever (the sync probe blocking
    // the event loop on a hostile/stuck host)
    const p1 = page(HEAD_SHA, [], 'cur2');
    const p2 = page(HEAD_SHA, [], 'cur2');
    withFakeGh({ FAKE_GH_REVIEWS_P1: p1, FAKE_GH_REVIEWS_P2: p2 }, () => {
      assert.throws(() => githubReview().humanApproved!(target), /pagination did not advance/);
    });
  });

  test('the async loop fails closed the same way — one shared page step', async () => {
    const p1 = JSON.stringify({
      data: { repository: { pullRequest: { headRefOid: HEAD_SHA } } },
    });
    const fake = armFakeGh({ FAKE_GH_REVIEWS_P1: p1 });
    try {
      await assert.rejects(
        githubReview().humanApprovedAsync!(target) as Promise<unknown>,
        /reviews page incomplete/
      );
    } finally {
      fake.restore();
    }
  });
});

// --- standing veto reviews (bro-n1foa) ---------------------------------------

const vnode = (
  id: string | undefined,
  login: string | null,
  typename: string,
  state: string,
  sha: string,
  at: string,
  body?: string
): PrReviewNode => ({
  ...(id !== undefined ? { id } : {}),
  state,
  submittedAt: at,
  commit: { oid: sha },
  ...(body !== undefined ? { body } : {}),
  author: login === null ? null : { __typename: typename, login },
});

describe('standingVetoes', () => {
  test('the latest decision review per reviewer decides — a newer objection stands over an older approval', () => {
    const vetoes = standingVetoes([
      vnode('PRR_1', 'alice', 'User', 'APPROVED', HEAD_SHA, T('01')),
      vnode('PRR_2', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('02')),
    ]);
    assert.deepEqual(
      vetoes.map(v => v.id),
      ['PRR_2']
    );
  });

  test('a re-approval or a dismissal clears that reviewer\u2019s veto', () => {
    assert.deepEqual(
      standingVetoes([
        vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01')),
        vnode('PRR_2', 'alice', 'User', 'APPROVED', HEAD_SHA, T('02')),
      ]),
      []
    );
    assert.deepEqual(
      standingVetoes([
        vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01')),
        vnode('PRR_2', 'alice', 'User', 'DISMISSED', HEAD_SHA, T('02')),
      ]),
      []
    );
  });

  test('every reviewer\u2019s standing objection counts — bots included (the kody-ai case)', () => {
    const vetoes = standingVetoes([
      vnode('PRR_1', 'kody-ai', 'Bot', 'CHANGES_REQUESTED', HEAD_SHA, T('01')),
      vnode('PRR_2', 'bob', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('02')),
      vnode('PRR_3', 'carol', 'User', 'APPROVED', HEAD_SHA, T('03')),
    ]);
    assert.deepEqual(vetoes.map(v => v.id).sort(), ['PRR_1', 'PRR_2']);
  });

  test('unattributable authors stand alone — keyed on the review id, never merged', () => {
    const vetoes = standingVetoes([
      vnode('PRR_1', null, 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01')),
      vnode('PRR_2', null, 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('02')),
    ]);
    assert.equal(vetoes.length, 2);
  });

  test('a review with no node id drops out — it cannot be dismissed safely', () => {
    const vetoes = standingVetoes([
      vnode(undefined, 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01')),
      vnode('PRR_2', 'bob', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('02')),
    ]);
    assert.deepEqual(
      vetoes.map(v => v.id),
      ['PRR_2']
    );
  });

  test('commented and pending reviews never veto', () => {
    assert.deepEqual(
      standingVetoes([
        vnode('PRR_1', 'alice', 'User', 'COMMENTED', HEAD_SHA, T('01')),
        vnode('PRR_2', 'bob', 'User', 'PENDING', HEAD_SHA, T('02')),
      ]),
      []
    );
  });
});

describe('githubReview vetoReviews', { skip: WIN32 }, () => {
  const vpage = (headSha: string, nodes: PrReviewNode[], next: string | null) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            headRefOid: headSha,
            reviews: {
              pageInfo: { hasNextPage: next !== null, endCursor: next },
              nodes,
            },
          },
        },
      },
    });

  const tpage = (
    nodes: Array<{
      id?: string;
      resolved: boolean;
      outdated: boolean;
      reviewIds: string[];
      /** set → comments.pageInfo.hasNextPage with this endCursor —
       *  the >100-comments overflow the rest-pagination covers */
      commentsNext?: string;
    }>,
    next: string | null = null
  ) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: next !== null, endCursor: next },
              nodes: nodes.map((n, i) => ({
                id: n.id ?? `THR_${i}`,
                isResolved: n.resolved,
                isOutdated: n.outdated,
                comments: {
                  pageInfo: {
                    hasNextPage: n.commentsNext !== undefined,
                    endCursor: n.commentsNext ?? null,
                  },
                  nodes: n.reviewIds.map(id => ({ pullRequestReview: { id } })),
                },
              })),
            },
          },
        },
      },
    });

  /** One comments-rest page for the node(id:) follow-up read. */
  const cpage = (reviewIds: string[], next: string | null = null) =>
    JSON.stringify({
      data: {
        node: {
          comments: {
            pageInfo: { hasNextPage: next !== null, endCursor: next },
            nodes: reviewIds.map(id => ({ pullRequestReview: { id } })),
          },
        },
      },
    });

  test('a veto whose referenced threads all resolved+outdated reads stale', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [
        vnode(
          'PRR_1',
          'kody-ai',
          'Bot',
          'CHANGES_REQUESTED',
          HEAD_SHA,
          T('01'),
          'findings inline — also please audit the auth path'
        ),
      ],
      null
    );
    const threads = tpage([
      { resolved: true, outdated: true, reviewIds: ['PRR_1'] },
      { resolved: true, outdated: true, reviewIds: ['PRR_1'] },
      // another review's live thread must not stain this veto
      { resolved: false, outdated: false, reviewIds: ['PRR_other'] },
    ]);
    await withFakeGhAsync(
      async () => {
        const got = await githubReview().vetoReviews!(target);
        assert.equal(got.length, 1);
        assert.deepEqual(got[0], {
          id: 'PRR_1',
          author: 'kody-ai',
          submittedAt: T('01'),
          commitSha: HEAD_SHA,
          threads: 2,
          stale: true,
          // the body rides verbatim — a body-level objection is
          // invisible to the thread rule, so dismissal surfaces it
          body: 'findings inline — also please audit the auth path',
        });
      },
      { FAKE_GH_REVIEWS_P1: p1, FAKE_GH_VETO_THREADS: threads }
    );
  });

  test('resolved-but-current and unresolved threads keep the veto live', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [
        vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01')),
        vnode('PRR_2', 'bob', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('02')),
      ],
      null
    );
    const threads = tpage([
      // alice: resolved but NOT outdated — a "won't fix" on live code
      { resolved: true, outdated: false, reviewIds: ['PRR_1'] },
      // bob: outdated but still open
      { resolved: false, outdated: true, reviewIds: ['PRR_2'] },
    ]);
    await withFakeGhAsync(
      async () => {
        const got = await githubReview().vetoReviews!(target);
        assert.equal(got.length, 2);
        assert.equal(got.find(v => v.id === 'PRR_1')!.stale, false);
        assert.equal(got.find(v => v.id === 'PRR_2')!.stale, false);
      },
      { FAKE_GH_REVIEWS_P1: p1, FAKE_GH_VETO_THREADS: threads }
    );
  });

  test('a body-only veto references zero threads — LIVE, never stale', async () => {
    // zero thread refs is absence of evidence, not evidence of
    // staleness — the objection can live in the review body with no
    // thread anchor, and dismissal is destructive-leaning so every
    // uncertainty resolves toward live (codeant-ai on PR #1020)
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    const threads = tpage([{ resolved: false, outdated: false, reviewIds: ['PRR_other'] }]);
    await withFakeGhAsync(
      async () => {
        const got = await githubReview().vetoReviews!(target);
        assert.equal(got.length, 1);
        assert.equal(got[0]!.threads, 0);
        assert.equal(got[0]!.stale, false);
      },
      { FAKE_GH_REVIEWS_P1: p1, FAKE_GH_VETO_THREADS: threads }
    );
  });

  test('a veto attributed only past comments:first:100 still counts', async () => {
    // the veto's only thread comment sits beyond the first comments
    // page — without the node(id:) rest read the ref is invisible and
    // a live veto could read stale (codeant-ai on PR #1020)
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    const threads = tpage([
      {
        resolved: true,
        outdated: true,
        reviewIds: ['PRR_other'],
        commentsNext: 'ccur1',
      },
    ]);
    const rest = cpage(['PRR_1']);
    await withFakeGhAsync(
      async log => {
        const got = await githubReview().vetoReviews!(target);
        assert.equal(got.length, 1);
        assert.equal(got[0]!.threads, 1);
        assert.equal(got[0]!.stale, true);
        // the rest read fired against the thread's node id
        const calls = readFileSync(log, 'utf8');
        assert.match(calls, /node\(id: \$id\)/);
        assert.match(calls, /id=THR_0/);
        assert.match(calls, /after: "ccur1"/);
      },
      {
        FAKE_GH_REVIEWS_P1: p1,
        FAKE_GH_VETO_THREADS: threads,
        FAKE_GH_VETO_COMMENTS: rest,
      }
    );
  });

  test('comments rest pagination follows multiple pages', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    const threads = tpage([
      { resolved: false, outdated: false, reviewIds: ['PRR_other'], commentsNext: 'ccur1' },
    ]);
    // rest page 1 still has more; page 2 carries the veto's comment —
    // the thread is unresolved so the veto must read LIVE either way,
    // but the attribution has to reach it to prove the walk completed
    const rest1 = cpage(['PRR_other'], 'ccur2');
    const rest2 = cpage(['PRR_1']);
    await withFakeGhAsync(
      async () => {
        const got = await githubReview().vetoReviews!(target);
        assert.equal(got[0]!.threads, 1);
        assert.equal(got[0]!.stale, false);
      },
      {
        FAKE_GH_REVIEWS_P1: p1,
        FAKE_GH_VETO_THREADS: threads,
        FAKE_GH_VETO_COMMENTS: rest1,
        FAKE_GH_VETO_COMMENTS_P2: rest2,
      }
    );
  });

  test('a comments rest page that cannot advance throws — attribution unanswerable', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    const threads = tpage([
      { resolved: true, outdated: true, reviewIds: [], commentsNext: 'ccur1' },
    ]);
    // hasNextPage with the SAME cursor it was fetched after — a stuck
    // host, never a last page
    const stuck = cpage([], 'ccur1');
    await withFakeGhAsync(
      async () => {
        await assert.rejects(
          githubReview().vetoReviews!(target) as Promise<unknown>,
          /comments pagination did not advance/
        );
      },
      {
        FAKE_GH_REVIEWS_P1: p1,
        FAKE_GH_VETO_THREADS: threads,
        FAKE_GH_VETO_COMMENTS: stuck,
      }
    );
  });

  test('a truncated comments page without pageInfo throws — unanswerable', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    // comments.pageInfo missing entirely — can't prove the first:100
    // window was the whole connection
    const broken = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'THR_0',
                  isResolved: true,
                  isOutdated: true,
                  comments: { nodes: [] },
                },
              ],
            },
          },
        },
      },
    });
    await withFakeGhAsync(
      async () => {
        await assert.rejects(
          githubReview().vetoReviews!(target) as Promise<unknown>,
          /comments page incomplete/
        );
      },
      { FAKE_GH_REVIEWS_P1: p1, FAKE_GH_VETO_THREADS: broken }
    );
  });

  test('no standing veto returns [] without paying the threads read', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'APPROVED', HEAD_SHA, T('01'))],
      null
    );
    await withFakeGhAsync(
      async log => {
        const got = await githubReview().vetoReviews!(target);
        assert.deepEqual(got, []);
        // the veto→thread attribution query never fired — laziness is the
        // contract: only a standing CHANGES_REQUESTED pays for it
        assert.doesNotMatch(readFileSync(log, 'utf8'), /pullRequestReview/);
      },
      { FAKE_GH_REVIEWS_P1: p1 }
    );
  });

  test('paginates the threads connection for attribution', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    const t1 = tpage([], 'tcur2');
    const t2 = tpage([{ resolved: true, outdated: true, reviewIds: ['PRR_1'] }]);
    await withFakeGhAsync(
      async log => {
        const got = await githubReview().vetoReviews!(target);
        assert.equal(got[0]!.threads, 1);
        assert.equal(got[0]!.stale, true);
        assert.match(readFileSync(log, 'utf8'), /after: "tcur2"/);
      },
      { FAKE_GH_REVIEWS_P1: p1, FAKE_GH_VETO_THREADS: t1, FAKE_GH_VETO_THREADS_P2: t2 }
    );
  });

  test('a truncated threads page throws — staleness is unanswerable, never assumed', async () => {
    const p1 = vpage(
      HEAD_SHA,
      [vnode('PRR_1', 'alice', 'User', 'CHANGES_REQUESTED', HEAD_SHA, T('01'))],
      null
    );
    // pageInfo missing entirely — the fail-closed shape parseThreadPage
    // rejects for the thread axis applies here too
    const broken = JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } },
    });
    await withFakeGhAsync(
      async () => {
        await assert.rejects(
          githubReview().vetoReviews!(target) as Promise<unknown>,
          /reviewThreads page incomplete/
        );
      },
      { FAKE_GH_REVIEWS_P1: p1, FAKE_GH_VETO_THREADS: broken }
    );
  });
});

describe('githubReview dismissReview', { skip: WIN32 }, () => {
  test('issues dismissPullRequestReview with the review node id and message', () => {
    withFakeGh({}, log => {
      githubReview().dismissReview!(
        target,
        'PRR_kwDOUamqtM8AAAABWay27Q',
        'stale — threads resolved'
      );
      const calls = readFileSync(log, 'utf8');
      assert.match(calls, /dismissPullRequestReview/);
      // the node id + message travel as GraphQL variables, not inlined
      assert.match(calls, /reviewId=PRR_kwDOUamqtM8AAAABWay27Q/);
      assert.match(calls, /message=stale — threads resolved/);
    });
  });

  test('a host error propagates — the caller reports the real failure', () => {
    withFakeGh({ FAKE_GH_DISMISS_ERR: 'review not found' }, () => {
      assert.throws(
        () => githubReview().dismissReview!(target, 'PRR_x', 'msg'),
        /gh api failed|review not found/
      );
    });
  });
});
