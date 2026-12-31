import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MirrorGitHubProjectConfigurationError,
  resolveMirrorGitHubProjectAtSetup,
  validateMirrorGitHubResolvedProjectV1,
} from './mirror-github-project.ts';
import type { MirrorGitHubTransport } from './mirror-github.ts';

function project(statusMap: Record<string, string> = {}) {
  return {
    ownerType: 'org' as const,
    owner: 'owner',
    number: 7,
    statusField: 'Status',
    statusMap: {
      open: 'Open',
      in_progress: 'In progress',
      blocked: 'Blocked',
      deferred: 'Deferred',
      closed: 'Closed',
      pinned: 'Pinned',
      hooked: 'Hooked',
      ...statusMap,
    },
  };
}

function graphqlTransport(
  body: unknown,
  seen: { query: string; variables: Record<string, unknown> }[] = []
) {
  return {
    transport: {
      rest: async (_method: string, path: string) => {
        if (path.startsWith('/repos/')) {
          return {
            status: 200,
            body: {
              owner: { type: 'Organization' },
              permissions: { triage: true },
            },
            headers: {},
          };
        }
        if (path.startsWith('/orgs/owner/issue-types')) {
          return {
            status: 200,
            body: ['Epic', 'Task', 'Bug', 'Feature'].map(name => ({ name, enabled: true })),
            headers: {},
          };
        }
        throw new Error(`unexpected setup REST path ${path}`);
      },
      graphql: async (query: string, variables: Record<string, unknown>) => {
        seen.push({ query, variables });
        return body;
      },
    } satisfies MirrorGitHubTransport,
    seen,
  };
}

function projectResponse(
  options = [
    { id: 'opt-open', name: 'Open' },
    { id: 'opt-progress', name: 'In progress' },
    { id: 'opt-blocked', name: 'Blocked' },
    { id: 'opt-deferred', name: 'Deferred' },
    { id: 'opt-closed', name: 'Closed' },
    { id: 'opt-pinned', name: 'Pinned' },
    { id: 'opt-hooked', name: 'Hooked' },
  ]
) {
  return {
    data: {
      organization: {
        projectV2: {
          id: 'PVT_project',
          viewerCanUpdate: true,
          field: { id: 'PVTSSF_status', options },
        },
      },
    },
  };
}

test('setup resolution returns lockable project, field, and UTF-8-ordered option ids', async () => {
  const { transport, seen } = graphqlTransport(projectResponse());
  const resolved = await resolveMirrorGitHubProjectAtSetup({
    backend: 'bd',
    repository: 'owner/repo',
    project: project(),
    transport,
  });
  assert.equal(resolved.projectId, 'PVT_project');
  assert.equal(resolved.statusFieldId, 'PVTSSF_status');
  assert.deepEqual(
    resolved.options.map(option => option.name),
    ['Blocked', 'Closed', 'Deferred', 'Hooked', 'In progress', 'Open', 'Pinned']
  );
  assert.equal(validateMirrorGitHubResolvedProjectV1(resolved), true);
  assert.deepEqual(seen[0]?.variables, { owner: 'owner', number: 7, statusField: 'Status' });
  assert.equal(seen[0]?.query.includes('organization(login: $owner)'), true);
});

test('setup resolution uses the user root for user-owned Projects', async () => {
  const response = projectResponse();
  const userResponse = {
    data: { user: structuredClone(response.data.organization) },
  };
  const { transport, seen } = graphqlTransport(userResponse);
  await resolveMirrorGitHubProjectAtSetup({
    backend: 'bd',
    repository: 'owner/repo',
    project: { ...project(), ownerType: 'user' },
    transport,
  });
  assert.equal(seen[0]?.query.includes('user(login: $owner)'), true);
});

test('missing required bd mappings fail before any GraphQL call', async () => {
  const { hooked: _hooked, ...statusMapWithoutHooked } = project().statusMap;
  const incomplete = { ...project(), statusMap: statusMapWithoutHooked };
  const { transport, seen } = graphqlTransport(projectResponse());
  await assert.rejects(
    () =>
      resolveMirrorGitHubProjectAtSetup({
        backend: 'bd',
        repository: 'owner/repo',
        project: incomplete,
        transport,
      }),
    error =>
      error instanceof MirrorGitHubProjectConfigurationError &&
      error.code === 'mirror.project_status_map_incomplete'
  );
  assert.deepEqual(seen, []);
});

test('missing configured Project options fail validation and are never created', async () => {
  const response = projectResponse([{ id: 'opt-open', name: 'Open' }]);
  const { transport } = graphqlTransport(response);
  await assert.rejects(
    () =>
      resolveMirrorGitHubProjectAtSetup({
        backend: 'bd',
        repository: 'owner/repo',
        project: project(),
        transport,
      }),
    error =>
      error instanceof MirrorGitHubProjectConfigurationError &&
      error.code === 'mirror.project_option_missing'
  );
});

test('missing Projects or fields are loud setup validation failures', async () => {
  const { transport } = graphqlTransport({ data: { organization: { projectV2: null } } });
  await assert.rejects(
    () =>
      resolveMirrorGitHubProjectAtSetup({
        backend: 'bd',
        repository: 'owner/repo',
        project: project(),
        transport,
      }),
    error =>
      error instanceof MirrorGitHubProjectConfigurationError &&
      error.code === 'mirror.project_or_field_missing'
  );
});

test('locked resolution validation rejects unsorted option bytes instead of repairing them', () => {
  assert.equal(
    validateMirrorGitHubResolvedProjectV1({
      projectId: 'PVT',
      statusFieldId: 'FIELD',
      options: [
        { id: '2', name: 'Z' },
        { id: '1', name: 'A' },
      ],
    }),
    false
  );
});
test('setup rejects a Project without viewerCanUpdate before going green', async () => {
  const response = projectResponse();
  const projectNode = response.data.organization.projectV2 as { viewerCanUpdate: boolean };
  projectNode.viewerCanUpdate = false;
  const { transport } = graphqlTransport(response);
  await assert.rejects(
    () =>
      resolveMirrorGitHubProjectAtSetup({
        backend: 'bd',
        repository: 'owner/repo',
        project: project(),
        transport,
      }),
    error =>
      error instanceof MirrorGitHubProjectConfigurationError &&
      error.code === 'mirror.project_update_permission_missing'
  );
});

test('setup rejects missing or disabled organization issue types without mutating them', async () => {
  const { transport, seen } = graphqlTransport(projectResponse());
  const originalRest = transport.rest;
  transport.rest = async (method, path) => {
    if (path.startsWith('/orgs/owner/issue-types')) {
      return {
        status: 200,
        body: [
          { name: 'Epic', enabled: true },
          { name: 'Task', enabled: false },
        ],
        headers: {},
      };
    }
    return originalRest(method, path);
  };
  await assert.rejects(
    () =>
      resolveMirrorGitHubProjectAtSetup({
        backend: 'bd',
        repository: 'owner/repo',
        project: project(),
        transport,
      }),
    error =>
      error instanceof MirrorGitHubProjectConfigurationError &&
      error.code === 'mirror.issue_type_missing'
  );
  assert.equal(seen.length, 0);
});
