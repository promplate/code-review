#!/usr/bin/env bash
# The caller owns VM lifetime, repository authorization, credentials, and durable session storage.
set -eo pipefail
: "${GITHUB_ACTION_PATH:?Path to the pinned code-review source}"
: "${GITHUB_REPOSITORY:?Repository full name}"
: "${HEAD_SHA:?Commit selected by the coordinator}"
: "${CODEX_HOME:?Persistent Codex session directory}"
: "${RUNNER_TEMP:?Private directory for this attempt}"
: "${GH_CONFIG_DIR:?Directory containing the repository-scoped gh credential}"
: "${BOT_LOGIN:?GitHub App login}"
: "${GITHUB_EVENT_PATH:?Verified event payload}"
: "${ACTIVITY_ID:?Stable event identity}"
: "${DETAILS_URL:?Authenticated hosted run page}"
export REVIEW_HOSTED=true GITHUB_SERVER_URL=https://github.com AGENT=false EYES_REACTION_PATH= EYES_REACTION_ID=
invalid_target() { echo '::error::The hosted target does not match its authorized activity.' >&2; exit 1; }
if [ -n "${ISSUE_NUMBER:-}" ] || [[ "$SESSION_KEY" == discussion-* ]]; then
  # The scheduler verifies write access. Bind it to the right conversation and never inherit a verdict session.
  [[ -z "$CHECK_ID$FORK_KEY$OVERRIDE_INSTRUCTIONS" && "$ACTIVITY_WRITER" = true ]] || invalid_target
  if [ -n "$ISSUE_NUMBER" ]; then
    [[ "$ISSUE_NUMBER" =~ ^[1-9][0-9]*$ && -z "$PR_NUMBER" && "$SESSION_KEY" = "issue-$ISSUE_NUMBER" ]] || invalid_target
  else
    [[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ && "$SESSION_KEY" = "discussion-$PR_NUMBER" ]] || invalid_target
  fi
  jq -se '
    def matches($n): type == "number" and tostring == $n;
    def authored($entry): ($entry.user.login | type == "string") and ($entry.user.login | ascii_downcase) == (.sender.login | ascii_downcase);
    length == 1 and (.[0] | .sender.type == "User" and .sender.login != env.BOT_LOGIN and (.sender.login | type == "string" and length > 0) and
      if (env.ISSUE_NUMBER // "") != "" then
        (.issue.number | matches(env.ISSUE_NUMBER)) and (.issue | has("pull_request") | not) and (has("pull_request") | not) and
        (if env.EVENT_NAME == "issues" then (.action | IN("opened","labeled")) and (has("comment") | not)
         else env.EVENT_NAME == "issue_comment" and (.action | IN("created","edited")) and authored(.comment) end)
      elif env.EVENT_NAME == "issue_comment" then
        (.issue.number | matches(env.PR_NUMBER)) and .issue.pull_request != null and (.action | IN("created","edited")) and authored(.comment)
      else
        (.pull_request.number | matches(env.PR_NUMBER)) and
        (if env.EVENT_NAME == "pull_request_review" then (.action | IN("submitted","edited")) and authored(.review)
         else env.EVENT_NAME == "pull_request_review_comment" and (.action | IN("created","edited")) and authored(.comment) end)
      end)' "$GITHUB_EVENT_PATH" >/dev/null 2>&1 || invalid_target
  export AGENT=true REVIEW_SEPARATE_DISCUSSIONS=true
  # Keep the caller's delivery ID for manual retries before activity.mjs derives the receipt.
  # Legacy hashes can repeat across requests, so leave those to the receipt fallback.
  [[ "$ACTIVITY_ID" =~ ^[0-9a-f]{40}$ ]] || export REVIEW_REQUEST_ID="${REVIEW_REQUEST_ID:-$ACTIVITY_ID}"
  unset EXTRA_INSTRUCTIONS EVENTS_URL ACTIVITY_BATCH_PATH
else
  [[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ && "$EVENT_NAME" != issues ]] || invalid_target
  if [[ "$REVIEW_SEPARATE_DISCUSSIONS" = true && "$EVENT_NAME" =~ ^(issue_comment|pull_request_review|pull_request_review_comment)$ ]]; then invalid_target; fi
  if [ "$EVENT_NAME" = issue_comment ]; then
    jq -e 'if .issue then .issue.pull_request != null and (.issue.number | tostring) == env.PR_NUMBER else (.pull_request.number | tostring) == env.PR_NUMBER end' "$GITHUB_EVENT_PATH" >/dev/null 2>&1 || invalid_target
  fi
fi
export GITHUB_EVENT_NAME="${EVENT_NAME:-pull_request}" SESSION_KEY="${SESSION_KEY:-pr-$PR_NUMBER}"
export GITHUB_RUN_ID="${REVIEW_RUN_ID:-$ACTIVITY_ID}" GITHUB_RUN_ATTEMPT="${REVIEW_RUN_ATTEMPT:-1}"
export GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary.md"
export UV_CACHE_DIR="$RUNNER_TEMP/uv/cache" UV_TOOL_DIR="$RUNNER_TEMP/uv/tools" UV_PYTHON_INSTALL_DIR="$RUNNER_TEMP/uv/python"
mkdir -p "$CODEX_HOME/sessions" "$RUNNER_TEMP"
umask 077
rm -f "$RUNNER_TEMP/superseded" "$RUNNER_TEMP/review.json" "$RUNNER_TEMP/result.json" "$RUNNER_TEMP/check-publication-attempted" "$RUNNER_TEMP"/sse-replay.{cursor,ready,gap,scanned}
SSE_PID= configure_error= review_started=false published=false check_published=false check_started=false covered='[]'
# Optional progress index for callers that redirect stdout and stderr to a file. The
# newline makes each boundary safe for line-oriented readers and credential masking.
# Keep the timestamp with the boundary so hosts do not infer transitions from polling.
step() {
  local offset at
  if [ -n "${REVIEW_STEP_INDEX:-}" ] && [ -n "${REVIEW_OUTPUT_LOG:-}" ]; then
    { printf '\n' && offset=$(wc -c < "$REVIEW_OUTPUT_LOG") && at=$(jq -n 'now * 1000 | floor') && printf '%s %s %s\n' "$1" "$((offset))" "$at" >> "$REVIEW_STEP_INDEX"; } || true
  fi
}
retry() { bash "$GITHUB_ACTION_PATH/scripts/retry.sh" "$@"; }
result() {
  jq -n --arg status "$1" --arg sha "$HEAD_SHA" --arg current "${2:-}" --arg check "${CHECK_ID:-}" --argjson published "$published" \
    --argjson covered "$covered" '{status: $status, headSha: $sha, currentHead: (if $current == "" then null else $current end), checkId: $check, published: $published}
    + (if $status == "completed" and ($covered | length) > 0 then {coveredDeliveries: $covered} else {} end)' > "$RUNNER_TEMP/result.json"
}
finish_without_review() {
  if [ -n "${CHECK_ID:-}" ]; then
    # A caller may queue a check before scheduling us; preserve completed verdicts while closing unused pending checks.
    status=$(retry gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" --jq .status </dev/null)
    if [ "$status" != completed ]; then
      retry --idempotent gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=completed -f conclusion=neutral \
        -f 'output[title]=Hosted review skipped' -f 'output[summary]=The scheduled review is no longer needed for this pull request.' </dev/null >/dev/null
    fi
  fi
  result "$@"
}
cleanup() {
  code=$?
  trap - EXIT
  # A throttled DELETE must not delay recording failure or closing the check.
  local unmark_pid=
  if [ -n "$EYES_REACTION_PATH" ]; then
    bash "$GITHUB_ACTION_PATH/scripts/unmark-review.sh" &
    unmark_pid=$!
  fi
  # Stop hooks run before the terminal rollout record. Read it after Codex exits,
  # and give sanitized pending metadata a bounded final delivery opportunity.
  if [ "$review_started" = true ] && [ -n "${REVIEW_TRACE_RELAY_URL:-}" ]; then
    "$GITHUB_ACTION_PATH/scripts/review-bun.sh" "$GITHUB_ACTION_PATH/scripts/review-trace.mjs" --flush || true
  fi
  [ -z "$SSE_PID" ] || { kill "$SSE_PID" 2>/dev/null || true; wait "$SSE_PID" 2>/dev/null || true; }
  if [ "$code" != 0 ]; then
    result failed
    # A supplied check may hold an earlier verdict until this attempt successfully starts it.
    if [ "$check_started" = true ] && [ "$check_published" != true ] && [ ! -e "$RUNNER_TEMP/check-publication-attempted" ]; then
      retry --idempotent gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=completed -f conclusion=neutral \
        -f 'output[title]=Review failed' -f "output[summary]=${configure_error:-The hosted review failed before completing publication. See the hosted run for details.}" </dev/null >/dev/null || true
    fi
  fi
  [ -z "$unmark_pid" ] || wait "$unmark_pid" || true
  rm -rf "$CODEX_HOME/.tmp"
  exit "$code"
}
trap cleanup EXIT
step resolve
if [ "$AGENT" != true ]; then bash "$GITHUB_ACTION_PATH/scripts/subscribe.sh" --prepare; fi
if [ -n "$PR_NUMBER" ]; then
  pr=$(bash "$GITHUB_ACTION_PATH/scripts/resolve-pr.sh" "$PR_NUMBER")
  current=$(jq -r .head.sha <<< "$pr")
  if ! jq -e --arg repo "$GITHUB_REPOSITORY" '.head.repo.full_name == $repo' <<< "$pr" >/dev/null; then finish_without_review skipped; exit 0; fi
  if [ "$current" != "$HEAD_SHA" ]; then finish_without_review superseded "$current"; exit 0; fi
  case "$REVIEW_FIX_MODE" in
    once) echo "One automatic fix is available for this head. Platform publishes the commit." ;;
    verify) echo "Read-only verification. This review can publish findings and checks but cannot push or merge." ;;
    report) echo "Automatic fixes are disabled for this event." ;;
  esac
  export HEAD_BRANCH="$(jq -r .head.ref <<< "$pr")" BASE="$(jq -r .base.ref <<< "$pr")" PR_AUTHOR="$(jq -r .user.login <<< "$pr")" PR_STATE="$(jq -r .state <<< "$pr")"
  if [ "$AGENT" != true ] && [ "$PR_AUTHOR" = "$BOT_LOGIN" ] && [ "$(jq -r .draft <<< "$pr")" = true ]; then finish_without_review skipped; exit 0; fi
fi
if [ -z "${DEFAULT_BRANCH:-}" ]; then DEFAULT_BRANCH=$(retry gh api "repos/$GITHUB_REPOSITORY" --jq .default_branch </dev/null); fi
export DEFAULT_BRANCH
if [ -n "$ISSUE_NUMBER" ]; then export HEAD_BRANCH="${DEFAULT_BRANCH:?Default branch}" BASE="$DEFAULT_BRANCH"; fi
export TRIGGER_SENDER="$(jq -r '.sender.login // "unknown"' "$GITHUB_EVENT_PATH")" TRIGGER_TYPE="$(jq -r '.sender.type // "unknown"' "$GITHUB_EVENT_PATH")"
# The checkout must be exactly the authorized head; a cached worktree cannot silently review another revision.
[ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] || { echo 'Checkout does not match the scheduled head' >&2; exit 1; }
activity=$("$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file "$GITHUB_ACTION_PATH/scripts/activity.mjs")
read -r GITHUB_EVENT_NAME ACTIVITY_ID handled <<< "$activity"
if [ "$handled" = true ]; then finish_without_review skipped; exit 0; fi
if [ "$AGENT" != true ]; then
  step open-check
  if [ -z "${CHECK_ID:-}" ]; then
    CHECK_ID=$(retry gh api "repos/$GITHUB_REPOSITORY/check-runs" -f name=code-review -f head_sha="$HEAD_SHA" -f status=in_progress \
      -f details_url="$DETAILS_URL" -f "external_id=$SESSION_KEY" -f 'output[title]=Restoring the Codex session…' -f 'output[summary]=Preparing the hosted review.' --jq .id </dev/null)
  else
    retry --idempotent gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=in_progress -f details_url="$DETAILS_URL" </dev/null >/dev/null
  fi
  check_started=true
  export CHECK_ID
fi
. "$GITHUB_ACTION_PATH/scripts/mark-review.sh"
# Only frame zero is in the prompt. Give the hook the backlog before the subscriber can append live activity.
jq -nr -f "$GITHUB_ACTION_PATH/scripts/sse-frame.jq" --arg event "$GITHUB_EVENT_NAME" --arg delivery "$ACTIVITY_ID" --arg id "$ACTIVITY_ID" \
  --argjson writer "${ACTIVITY_WRITER:-false}" --rawfile body "$GITHUB_EVENT_PATH" --slurpfile batch "${ACTIVITY_BATCH_PATH:-/dev/null}" > "$RUNNER_TEMP/sse.jsonl"
# Only the frames written here can cover queued jobs, regardless of fields on live envelopes.
if [ -n "${ACTIVITY_BATCH_PATH:-}" ]; then
  REVIEW_SEEDED_FRAMES=$(grep -c '^data: ' "$RUNNER_TEMP/sse.jsonl")
  export REVIEW_SEEDED_FRAMES
fi
rm -f -- "$RUNNER_TEMP/sse-response"
if [ -n "${EVENTS_URL:-}" ]; then
  bash "$GITHUB_ACTION_PATH/scripts/subscribe.sh" > "$RUNNER_TEMP/sse.err" 2>&1 & SSE_PID=$!
elif [ "$AGENT" != true ]; then
  # The shared CI waiter falls back to polling after a terminal subscription failure.
  jq -nr -f "$GITHUB_ACTION_PATH/scripts/sse-frame.jq" --arg event subscription_recovery --argjson writer false --arg id "" \
    --arg delivery "subscription:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT:unavailable" \
    --arg body '{"reason":"subscription_failed","status":"not_configured"}' >> "$RUNNER_TEMP/sse.jsonl"
fi
step configure
. "$GITHUB_ACTION_PATH/scripts/configure-review.sh"
export MODEL_NAME="$("$GITHUB_ACTION_PATH/scripts/review-bun.sh" -e 'const c=Bun.TOML.parse(await Bun.file(process.argv[1]).text()); console.log(c.model || "default")' "$CODEX_HOME/config.toml")"
step review
review_started=true
bash "$GITHUB_ACTION_PATH/scripts/run-review.sh" || {
  code=$?
  if [ -f "$RUNNER_TEMP/codex-reauth" ]; then configure_error="Codex could not refresh the access token because the refresh token was already used. Sign in again and update the review credentials."; fi
  exit "$code"
}
if [ "$AGENT" != true ]; then
  if [ ! -s "$RUNNER_TEMP/superseded" ]; then
    step publish-check
    bash "$GITHUB_ACTION_PATH/scripts/publish-check.sh"
  fi
  check_published=true
  if [ -f "$RUNNER_TEMP/superseded" ]; then result superseded "$(cat "$RUNNER_TEMP/superseded")"; exit 0; fi
  step publish-commits
  bash "$GITHUB_ACTION_PATH/scripts/publish-commits.sh"
  step publish-pr
  bash "$GITHUB_ACTION_PATH/scripts/publish-pr.sh"
  if [ -f "$RUNNER_TEMP/superseded" ]; then result superseded "$(cat "$RUNNER_TEMP/superseded")"; exit 0; fi
fi
step checkpoint
if [ "$AGENT" = true ]; then
  bash "$GITHUB_ACTION_PATH/scripts/write-summary.sh"
else
  # Clear the EXIT trap's marker before posting the verdict reactions, which can still fail.
  . "$GITHUB_ACTION_PATH/scripts/finish-reactions.sh"
fi
bash "$GITHUB_ACTION_PATH/scripts/checkpoint-review.sh"
if [ -n "${ACTIVITY_BATCH_PATH:-}" ] && [ -s "$RUNNER_TEMP/queued-receipts.json" ] && [ "$(cat "$CODEX_HOME/sessions/.github-published-head" 2>/dev/null)" = "$HEAD_SHA" ]; then
  # The bounded checkpoint can evict receipts during a long review.
  covered=$(jq -c --slurpfile saved "$CODEX_HOME/sessions/.github-deliveries.json" '[.[] | select(.id as $id | $saved[0] | index($id)) | .delivery]' "$RUNNER_TEMP/queued-receipts.json")
fi
published=true
result completed
