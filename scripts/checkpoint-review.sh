#!/usr/bin/env bash
set -eo pipefail
# Persist consumption only after every required publication succeeds, so a retry can replay failed delivery.
mkdir -p "$CODEX_HOME/sessions"
jq -Rsc 'split("\n") - [""] | reduce .[] as $id ([]; if index($id) then . else . + [$id] end) | .[-200:]' "$RUNNER_TEMP/injected-deliveries.log" > "$CODEX_HOME/sessions/.github-deliveries.json"
# A successor still needs its own annotated review even if this run published an intermediate commit verdict.
rm -f "$CODEX_HOME/sessions/.github-published-head"
head=$(cat "$RUNNER_TEMP/published-head" 2>/dev/null || printf '%s' "$HEAD_SHA")
[ "$SUPERSEDED" = true ] || printf '%s\n' "$head" > "$CODEX_HOME/sessions/.github-published-head"
if [ -z "$PR_NUMBER" ] && [ "$AGENT" != true ]; then
  # The next push starts its diff at this entry, so advance it only after publication.
  jq -n --arg sha "$HEAD_SHA" --arg id "$CHECK_ID" '{sha: $sha, id: $id}' >> "$CODEX_HOME/check-runs.jsonl"
fi
