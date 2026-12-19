#!/usr/bin/env bash
set -eo pipefail
merge=$(jq -c 'select(.conclusion == "success") | .merge // empty' "$RUNNER_TEMP/review.json")
[ -n "$merge" ] || exit 0
# The verdict already weighed CI and ran what it judged necessary, so a check still running or flaky is not a gate here.
# A push (such as a formatter) or a person can move the branch or close the PR while the review runs; merging then would land code no review saw, or fail on a closed PR.
# Only the publication from this attempt authorizes a merge, including any CI fix past HEAD_SHA.
if ! target=$(cat "$RUNNER_TEMP/published-head" 2>/dev/null) || [ -z "$target" ]; then
  echo "::notice::Not merging: this attempt did not publish a PR verdict."
  exit 0
fi
read -r state head < <(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" --jq '.state + " " + .head.sha' </dev/null)
[ "$state" = open ] || { echo "::notice::Not merging: the pull request is $state."; exit 0; }
[ "$head" = "$target" ] || { echo "::notice::Not merging: the branch moved past $target to $head."; exit 0; }
case ${MERGE_MESSAGE_POLICY:-} in
  "") ;;
  lowercase-squash)
    if ! "$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file "$GITHUB_ACTION_PATH/scripts/validate-squash-message.ts" <<< "$merge"; then
      echo "::error title=Automatic merge blocked::The proposed squash commit message violates the configured policy. The PR remains open."
      exit 1
    fi ;;
  *) echo "::error title=Automatic merge blocked::Unknown merge-message-policy."; exit 1 ;;
esac
log=$(mktemp)
trap 'rm -f "$log"' EXIT
# Keep stdout on fd 3 so tee forwards each retry's stderr even if the job is cancelled during backoff.
{
  bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh pr merge "$PR_NUMBER" --$(jq -r .method <<< "$merge") --subject "$(jq -r .subject <<< "$merge")" --body "$(jq -r .body <<< "$merge")" --match-head-commit "$target" </dev/null 2>&1 >&3 | tee "$log" >&2
} 3>&1 && exit 0
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ] && grep -Eq '^GraphQL: refusing to allow a GitHub App to create or update workflow( .+)? without (workflows|`workflows`) permission [(]mergePullRequest[)]$' "$log"; then
  message="Review published, but PR #$PR_NUMBER was not merged: the GitHub App lacks Workflows write permission. Ask a maintainer with permission to merge the reviewed commit."
  printf '::error title=Automatic merge blocked::%s\n' "$message"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '**Automatic merge blocked:** %s\n' "$message" >> "$GITHUB_STEP_SUMMARY"
  fi
fi
exit "$status"
