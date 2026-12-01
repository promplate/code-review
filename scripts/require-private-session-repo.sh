#!/usr/bin/env bash
set -euo pipefail

# A custom ref is not an access-control boundary. Use the refreshed App credential.
if ! visibility=$(GH_TOKEN= GITHUB_TOKEN= gh api --hostname github.com "repos/${GITHUB_REPOSITORY:?}" --jq '.visibility') || [ "$visibility" != private ]; then
  echo "::error::session-data-storage type git-refs requires a verified private repository because snapshots are unencrypted." >&2
  exit 1
fi
