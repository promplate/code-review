#!/usr/bin/env bash
[ -z "${OVERRIDE_INSTRUCTIONS:-}" ] || exit 0
input=$(cat)
event=$(jq -r '.hook_event_name // ""' <<< "$input") || exit 0
case $event in
  PostToolUse | UserPromptSubmit)
    # A subagent's context never reaches the review, so only the root agent consumes shared activity.
    [ -z "$(jq -r '.agent_id // empty' <<< "$input")" ] || exit 0 ;;
  Stop) ;;
  *) exit 0 ;;
esac
[ -f "$RUNNER_TEMP/sse.jsonl" ] || exit 0
if [ "$event" = Stop ]; then
  rm -f -- "$RUNNER_TEMP/sse-replay.scanned"
  bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh" --stop >&2 || exit 0
fi
# An unchanged stream carries nothing new; Stop always scans so a skipped or failed delivery still reaches the review.
size=$(wc -c < "$RUNNER_TEMP/sse.jsonl")
[ "$event" = Stop ] || [ "$size" != "$(cat "$RUNNER_TEMP/injected.size" 2>/dev/null)" ] || exit 0
# The delivery process owns both the lock and all output/receipt writes.
exec "$GITHUB_ACTION_PATH/scripts/review-bun.sh" "$GITHUB_ACTION_PATH/scripts/review-hook.mjs" "$event" "$size"
