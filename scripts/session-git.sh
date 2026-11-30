#!/usr/bin/env bash
# Do not read a bunfig.toml from the checkout under review.
cd "$RUNNER_TEMP" || exit 1
exec bun "$GITHUB_ACTION_PATH/scripts/session-git.ts" "$@"
