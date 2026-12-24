#!/usr/bin/env bash
set -eo pipefail
refresh_pr() {
  local pr ref
  pr=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" --jq '.state + " " + .head.sha + " " + .head.ref' </dev/null) || return 1
  read -r state latest ref <<< "$pr"
  [[ ( "$state" = open || "$state" = closed ) && -n "$latest" ]] || return 1
  # A push updates the branch ref before the PR API reports the new head; only the live tip can approve the whole PR.
  if [ "$state" = open ]; then
    ref=${ref:-${HEAD_BRANCH:-}}
    [ -z "$ref" ] || latest=$(bash "$GITHUB_ACTION_PATH/scripts/branch-head.sh" "$ref") || return 1
  fi
}
# A comment can start a run long after merge. Consume the discussion without authorizing a verdict or merge.
skip_closed_pr() {
  [ "$state" = closed ] || return 0
  bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh"
  # The trigger was in the prompt, so the live hook never records it. Same-second edits can share an ID.
  if [ "$GITHUB_EVENT_NAME" = issue_comment ] && [ -n "$ACTIVITY_ID" ] && [ "$(jq -r .action "$GITHUB_EVENT_PATH")" = created ]; then
    printf '%s\n' "$ACTIVITY_ID" >> "$RUNNER_TEMP/injected-deliveries.log"
  fi
  : > "$RUNNER_TEMP/pr-closed"
  exit 0
}
# A review publishes only onto the checkout it judged: the PR may have moved since, and a failed read must stay retryable.
refresh_pr || { echo "::error::Could not refresh PR #$PR_NUMBER before publication."; exit 1; }
current=$latest
tree=$(git rev-parse HEAD)
# A hosted attempt publishes only the head its scheduler selected; an inline run publishes the checkout it judged.
if { [ "$REVIEW_HOSTED" = true ] && [ "$current" != "$HEAD_SHA" ]; } || [ "$current" != "$tree" ] \
  || ! jq -e -L "$GITHUB_ACTION_PATH/scripts" --arg sha "$current" 'include "summary"; reviewed($sha)' "$RUNNER_TEMP/review.json" > /dev/null; then
  bash "$GITHUB_ACTION_PATH/scripts/supersede.sh" "$current"
  exit 0
fi
skip_closed_pr
# The review state carries the verdict; its body is optional for approvals. GitHub rejects APPROVE and REQUEST_CHANGES on the App's own PRs.
REVIEWS=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/reviews?per_page=100" --paginate </dev/null | jq -cs 'add // []')
# On the App's own PRs use the last COMMENT review, otherwise use the last formal verdict, including dismissals.
VERDICT=$(jq -c '[.[] | select(.user.login == env.BOT_LOGIN and ((.state == "COMMENTED") == (env.PR_AUTHOR == env.BOT_LOGIN)))] | last // {}' <<< "$REVIEWS")
# A comment rarely changes the verdict, and repeating a change request would duplicate its threads.
# Review comments must sit inside diff hunks, so must-fix issues elsewhere go into the body as permalinks, which GitHub renders as snippets.
HUNKS=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/files?per_page=100" --paginate \
  --jq '.[] | {(.filename): [.patch // "" | scan("@@ -\\d+(?:,\\d+)? \\+(\\d+)(?:,(\\d+))? @@") | (.[0] | tonumber) as $start | [$start, $start + (.[1] // "1" | tonumber)]]}' </dev/null | jq -cs add)
# A finding an earlier review posted and nobody resolved is already on the pull request; posting it again would open a second thread for one root cause.
# GraphQL bot logins omit the [bot] suffix used by REST.
THREADS=$(bash "$GITHUB_ACTION_PATH/scripts/review-threads.sh" list </dev/null \
  | jq -c --arg bot "$BOT_LOGIN" '[.[] | select(.isResolved == false) | {threadId, path, line, body: .firstComment.body, own: (.firstComment.author == ($bot | rtrimstr("[bot]")))}]')
jq -n -L "$GITHUB_ACTION_PATH/scripts" --rawfile document "$RUNNER_TEMP/review.json" \
  --arg blob "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob" \
  --arg author "$PR_AUTHOR" --arg commit "$current" '
  include "summary";
  ($document | fromjson) as $review | input as $hunks | input as $threads | input as $verdict | $verdict.state as $last |
  def in_diff: .line as $line | any($hunks[.path][]?; .[0] <= $line and $line < .[1]);
  # Resumed or recovered verdicts without an explicit thread ID retain exact matching against the App’s own threads.
  def reported: . as $issue |
    if has("thread_id") then $issue.thread_id != null and any($threads[]; .threadId == $issue.thread_id)
    else any($threads[]; .own and .path == $issue.path and .body == $issue.message and (.line == null or .line == $issue.line)) end;
  # Compare what readers see, without turning an old verdict into an attestation for this head.
  def review_text: if test("\\S") then gsub("^[\\r\\n]+|[\\r\\n]+$"; "") else "" end;
  ($verdict.body // "" | sub("(^|\\n\\n)<!-- code-review:reviewed-head=[[:alnum:]_-]+ -->[\\r\\n]*$"; "") | review_text) as $lastBody |
  if $review.conclusion == "failure" and $last == "CHANGES_REQUESTED"
     and (env.GITHUB_EVENT_NAME | IN("issue_comment", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread", "repository_dispatch")) then empty
  elif $review.conclusion == "failure" then [$review.annotations[] | select(.level == "failure") | select(reported | not)] as $issues
    | ([$issues[] | select(in_diff)] | length) as $inline
    | def body_at($sha): [$review.summary, ($issues[] | select(in_diff | not) | "\(.message)\n\($blob)/\($sha)/\(.path)#L\(.line)")] | join("\n\n");
    body_at($commit) as $body
    # Silence only repeats: a new inline finding still publishes even when the body matches, and a human pull request keeps the standing change request only when there is one.
    | if ($inline == 0 and ($issues | length) == 0 and ($review.summary | test("\\S") | not))
         and ($author == env.BOT_LOGIN or $last == "CHANGES_REQUESTED") then empty
      # Rebuild the candidate with the old SHA so generated permalinks alone cannot make it new.
      elif $inline == 0 and ($last | IN("CHANGES_REQUESTED", "COMMENTED")) and (body_at($verdict.commit_id) | review_text) == $lastBody then empty
      else {
    event: (if $author == env.BOT_LOGIN then "COMMENT" else "REQUEST_CHANGES" end),
    # Restoring a change request still needs a body when every finding already has a thread.
    body: (if ($issues | length) == 0 and ($body | test("\\S") | not) then
      [$review.annotations[] | select(.level == "failure") | .message] | join("\n\n") else $body end),
    comments: [$issues[] | select(in_diff) | {path, line, side: "RIGHT", body: .message}]} end
  elif $author == env.BOT_LOGIN then
    if (($review.summary | review_text) | IN("", $lastBody)) then empty else {event: "COMMENT", body: $review.summary} end
  elif $last == "APPROVED" and ($verdict | attests_to_head($commit)) and ($review.summary | review_text) == $lastBody then empty
  else {event: "APPROVE"} + (if $review.summary | test("\\S") then {body: $review.summary} else {} end) end
  # Pin every submitted review to the tree it judged, so a push racing the request cannot bind it to another commit.
  | . + {commit_id: $commit}
  | if .event == "COMMENT" then . else
      .body = ([.body // "" | select(test("\\S"))] + [reviewed_head_marker($commit)] | join("\n\n"))
    end' <(printf '%s\n' "$HUNKS" "$THREADS" "$VERDICT") > "$RUNNER_TEMP/pr-review.json"
# A workflow can appear while we prepare the review, even if the checkout still matches.
if [ "$REVIEW_HOSTED" != true ] && [ "$current" != "$HEAD_SHA" ]; then
  . "$GITHUB_ACTION_PATH/scripts/successor.sh"
  newer=$(review_successor "$current") || { echo "::error::Could not rule out a successor review for $current."; exit 1; }
  if [ -n "$newer" ]; then bash "$GITHUB_ACTION_PATH/scripts/supersede.sh" "$newer"; exit 0; fi
fi
# Reactions and the checkpoint also depend on this head when the review itself is a duplicate.
bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh"
refresh_pr || { echo "::error::Could not re-read PR #$PR_NUMBER before publication."; exit 1; }
if [ "$latest" != "$current" ]; then bash "$GITHUB_ACTION_PATH/scripts/supersede.sh" "$latest"; exit 0; fi
skip_closed_pr
# Either lookup can retry long enough for the subscription to reconnect after the last Stop scan.
bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh"
if [ -s "$RUNNER_TEMP/pr-review.json" ]; then
  # A retry can outlive the head and replay checks above. A fresh publication must
  # re-read them and existing reviews before another POST, including after a 429.
  if ! gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/reviews" --input "$RUNNER_TEMP/pr-review.json" </dev/null; then
    echo "::error::PR review publication failed. Rerun to revalidate the head and replay state before another submission."
    exit 1
  fi
fi
printf '%s\n' "$current" > "$RUNNER_TEMP/published-head"
