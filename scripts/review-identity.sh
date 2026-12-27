#!/usr/bin/env bash
set -eo pipefail

# Finish the progress update before publication can replace it, including when the identity lookup fails.
if [ "$AGENT" != true ]; then
  bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/check-runs/$CHECK_ID" -X PATCH \
    -f "output[title]=Review in progress…" -f "output[summary]=Open the run log to follow the review." </dev/null > /dev/null &
  progress=$!
fi
status=0
bot_id=${EYES_BOT_ID:-}
if [ -z "$bot_id" ]; then bot_id=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "users/$BOT_LOGIN" --jq .id </dev/null) || status=$?; fi
if [ "$AGENT" != true ]; then wait "$progress"; fi
[ "$status" = 0 ] || exit "$status"
[[ "$bot_id" =~ ^[0-9]+$ ]] || { echo "::error::Invalid review bot ID" >&2; exit 1; }
printf '%s\n' "$bot_id"
