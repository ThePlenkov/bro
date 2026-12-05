# Source after dependency installation in CI steps that invoke Nx.
# main pushes must write the shared cache; PR cache access is read-only.
# Forked/Dependabot PRs are secretless by design and verify locally instead.
if [ "${GITHUB_EVENT_NAME}" = "push" ] && [ "${GITHUB_REF}" = "refs/heads/main" ]; then
  nx_ci_token="${NX_CI_TOKEN_RW:-}"
  nx_ci_token_required=1
else
  nx_ci_token="${NX_CI_TOKEN_RO:-}"
  nx_ci_token_required=0
fi

nx_ci_secretless_pr=0
if [ "${GITHUB_EVENT_NAME}" = "pull_request" ] && [ -z "$nx_ci_token" ]; then
  nx_ci_secretless_pr=$(node -e '
    const event = require(process.env.GITHUB_EVENT_PATH);
    const fork = event.pull_request?.head?.repo?.fork === true;
    const dependabot = (process.env.GITHUB_ACTOR || "").startsWith("dependabot");
    process.stdout.write(fork || dependabot ? "1" : "0");
  ')
fi

if [ -z "$nx_ci_token" ]; then
  if [ "$nx_ci_token_required" = 1 ]; then
    echo "NX_CLOUD_ACCESS_TOKEN_RW is required for main pushes" >&2
    exit 1
  fi
  if [ "${GITHUB_EVENT_NAME}" = "pull_request" ] && [ "$nx_ci_secretless_pr" != 1 ]; then
    echo "NX_CLOUD_ACCESS_TOKEN_RO is required outside forked or Dependabot PRs" >&2
    exit 1
  fi
  export NX_NO_CLOUD=true
else
  export NX_CLOUD_ACCESS_TOKEN="$nx_ci_token"
fi

unset NX_CI_TOKEN_RW NX_CI_TOKEN_RO nx_ci_token nx_ci_token_required nx_ci_secretless_pr
