#!/usr/bin/env bash
set -e
case "$EYES_REACTION_PATH" in
  '') ;;
  graphql:*)
    "$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file "$GITHUB_ACTION_PATH/scripts/trigger-reaction.mjs" --remove-review ;;
  *) bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/$EYES_REACTION_PATH" -X DELETE </dev/null >/dev/null ||
      echo "Could not remove the temporary eyes from the triggering activity." >&2 ;;
esac
# A later Actions step may fail even after supersession.
if [ "${REVIEW_HOSTED:-}" != true ] && [ -n "${GITHUB_ENV:-}" ]; then
  printf "EYES_REACTION_PATH=\nEYES_REACTION_ID=\n" >> "$GITHUB_ENV"
fi
