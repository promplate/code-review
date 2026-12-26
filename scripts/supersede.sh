#!/usr/bin/env bash
# A successor owns the newer head: this run must not post verdict reactions or checkpoint the old head as published.
set -eo pipefail
[ -z "${GITHUB_ENV:-}" ] || echo "SUPERSEDED=true" >> "$GITHUB_ENV"
printf '%s\n' "$1" > "$RUNNER_TEMP/superseded"
# Hosted reviews already clean up in their EXIT trap.
[ "${REVIEW_HOSTED:-}" = true ] || [ -z "$EYES_REACTION_PATH" ] || bash "$GITHUB_ACTION_PATH/scripts/unmark-review.sh" || true
