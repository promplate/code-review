#!/usr/bin/env bash
# A successor owns the newer head: this run must not post verdict reactions or checkpoint the old head as published.
set -eo pipefail
[ -z "${GITHUB_ENV:-}" ] || echo "SUPERSEDED=true" >> "$GITHUB_ENV"
printf '%s\n' "$1" > "$RUNNER_TEMP/superseded"
# Cleanup is best-effort: a rejected reaction must not keep a valid verdict from publishing.
[ -z "$EYES_REACTION_ID" ] || bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent-delete gh api "repos/$GITHUB_REPOSITORY/$EYES_REACTION_PATH" -X DELETE </dev/null || true
