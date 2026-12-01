#!/usr/bin/env bash
set -eo pipefail
# Persist consumption only after every required publication succeeds, so a retry can replay failed delivery.
mkdir -p "$CODEX_HOME/sessions"
head=$(cat "$RUNNER_TEMP/published-head" 2>/dev/null || printf '%s' "$HEAD_SHA")
[ -z "${SYNC_RECEIPT:-}" ] || printf '%s\n' "$SYNC_RECEIPT" >> "$RUNNER_TEMP/injected-deliveries.log"
# Keep a bounded receipt cache for head changes first observed via discussion or a missed push.
# Only GitHub (or a matching legacy publication checkpoint) authorizes skipping a PR review.
jq -Rsc 'split("\n") - [""] | reduce .[] as $id ([]; map(select(. != $id)) + [$id]) | .[-200:]' "$RUNNER_TEMP/injected-deliveries.log" > "$CODEX_HOME/sessions/.github-deliveries.json"
# An actual PR publication leaves a head marker. Superseded checks and
# commit-only verdicts cannot vouch for the PR review.
if [ -n "$PR_NUMBER" ] && [ "$SUPERSEDED" != true ] && [ -s "$RUNNER_TEMP/published-head" ]; then
  if bash "$GITHUB_ACTION_PATH/scripts/publication-state.sh" write "$head"; then
    rm -f "$CODEX_HOME/sessions/.github-published-head"
    exit 0
  fi
  echo "::warning::Could not record the PR publication on GitHub; keeping a legacy session checkpoint."
fi
# Older snapshots, branch/issue sessions and interrupted marker writes remain
# readable. A missing marker never implies that a commit or event was handled.
rm -f "$CODEX_HOME/sessions/.github-published-head"
[ "$SUPERSEDED" = true ] || printf '%s\n' "$head" > "$CODEX_HOME/sessions/.github-published-head"
