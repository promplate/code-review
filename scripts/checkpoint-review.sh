#!/usr/bin/env bash
set -eo pipefail
# Persist consumption only after every required publication succeeds, so a retry can replay failed delivery.
head=$HEAD_SHA
if [ -n "$PR_NUMBER" ] && [ "$SUPERSEDED" != true ]; then
  if ! head=$(cat "$RUNNER_TEMP/published-head") || [ -z "$head" ]; then
    echo "::error::Missing PR publication for #$PR_NUMBER."
    exit 1
  fi
fi
mkdir -p "$CODEX_HOME/sessions"
jq -Rsc 'split("\n") - [""] | reduce .[] as $id ([]; if index($id) then . else . + [$id] end) | .[-200:]' "$RUNNER_TEMP/injected-deliveries.log" > "$CODEX_HOME/sessions/.github-deliveries.json"
# A successor still needs its own annotated review even if this run published an intermediate commit verdict.
rm -f "$CODEX_HOME/sessions/.github-published-head"
[ "$SUPERSEDED" = true ] || printf '%s\n' "$head" > "$CODEX_HOME/sessions/.github-published-head"
