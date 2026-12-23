#!/usr/bin/env bash
# The caller owns VM lifetime, repository authorization, credentials, and durable session storage.
set -eo pipefail
: "${GITHUB_ACTION_PATH:?Path to the pinned code-review source}"
: "${GITHUB_REPOSITORY:?Repository full name}"
: "${PR_NUMBER:?Pull request number}"
: "${HEAD_SHA:?Commit selected by the coordinator}"
: "${CODEX_HOME:?Persistent Codex session directory}"
: "${RUNNER_TEMP:?Private directory for this attempt}"
: "${GH_CONFIG_DIR:?Directory containing the repository-scoped gh credential}"
: "${BOT_LOGIN:?GitHub App login}"
: "${GITHUB_EVENT_PATH:?Verified event payload}"
: "${ACTIVITY_ID:?Stable event identity}"
: "${DETAILS_URL:?Authenticated hosted run page}"
export REVIEW_HOSTED=true GITHUB_SERVER_URL=https://github.com AGENT=false
export GITHUB_EVENT_NAME="${EVENT_NAME:-pull_request}" SESSION_KEY="${SESSION_KEY:-pr-$PR_NUMBER}"
export GITHUB_RUN_ID="${REVIEW_RUN_ID:-$ACTIVITY_ID}" GITHUB_RUN_ATTEMPT="${REVIEW_RUN_ATTEMPT:-1}"
export GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary.md"
export UV_CACHE_DIR="$RUNNER_TEMP/uv/cache" UV_TOOL_DIR="$RUNNER_TEMP/uv/tools" UV_PYTHON_INSTALL_DIR="$RUNNER_TEMP/uv/python"
mkdir -p "$CODEX_HOME/sessions" "$RUNNER_TEMP"
umask 077
rm -f "$RUNNER_TEMP/superseded" "$RUNNER_TEMP/review.json" "$RUNNER_TEMP/result.json" "$RUNNER_TEMP/check-publication-attempted" "$RUNNER_TEMP"/sse-replay.{cursor,ready,gap,scanned}
SSE_PID= configure_error= review_started=false published=false check_published=false check_started=false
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
    '{status: $status, headSha: $sha, currentHead: (if $current == "" then null else $current end), checkId: $check, published: $published}' > "$RUNNER_TEMP/result.json"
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
  [ -z "${EYES_REACTION_PATH:-}" ] || retry --idempotent gh api "repos/$GITHUB_REPOSITORY/$EYES_REACTION_PATH" -X DELETE </dev/null >/dev/null || true
  rm -rf "$CODEX_HOME/.tmp"
  exit "$code"
}
trap cleanup EXIT
step resolve
bash "$GITHUB_ACTION_PATH/scripts/subscribe.sh" --prepare
pr=$(retry gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" </dev/null)
current=$(jq -r .head.sha <<< "$pr")
if ! jq -e --arg repo "$GITHUB_REPOSITORY" '.head.repo.full_name == $repo' <<< "$pr" >/dev/null; then finish_without_review skipped; exit 0; fi
# The PR API can briefly report the previous head after a push; the live branch ref decides what was scheduled.
if [ "$(jq -r .state <<< "$pr")" = open ]; then
  current=$(bash "$GITHUB_ACTION_PATH/scripts/branch-head.sh" "$(jq -r .head.ref <<< "$pr")") || { echo "Could not read the live head of PR #$PR_NUMBER" >&2; exit 1; }
fi
if [ "$current" != "$HEAD_SHA" ]; then finish_without_review superseded "$current"; exit 0; fi
export HEAD_BRANCH="$(jq -r .head.ref <<< "$pr")" BASE="$(jq -r .base.ref <<< "$pr")" PR_AUTHOR="$(jq -r .user.login <<< "$pr")" PR_STATE="$(jq -r .state <<< "$pr")"
if [ "$PR_AUTHOR" = "$BOT_LOGIN" ] && [ "$(jq -r .draft <<< "$pr")" = true ]; then finish_without_review skipped; exit 0; fi
if [ -z "${DEFAULT_BRANCH:-}" ]; then DEFAULT_BRANCH=$(retry gh api "repos/$GITHUB_REPOSITORY" --jq .default_branch </dev/null); fi
export DEFAULT_BRANCH
export TRIGGER_SENDER="$(jq -r '.sender.login // "unknown"' "$GITHUB_EVENT_PATH")" TRIGGER_TYPE="$(jq -r '.sender.type // "unknown"' "$GITHUB_EVENT_PATH")"
# The checkout must be exactly the authorized head; a cached worktree cannot silently review another revision.
[ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] || { echo 'Checkout does not match the scheduled head' >&2; exit 1; }
# A synchronize for a head that already has a publication checkpoint is a replay, even when the
# broker assigns a new activity identity. Comments and edits on the same head remain new activity.
publishedHead=$(cat "$CODEX_HOME/sessions/.github-published-head" 2>/dev/null || true)
if [ "$GITHUB_EVENT_NAME" = pull_request ] && [ -n "$publishedHead" ] && [ "$publishedHead" = "$HEAD_SHA" ] && [ "$(jq -r '.action // empty' "$GITHUB_EVENT_PATH")" = synchronize ]; then
  finish_without_review skipped; exit 0
fi
# Closed PRs have delivery receipts but no new PR verdict. Reopening still needs an actual review.
if { [ "$publishedHead" = "$HEAD_SHA" ] || [ "$PR_STATE" = closed ]; } && \
  [ -f "$CODEX_HOME/sessions/.github-deliveries.json" ] && jq -e --arg id "$ACTIVITY_ID" 'index($id)' "$CODEX_HOME/sessions/.github-deliveries.json" >/dev/null; then
  finish_without_review skipped; exit 0
fi
step open-check
if [ -z "${CHECK_ID:-}" ]; then
  CHECK_ID=$(retry gh api "repos/$GITHUB_REPOSITORY/check-runs" -f name=code-review -f head_sha="$HEAD_SHA" -f status=in_progress \
    -f details_url="$DETAILS_URL" -f "external_id=$SESSION_KEY" -f 'output[title]=Restoring the Codex session…' -f 'output[summary]=Preparing the hosted review.' --jq .id </dev/null)
else
  retry --idempotent gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=in_progress -f details_url="$DETAILS_URL" </dev/null >/dev/null
fi
check_started=true
export CHECK_ID
. "$GITHUB_ACTION_PATH/scripts/mark-review.sh"
jq -nr -f "$GITHUB_ACTION_PATH/scripts/sse-frame.jq" --arg event "$GITHUB_EVENT_NAME" --arg delivery "$ACTIVITY_ID" --arg id "$ACTIVITY_ID" --argjson writer "${ACTIVITY_WRITER:-false}" --rawfile body "$GITHUB_EVENT_PATH" > "$RUNNER_TEMP/sse.jsonl"
rm -f -- "$RUNNER_TEMP/sse-response"
if [ -n "${EVENTS_URL:-}" ]; then
  bash "$GITHUB_ACTION_PATH/scripts/subscribe.sh" > "$RUNNER_TEMP/sse.err" 2>&1 & SSE_PID=$!
else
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
step checkpoint
bash "$GITHUB_ACTION_PATH/scripts/finish-reactions.sh"
EYES_REACTION_ID= EYES_REACTION_PATH=
# Opened/reopened events are already in the initial prompt and are filtered by live hooks.
printf '%s\n' "$ACTIVITY_ID" >> "$RUNNER_TEMP/injected-deliveries.log"
bash "$GITHUB_ACTION_PATH/scripts/checkpoint-review.sh"
published=true
result completed
