#!/usr/bin/env bash
set -eo pipefail
tree=$(git rev-parse HEAD)
# The branch may move after the last Stop hook, before the SSE writer catches up.
if [ "$REVIEW_HOSTED" = true ]; then
  # Resolve the live tip again. A hosted attempt hands off even a force push, but only on the scheduled branch.
  pr=$(bash "$GITHUB_ACTION_PATH/scripts/resolve-pr.sh" "$PR_NUMBER")
  current=$(jq -er 'select(.state == "closed" or (.state == "open" and .head.repo.full_name == env.GITHUB_REPOSITORY and .head.ref == env.HEAD_BRANCH))
    | .head.sha | select(type == "string" and length > 0)' <<< "$pr")
  PR_STATE=$(jq -r .state <<< "$pr")
  export PR_STATE
  [ "$current" = "$HEAD_SHA" ] || NEWER=$current
else
  # Pushes made with GITHUB_TOKEN, such as CI autofixes, start no workflow, so this review covers them instead of leaving them to a newer run.
  PUSHED=$(jq -Rrs '[split("\n")[] | select(startswith("data: ")) | .[6:] | fromjson? // empty | .event as $event | .body | fromjson
    | select(if env.PR_NUMBER then $event == "pull_request" and .number == (env.PR_NUMBER | tonumber) and .action == "synchronize" and .after != null else $event == "push" and .ref == env.GITHUB_REF end)
    | .after | select(. != env.HEAD_SHA)] | .[]' < "$RUNNER_TEMP/sse.jsonl")
  if [ -n "$PR_NUMBER" ]; then
    # The PR may have closed during review even when the head is unchanged.
    if pr=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" --jq '.state + " " + .head.sha' </dev/null) &&
      read -r state current <<< "$pr" && [[ ( "$state" = open || "$state" = closed ) && -n "$current" ]]; then
      export PR_STATE=$state
    else
      echo "::warning::Could not refresh PR #$PR_NUMBER before publication."; current=
    fi
    [ -z "$current" ] || [ "$current" = "$HEAD_SHA" ] || PUSHED="$PUSHED $current"
  fi
  . "$GITHUB_ACTION_PATH/scripts/successor.sh"
  # Finish the commit checks before failing an inconclusive lookup. Never record it as a handoff.
  if [[ -n $PR_NUMBER && $PR_STATE = open && -n $HEAD_BRANCH && -n $PUSHED ]]; then
    # Both the stream and the PR API can still name a descendant the branch has already left.
    current=$(bash "$GITHUB_ACTION_PATH/scripts/branch-head.sh" "$HEAD_BRANCH") && NEWER=$(review_successor "$tree" "$current")
  else
    NEWER=$(review_successor "$tree" $PUSHED)
  fi || echo "SUCCESSOR_UNCERTAIN=true" >> "$GITHUB_ENV"
fi
if [ -n "$NEWER" ]; then
  bash "$GITHUB_ACTION_PATH/scripts/supersede.sh" "$NEWER"
  # An inline run keeps the verdict for the head it reviewed: every reviewed commit keeps its check, and only PR-level publication yields.
  # A hosted attempt hands the newer head to its scheduler, so its own check only closes.
  if [ "$REVIEW_HOSTED" = true ]; then
    # Neutral, not cancelled: GitHub counts a cancelled check as a failing one in the merge box, and this commit simply has a successor.
    # A dropped reply may follow a successful PATCH; failure cleanup must not replace it.
    : > "$RUNNER_TEMP/check-publication-attempted"
    jq -n --arg newer "$NEWER" '{status: "completed", conclusion: "neutral", output: {
      title: ("Superseded by " + $newer[0:7] + " — review continues there"),
      summary: "A newer commit was pushed during this review, so no verdict is posted for this commit."}}' \
      | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID -X PATCH --input -
    exit 0
  fi
fi
# Hosted verdict recovery only needs to close a superseded check. Its verdict may be missing or invalid.
[ "${1:-}" != --superseded-only ] || exit 0
if [ -n "$current" ] && ! jq -e -L "$GITHUB_ACTION_PATH/scripts" --arg sha "$current" 'include "summary"; reviewed($sha)' "$RUNNER_TEMP/review.json" > /dev/null; then
  echo "::warning::PR #$PR_NUMBER moved to $current after this review. A subsequent review run is needed for that head."
fi
payload=$(jq -n -L "$GITHUB_ACTION_PATH/scripts" --arg sha "$HEAD_SHA" --arg tree "$tree" --rawfile document "$RUNNER_TEMP/review.json" '
include "summary";
($document | fromjson) as $review | ($review.commits[] | select(.sha == $sha)) as $commit | ($tree == $sha) as $here | {
name: "code-review", head_sha: $sha, status: "completed",
conclusion: $commit.conclusion,
output: {
  title: commit_title($commit.conclusion),
  # Annotations and the PR summary describe the tree the review actually reached, which a CI autofix can move past this head.
  summary: (if $here and (env.PR_STATE != "closed" or ($review.summary | test("\\S"))) then ($review | summary_line($commit.conclusion)) else commit_summary($commit.conclusion) end),
  annotations: (if $here then [$review.annotations[:50][] | {path, start_line: .line, end_line: .line, annotation_level: .level, message}] else [] end)
}}')
bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh"
# Repeating a verdict PATCH appends any annotations it carries.
retry=(bash "$GITHUB_ACTION_PATH/scripts/retry.sh")
if jq -e '.output.annotations == []' <<< "$payload" > /dev/null; then retry+=(--idempotent); fi
: > "$RUNNER_TEMP/check-publication-attempted"
endpoint="repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID"
if printf '%s' "$payload" | "${retry[@]}" --report-rejection gh api "$endpoint" -X PATCH --input -; then
  exit 0
else
  patch_status=$?
  # A dropped reply can follow a successful write. A reused check may also hold an earlier verdict.
  check=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "$endpoint" </dev/null) || exit 1
  if [ "$patch_status" = 2 ] && jq -e --arg sha "$HEAD_SHA" '.head_sha == $sha and .status == "in_progress"' <<< "$check" >/dev/null; then
    rm -f -- "$RUNNER_TEMP/check-publication-attempted"
    exit 1
  fi
  printf '%s\n' "$payload" "$check" | jq -en '
    def verdict: [.head_sha, .status, .conclusion, .output.title, .output.summary];
    (input | verdict) == (input | verdict)' > /dev/null || exit 1
  if jq -e '.output.annotations == []' <<< "$payload" > /dev/null; then exit 0; fi
  # GitHub appends annotations across attempts. Read all pages on stdin so their size is independent of argv limits.
  {
    printf '%s\n' "$payload"
    bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "$endpoint/annotations?per_page=100" --paginate </dev/null
  } | jq -en '
    def identity: [.path, .start_line, .end_line, .annotation_level, .message];
    (input.output.annotations | map(identity)) as $want | [inputs[] | identity] as $have
    | all($want | group_by(.)[]; . as $group | ([$have[] | select(. == $group[0])] | length) >= ($group | length))' > /dev/null || exit 1
fi
