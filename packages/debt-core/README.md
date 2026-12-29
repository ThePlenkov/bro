# @broject/debt-core

Tool-agnostic debt-collection primitives shared by `bro` and embeddable
GitHub debt tooling.

The package deliberately has no runtime dependency on bro's config,
ledger, beads, or connector machinery. It carries:

- the ledger-compatible debt model and stable finding identity helpers;
- pure review-thread classification and collection;
- transport-neutral collector contracts and dedupe helpers;
- GitHub GraphQL search fragments, qualifiers, normalizers, and a small
  `gh api graphql` transport for attention debt (PRs requesting review
  and assigned issues).

## Install

```bash
npm i @broject/debt-core
```

Requires Node ≥ 26.4. The convenience GitHub fetchers require an
authenticated `gh` CLI; the query fragments and normalizers are
transport-neutral and can be used with any GraphQL client.

## Example

```ts
import {
  fetchReviewRequestedPrs,
  reviewerQualifier,
  GITHUB_REVIEWER_PRS_QUERY,
} from '@broject/debt-core';

const prs = fetchReviewRequestedPrs({ limit: 20, repo: 'owner/repo' });

// Or bring your own transport:
const query = GITHUB_REVIEWER_PRS_QUERY;
const variables = { q: reviewerQualifier({ repo: 'owner/repo' }), last: 20 };
```

`@broject/debt` is the bro-specific pipeline built on top of this core:
author-policy loading, harvest storage, PR labels, beads sync, scanner
collectors, and command wiring live there.
