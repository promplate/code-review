#!/usr/bin/env bash
set -eo pipefail
# An agent run has no verdict to read, so its closing message is the summary.
if [ "$AGENT" = true ]; then
  summary=$(cat "$RUNNER_TEMP/last-message.md" 2>/dev/null) || summary=
  [ -n "${summary//[[:space:]]/}" ] || summary="This run finished without a closing message."
elif [ -f "$RUNNER_TEMP/pr-closed" ]; then
  summary="PR #$PR_NUMBER is closed. No review submitted."
else
  summary=$(jq -L "$GITHUB_ACTION_PATH/scripts" -r 'include "summary"; summary_line(.conclusion)' "$RUNNER_TEMP/review.json")
fi
printf '%s\n' "$summary" >> "$GITHUB_STEP_SUMMARY"
