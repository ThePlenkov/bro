/** Split the facade's `owner/name` repo identity for REST/GraphQL paths. */
export function splitRepo(repo: string): { owner: string; name: string } {
  const [, owner = '', name = ''] = /^([^\s/]+)\/([^\s/]+)$/.exec(repo) ?? [];
  if (owner === '' || name === '') {
    throw new Error(`invalid GitHub repository identity: ${repo}`);
  }
  return { owner, name };
}
