#!/usr/bin/env bash
# Usage: branch-head.sh <branch>
# A push updates the branch ref before the pull request API reports the new head, so read the live tip.
set -euo pipefail
bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/${GITHUB_REPOSITORY:?}/git/ref/heads/$1" </dev/null \
  | jq -er '.object.sha // empty'
