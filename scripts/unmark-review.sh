#!/usr/bin/env bash
set -e
case "$EYES_REACTION_PATH" in
  '') ;;
  graphql:*)
    bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api graphql -f subject="${EYES_REACTION_PATH#graphql:}" \
      -f 'query=mutation($subject: ID!) { removeReaction(input: {subjectId: $subject, content: EYES}) { clientMutationId } }' </dev/null >/dev/null ||
      echo 'Could not remove the temporary eyes from the triggering review.' >&2 ;;
  *) bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/$EYES_REACTION_PATH" -X DELETE </dev/null >/dev/null ;;
esac
# A later Actions step may fail even after supersession.
if [ "${REVIEW_HOSTED:-}" != true ] && [ -n "${GITHUB_ENV:-}" ]; then
  printf "EYES_REACTION_PATH=\nEYES_REACTION_ID=\n" >> "$GITHUB_ENV"
fi
