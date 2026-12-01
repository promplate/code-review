#!/usr/bin/env bash
set -eo pipefail
head_sha() { bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" --jq .head.sha </dev/null; }
# A review publishes only onto the checkout it judged: the PR may have moved since, and a failed read must stay retryable.
current=$(head_sha) || { echo "::error::Could not refresh PR #$PR_NUMBER before publication."; exit 1; }
tree=$(git rev-parse HEAD)
# A hosted attempt publishes only the head its scheduler selected; an inline run publishes the checkout it judged.
if { [ "$REVIEW_HOSTED" = true ] && [ "$current" != "$HEAD_SHA" ]; } || [ "$current" != "$tree" ] \
  || ! jq -e -L "$GITHUB_ACTION_PATH/scripts" --arg sha "$current" 'include "summary"; reviewed($sha)' "$RUNNER_TEMP/review.json" > /dev/null; then
  bash "$GITHUB_ACTION_PATH/scripts/supersede.sh" "$current"
  exit 0
fi
# The review state carries the verdict; its body is optional for approvals. GitHub rejects APPROVE and REQUEST_CHANGES on the App's own PRs.
REVIEWS=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/reviews?per_page=100" --paginate </dev/null | jq -cs 'add // []')
# The last verdict as a whole, so the state it stands in and the head it judged cannot disagree.
VERDICT=$(jq -c '[.[] | select(.user.login == env.BOT_LOGIN and .state != "COMMENTED")] | last // {}' <<< "$REVIEWS")
LAST=$(jq -r '.state // ""' <<< "$VERDICT")
# On the App's own PRs, publish only a nonempty COMMENT review and use its body to avoid repeats.
COMMENT_VERDICT=$(jq -c '[.[] | select(.user.login == env.BOT_LOGIN and .state == "COMMENTED" and (.body // "" | test("\\S")))] | last // {}' <<< "$REVIEWS")
LAST_COMMENT=$(jq -r '.body // ""' <<< "$COMMENT_VERDICT")
# A comment rarely changes the verdict, and repeating a change request would duplicate its threads.
# Review comments must sit inside diff hunks, so must-fix issues elsewhere go into the body as permalinks, which GitHub renders as snippets.
HUNKS=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/files?per_page=100" --paginate \
  --jq '.[] | {(.filename): [.patch // "" | scan("@@ -\\d+(?:,\\d+)? \\+(\\d+)(?:,(\\d+))? @@") | (.[0] | tonumber) as $start | [$start, $start + (.[1] // "1" | tonumber)]]}' </dev/null | jq -cs add)
# The agent identifies existing discussions by thread ID. Read current state
# before trusting the reference; legacy verdicts without the field still work.
bash "$GITHUB_ACTION_PATH/scripts/review-threads.sh" list </dev/null > "$RUNNER_TEMP/review-threads.json"
jq -n --argjson review "$(cat "$RUNNER_TEMP/review.json")" --argjson hunks "$HUNKS" --slurpfile threads "$RUNNER_TEMP/review-threads.json" \
  --arg blob "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob/$tree" \
  --argjson verdict "$VERDICT" --argjson commentVerdict "$COMMENT_VERDICT" --arg author "$PR_AUTHOR" --arg last "$LAST" --arg lastComment "$LAST_COMMENT" --arg commit "$current" '
  def in_diff: .line as $line | any($hunks[.path][]?; .[0] <= $line and $line < .[1]);
  def reported: . as $issue |
    if $issue.thread_id != null then
      any($threads[0][]; .isResolved == false and .threadId == $issue.thread_id)
    elif $issue.review_id != null then
      # Only an applicable, nonempty review body on this exact head can stand in for an out-of-diff finding.
      ($issue | in_diff | not) and
      (if $author == env.BOT_LOGIN then $commentVerdict else $verdict | select(.state == "CHANGES_REQUESTED") end
        | .commit_id == $commit and (.id | tostring) == $issue.review_id and (.body // "" | test("\\S"))) // false
    elif has("thread_id") or has("review_id") then false
    else
      # Legacy verdicts did not identify discussions explicitly.
      any($threads[0][]; .isResolved == false and .firstComment.author == (env.BOT_LOGIN | rtrimstr("[bot]"))
        and .path == $issue.path and .firstComment.body == $issue.message and (.line == null or .line == $issue.line))
    end;
  if $review.conclusion == "failure" then [$review.annotations[] | select(.level == "failure") | select(reported | not)] as $issues
    | ([$issues[] | select(in_diff)] | length) as $inline
    | ([$review.summary, ($issues[] | select(in_diff | not) | "\(.message)\n\($blob)/\(.path)#L\(.line)")] | join("\n\n")) as $body
    # Silence only repeats: a new inline finding still publishes even when the body matches, and a human pull request keeps the standing change request only when there is one.
    | if ($inline == 0 and ($issues | length) == 0 and ($review.summary | test("\\S") | not))
         and ($author == env.BOT_LOGIN or $last == "CHANGES_REQUESTED") then empty
      # A self-review has no standing CHANGE_REQUESTED state. An explicitly referenced body
      # already includes the failure summary; do not post its summary again by itself.
      elif $author == env.BOT_LOGIN and ($issues | length) == 0 and
        any($review.annotations[]; .level == "failure" and .review_id != null and reported) and
        ($lastComment | startswith($review.summary + "\n\n")) then empty
      # Two runs can review one head; a standing change request with nothing new to say is not worth restating.
      elif $last == "CHANGES_REQUESTED" and $inline == 0 and ($issues | length) == 0 and $verdict.commit_id == $commit then empty
      # Findings outside the hunks live in the body and have no thread ID to match on the next review.
      elif $inline == 0 and ($body | test("\\S")) and
        (if $author == env.BOT_LOGIN then $body == $lastComment
         else $last == "CHANGES_REQUESTED" and $verdict.commit_id == $commit and $body == $verdict.body end) then empty
      else {
    event: (if $author == env.BOT_LOGIN then "COMMENT" else "REQUEST_CHANGES" end),
    # Restoring a change request still needs a body when every finding already has a thread.
    body: (if ($issues | length) == 0 and ($body | test("\\S") | not) then
      [$review.annotations[] | select(.level == "failure") | .message] | join("\n\n") else $body end),
    comments: [$issues[] | select(in_diff) | {path, line, side: "RIGHT", body: .message}]} end
  elif $author == env.BOT_LOGIN then
    if ($review.summary | test("\\S") | not) or $lastComment == $review.summary then empty else {event: "COMMENT", body: $review.summary} end
  elif $last == "APPROVED" then empty
  else {event: "APPROVE"} + (if $review.summary | test("\\S") then {body: $review.summary} else {} end) end
  # Pin every submitted review to the tree it judged, so a push racing the request cannot bind it to another commit.
  | . + {commit_id: $commit}' > "$RUNNER_TEMP/pr-review.json"
# Reactions and the checkpoint also depend on this head when the review itself is a duplicate.
latest=$(head_sha) || { echo "::error::Could not re-read PR #$PR_NUMBER before publication."; exit 1; }
if [ "$latest" != "$current" ]; then bash "$GITHUB_ACTION_PATH/scripts/supersede.sh" "$latest"; exit 0; fi
if [ -s "$RUNNER_TEMP/pr-review.json" ]; then
  bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/reviews --input "$RUNNER_TEMP/pr-review.json" </dev/null
fi
printf '%s\n' "$current" > "$RUNNER_TEMP/published-head"
