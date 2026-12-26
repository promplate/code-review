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
elif [ -n "$PR_NUMBER" ]; then
  if ! head=$(cat "$RUNNER_TEMP/published-head") || [ -z "$head" ]; then
    echo "::error::Missing PR publication for #$PR_NUMBER."
    exit 1
  fi
fi
mkdir -p "$CODEX_HOME/sessions"
# The trigger was delivered in the initial prompt. Only a successful run can acknowledge it alongside live hook output.
jq -Rsc 'split("\n") + [env.ACTIVITY_ID // ""] - [""] | reduce .[] as $id ([]; (. - [$id] + [$id])[-200:])' "$RUNNER_TEMP/injected-deliveries.log" > "$CODEX_HOME/sessions/.github-deliveries.json"
rm -f "$CODEX_HOME/sessions/.github-published-head"
[ -z "$head" ] || printf '%s\n' "$head" > "$CODEX_HOME/sessions/.github-published-head"
