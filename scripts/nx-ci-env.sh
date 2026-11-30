# Source after dependency installation in CI steps that invoke Nx.
# main pushes must write the shared cache; PR cache access is read-only and
# optional because forked/secretless PRs must still be able to verify locally.
if [ "${GITHUB_EVENT_NAME}" = "push" ] && [ "${GITHUB_REF}" = "refs/heads/main" ]; then
  nx_ci_token="${NX_CI_TOKEN_RW:-}"
  nx_ci_token_required=1
else
  nx_ci_token="${NX_CI_TOKEN_RO:-}"
  nx_ci_token_required=0
fi

if [ -z "$nx_ci_token" ]; then
  if [ "$nx_ci_token_required" = 1 ]; then
    echo "NX_CLOUD_ACCESS_TOKEN_RW is required for main pushes" >&2
    exit 1
  fi
  export NX_NO_CLOUD=true
else
  export NX_CLOUD_ACCESS_TOKEN="$nx_ci_token"
fi

unset NX_CI_TOKEN_RW NX_CI_TOKEN_RO nx_ci_token nx_ci_token_required
