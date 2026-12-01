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
rm -f "$RUNNER_TEMP/superseded" "$RUNNER_TEMP/review.json" "$RUNNER_TEMP/result.json" "$RUNNER_TEMP/deferred-publication"
SSE_PID= review_started=false published=false check_published=false check_started=false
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
      retry gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=completed -f conclusion=neutral \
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
    if [ "$check_started" = true ] && [ "$check_published" != true ]; then
      retry gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=completed -f conclusion=neutral \
        -f 'output[title]=Review failed' -f 'output[summary]=The hosted review failed before completing publication. See the hosted run for details.' </dev/null >/dev/null || true
    fi
  fi
  [ -z "${EYES_REACTION_PATH:-}" ] || retry gh api "repos/$GITHUB_REPOSITORY/$EYES_REACTION_PATH" -X DELETE </dev/null >/dev/null || true
  rm -rf "$CODEX_HOME/.tmp"
  exit "$code"
}
trap cleanup EXIT
step resolve
pr=$(retry gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" </dev/null)
current=$(jq -r .head.sha <<< "$pr")
if ! jq -e --arg repo "$GITHUB_REPOSITORY" '.head.repo.full_name == $repo' <<< "$pr" >/dev/null; then finish_without_review skipped; exit 0; fi
if [ "$current" != "$HEAD_SHA" ]; then finish_without_review superseded "$current"; exit 0; fi
export HEAD_BRANCH="$(jq -r .head.ref <<< "$pr")" BASE="$(jq -r .base.ref <<< "$pr")" PR_AUTHOR="$(jq -r .user.login <<< "$pr")"
if [ "$PR_AUTHOR" = "$BOT_LOGIN" ] && [ "$(jq -r .draft <<< "$pr")" = true ]; then finish_without_review skipped; exit 0; fi
if [ -z "${DEFAULT_BRANCH:-}" ]; then DEFAULT_BRANCH=$(retry gh api "repos/$GITHUB_REPOSITORY" --jq .default_branch </dev/null); fi
export DEFAULT_BRANCH
export TRIGGER_SENDER="$(jq -r '.sender.login // "unknown"' "$GITHUB_EVENT_PATH")" TRIGGER_TYPE="$(jq -r '.sender.type // "unknown"' "$GITHUB_EVENT_PATH")"
# The checkout must be exactly the authorized head; a cached worktree cannot silently review another revision.
[ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] || { echo 'Checkout does not match the scheduled head' >&2; exit 1; }
# A new synchronize invocation can return to an old SHA. Use the stable scheduler run
# identity, not a historical publication or the old after-only activity identity.
receipt=$ACTIVITY_ID
export SYNC_RECEIPT=
if [ "$GITHUB_EVENT_NAME" = pull_request ] && [ "$(jq -r '.action // empty' "$GITHUB_EVENT_PATH")" = synchronize ]; then
  receipt=
  if [ -n "${REVIEW_RUN_ID:-}" ]; then receipt="sync:$REVIEW_RUN_ID"; export SYNC_RECEIPT=$receipt; fi
fi
receipts="$CODEX_HOME/sessions/.github-deliveries.json"
# Older snapshot checkpoints are still accepted for actual consumed activity.
if [ -n "$receipt" ] && [ "$(cat "$CODEX_HOME/sessions/.github-published-head" 2>/dev/null || true)" = "$HEAD_SHA" ] && \
  [ -f "$receipts" ] && jq -e --arg id "$receipt" 'index($id) != null' "$receipts" >/dev/null; then
  finish_without_review skipped; exit 0
fi
# New discussion and new head transitions still get a fresh pass.
publication="$RUNNER_TEMP/pr-publication.json"
rm -f "$publication"
if ! bash "$GITHUB_ACTION_PATH/scripts/publication-state.sh" read > "$publication"; then rm -f "$publication"; fi
if [ -n "$receipt" ] && [ -s "$publication" ] && jq -e '.published' "$publication" >/dev/null; then
  if [ -n "$SYNC_RECEIPT" ]; then
    if jq -e --arg id "$receipt" '(.head_deliveries // .deliveries) | index($id) != null' "$publication" >/dev/null; then finish_without_review skipped; exit 0; fi
  elif jq -e --arg id "$receipt" '.deliveries | index($id) != null' "$publication" >/dev/null || { [ -f "$receipts" ] && jq -e --arg id "$receipt" 'index($id) != null' "$receipts" >/dev/null; }; then
    finish_without_review skipped; exit 0
  fi
fi
step open-check
if [ -z "${CHECK_ID:-}" ]; then
  CHECK_ID=$(retry gh api "repos/$GITHUB_REPOSITORY/check-runs" -f name=code-review -f head_sha="$HEAD_SHA" -f status=in_progress \
    -f details_url="$DETAILS_URL" -f "external_id=$SESSION_KEY" -f 'output[title]=Restoring the Codex session…' -f 'output[summary]=Preparing the hosted review.' --jq .id </dev/null)
else
  retry gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH -f status=in_progress -f details_url="$DETAILS_URL" </dev/null >/dev/null
fi
check_started=true
export CHECK_ID
. "$GITHUB_ACTION_PATH/scripts/mark-review.sh"
jq -nr --arg event "$GITHUB_EVENT_NAME" --arg delivery "$ACTIVITY_ID" --argjson writer "${ACTIVITY_WRITER:-false}" --rawfile body "$GITHUB_EVENT_PATH" \
  '"id: \($delivery)\nevent: \($event)\ndata: \(({receivedAt: (now * 1000 | floor), event: $event, delivery: $delivery, body: $body, writer: $writer} | tojson))\n"' > "$RUNNER_TEMP/sse.jsonl"
if [ -n "${EVENTS_URL:-}" ]; then
  bash "$GITHUB_ACTION_PATH/scripts/subscribe.sh" > "$RUNNER_TEMP/sse.err" 2>&1 & SSE_PID=$!
else
  # The shared CI waiter falls back to polling after a terminal subscription failure.
  jq -nr --arg delivery "subscription:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT:unavailable" \
    '"event: subscription_recovery\ndata: \(({event: "subscription_recovery", delivery: $delivery, writer: false, body: ({reason: "subscription_failed", status: "not_configured"} | tojson)} | tojson))\n"' >> "$RUNNER_TEMP/sse.jsonl"
fi
step configure
. "$GITHUB_ACTION_PATH/scripts/configure-review.sh"
export MODEL_NAME="$("$GITHUB_ACTION_PATH/scripts/review-bun.sh" -e 'const c=Bun.TOML.parse(await Bun.file(process.argv[1]).text()); console.log(c.model || "default")' "$CODEX_HOME/config.toml")"
step review
review_started=true
bash "$GITHUB_ACTION_PATH/scripts/run-review.sh"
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
# A merge depends on the coordinator's durable session save and finalizer.
# Do not consume its trigger while those steps can still be lost with the sandbox.
if jq -e '.conclusion == "success" and .merge != null' "$RUNNER_TEMP/review.json" >/dev/null && [ "$PR_AUTHOR" != "$BOT_LOGIN" ]; then
  rm -f "$CODEX_HOME/sessions/.github-published-head"
  printf '%s\n' "$SYNC_RECEIPT" > "$RUNNER_TEMP/deferred-publication"
else
  bash "$GITHUB_ACTION_PATH/scripts/checkpoint-review.sh"
fi
published=true
result completed
