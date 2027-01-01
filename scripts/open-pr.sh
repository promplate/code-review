#!/usr/bin/env bash
# Usage: open-pr.sh <branch> <title> <body> <path>..., run inside a worktree based on origin/$BASE with the fix applied.
set -eo pipefail
if [ -z "$REVIEW_FIX_MODE" ]; then
  jq -n --arg ref "refs/heads/$1" --arg sha "$(git rev-parse HEAD)" '{ref: $ref, sha: $sha}' | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/git/refs" --input - > /dev/null
fi
REVIEW_NEW_BRANCH=true PR_STATE= HEAD_BRANCH="$1" bash "$GITHUB_ACTION_PATH/scripts/commit-fix.sh" "$2" "${@:4}"
# The PR stays a draft until this run saves its Codex session; the queued check run tells the PR's review which session to fork.
# If bot events are filtered, a hosted draft's ready event cannot pick up a queued check.
[[ "$AGENT" = true && "$REVIEW_SEPARATE_DISCUSSIONS" = true || "$REVIEW_FIX_MODE" = once && "$REVIEW_EXCLUDE_BOTS" = true ]] || bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/check-runs" -f name=code-review -f head_sha="$(git rev-parse HEAD)" -f status=queued -f external_id="$SESSION_KEY" \
  -f "output[title]=Waiting for the review that opened this PR" -f "output[summary]=This review continues the Codex session that opened the PR." < /dev/null > /dev/null
jq -n --arg head "$1" --arg base "$BASE" --arg title "$2" --arg body "$3" '{head: $head, base: $base, title: $title, body: $body, draft: true}' \
  | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls" --input - --jq .html_url | tee -a "$RUNNER_TEMP/forked-prs"
[ -z "${GITHUB_ENV:-}" ] || echo "FORKED_PRS=true" >> "$GITHUB_ENV"
