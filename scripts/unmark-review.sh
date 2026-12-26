#!/usr/bin/env bash
case "$EYES_REACTION_PATH" in
  '') exit 0 ;;
  graphql:*)
    bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api graphql -f subject="${EYES_REACTION_PATH#graphql:}" \
      -f 'query=mutation($subject: ID!) { removeReaction(input: {subjectId: $subject, content: EYES}) { clientMutationId } }' </dev/null >/dev/null ||
      echo 'Could not remove the temporary eyes from the triggering review.' >&2 ;;
  *) bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/$EYES_REACTION_PATH" -X DELETE </dev/null >/dev/null ;;
esac
