#!/usr/bin/env bash
# Source to retain only this attempt's reaction identifiers for cleanup.
export EYES_BOT_ID='' EYES_REACTION_PATH='' EYES_REACTION_ID=''
IFS='|' read -r EYES_BOT_ID EYES_REACTION_PATH EYES_REACTION_ID <<< "$("$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file "$GITHUB_ACTION_PATH/scripts/trigger-reaction.mjs")"
