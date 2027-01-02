#!/usr/bin/env bash
set -eo pipefail
if [ ! -f "$RUNNER_TEMP/pr-closed" ]; then
  # Wait for every page before changing anything. A temporary PR-body eyes will be removed below.
  changes=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/reactions?per_page=100" --paginate </dev/null |
    jq -cse --arg eyes "$EYES_REACTION_PATH" --arg prefix "issues/$PR_NUMBER/reactions/" --slurpfile review "$RUNNER_TEMP/review.json" '
      select(length > 0 and all(.[]; type == "array")) |
      [.[][] | select(.user.login == env.BOT_LOGIN and ($prefix + (.id | tostring)) != $eyes)] as $ours |
      ($review[0].reactions | unique) as $wanted |
      {remove: [$ours[] | select(.content != "eyes") | select(.content as $content | $wanted | index($content) | not) | .id], add: ($wanted - [$ours[].content])}')
  jq -r '.remove[]' <<< "$changes" | while read -r id; do
    bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/reactions/$id" -X DELETE </dev/null
  done
fi
# The temporary eyes may be on a comment or review rather than the PR body.
bash "$GITHUB_ACTION_PATH/scripts/unmark-review.sh"
export EYES_REACTION_ID='' EYES_REACTION_PATH=''
if [ ! -f "$RUNNER_TEMP/pr-closed" ]; then
  jq -r '.add[]' <<< "$changes" | while read -r reaction; do
    bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/reactions" -f content="$reaction" </dev/null
  done
fi
