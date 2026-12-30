#!/usr/bin/env bash
set -eo pipefail
# Persist consumption only after every required publication succeeds, so a retry can replay failed delivery.
head=$HEAD_SHA
if [ "$SUPERSEDED" = true ]; then
  # The successor still owes a review. Leave the last successful run's receipts intact.
  rm -f "$CODEX_HOME/sessions/.github-published-head"
  exit 0
elif [ -f "$RUNNER_TEMP/pr-closed" ]; then
  head=
elif [ -n "$PR_NUMBER" ] && [ "$AGENT" != true ]; then
  if ! head=$(cat "$RUNNER_TEMP/published-head") || [ -z "$head" ]; then
    echo "::error::Missing PR publication for #$PR_NUMBER."
    exit 1
  fi
fi
mkdir -p "$CODEX_HOME/sessions"
if [[ "$AGENT" = true && "$REVIEW_SEPARATE_DISCUSSIONS" = true ]]; then
  # Recovery can persist even a failed attempt. A receipt would suppress the retry that releases these drafts.
  bash "$GITHUB_ACTION_PATH/scripts/conversation-drafts.sh" checkpoint
fi
# Keep the trigger even after a long run, without moving it past later edits.
jq -Rsc 'split("\n") - [""] | reduce .[] as $id ([]; (. - [$id] + [$id])[-200:])
  | if (env.ACTIVITY_ID // "") == "" or index(env.ACTIVITY_ID) then . else [env.ACTIVITY_ID] + .[-199:] end' "$RUNNER_TEMP/injected-deliveries.log" > "$CODEX_HOME/sessions/.github-deliveries.json"
rm -f "$CODEX_HOME/sessions/.github-published-head"
[ -z "$head" ] || printf '%s\n' "$head" > "$CODEX_HOME/sessions/.github-published-head"
if [[ "$REVIEW_FIX_MODE" = once && "$head" = "$HEAD_SHA" ]]; then printf '%s\n' "$head" > "$CODEX_HOME/sessions/.github-fixable-head"; fi
