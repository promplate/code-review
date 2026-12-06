#!/usr/bin/env bash
set -euo pipefail

# A custom ref is not an access-control boundary. Use the refreshed App credential.
if ! visibility=$(GH_TOKEN= GITHUB_TOKEN= bash "$(dirname "$0")/retry.sh" gh api --hostname github.com "repos/${GITHUB_REPOSITORY:?}" --jq '.visibility' </dev/null) || [ "$visibility" != private ]; then
  echo "::error::session snapshots require a verified private repository because they are unencrypted." >&2
  exit 1
fi
