#!/usr/bin/env bash
# Source to retain the reaction identifiers for cleanup.
export EYES_BOT_ID=''
# An issue agent has no PR or verdict. Only remove a marker this attempt created:
# GitHub returns 200 for an existing reaction and 201 for a newly added one.
if [ "${AGENT:-}" = true ]; then
  export EYES_REACTION_PATH='' EYES_REACTION_ID=''
  [[ "${ISSUE_NUMBER:-}" =~ ^[1-9][0-9]*$ && -z "${PR_NUMBER:-}" ]] || return 0
  subject="issues/$ISSUE_NUMBER/reactions"
  case "$GITHUB_EVENT_NAME" in
    issues|issue_comment)
      jq -e --arg issue "$ISSUE_NUMBER" '.issue.pull_request == null and (.issue.number | tostring) == $issue' "$GITHUB_EVENT_PATH" >/dev/null || return 0 ;;
  esac
  body_subject=$subject
  if [ "$GITHUB_EVENT_NAME" = issue_comment ] && [ "$(jq -r '.action // ""' "$GITHUB_EVENT_PATH")" != deleted ]; then
    comment=$(jq -r '.comment.id // empty' "$GITHUB_EVENT_PATH")
    [[ "$comment" =~ ^[1-9][0-9]*$ ]] && subject="issues/comments/$comment/reactions"
  fi
  mark_issue_eyes() {
    # Refuse to adopt an ambiguous write: an existing eyes may belong to another run.
    bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/$subject" --include -f content=eyes </dev/null
  }
  if ! response=$(mark_issue_eyes); then
    # Fall back only when GitHub confirmed the triggering comment was deleted.
    [[ "$subject" != "$body_subject" && "$response" =~ ^HTTP/[0-9.]+[[:space:]]+404([[:space:]]|$) ]] || return 0
    subject=$body_subject
    response=$(mark_issue_eyes) || return 0
  fi
  [[ "$response" =~ ^HTTP/[0-9.]+[[:space:]]+(200|201)([[:space:]]|$) ]] || return 0
  status=${BASH_REMATCH[1]}
  reaction=$(awk 'body {print} /^[[:space:]]*$/ {body=1}' <<< "$response" |
    jq -er --arg bot "$BOT_LOGIN" 'select(.content == "eyes" and .user.login == $bot and (.id | type) == "number" and (.user.id | type) == "number") | [.id, .user.id] | @tsv') || return 0
  IFS=$'\t' read -r id eyes_id <<< "$reaction"
  [[ "$id" =~ ^[1-9][0-9]*$ && "$eyes_id" =~ ^[1-9][0-9]*$ ]] || return 0
  EYES_BOT_ID=$eyes_id
  if [ "$status" = 201 ]; then export EYES_REACTION_PATH="$subject/$id" EYES_REACTION_ID="$id"; fi
  return 0
fi
# Reviews are reactable only through GraphQL. Removal needs the review node, not the reaction ID.
if [ "$GITHUB_EVENT_NAME" = pull_request_review ]; then
  export EYES_REACTION_PATH='' EYES_REACTION_ID=''
  review_node=$(jq -r '.review.node_id // empty' "$GITHUB_EVENT_PATH")
  if [ -z "$review_node" ]; then
    review_id=$(jq -r '.review.id // empty' "$GITHUB_EVENT_PATH")
    [ -n "$review_id" ] || return 0
    review_node=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/reviews/$review_id" --jq '.node_id // empty' </dev/null) || return 0
  fi
  if [ -n "$review_node" ] && id=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api graphql -f subject="$review_node" \
    -f 'query=mutation($subject: ID!) { addReaction(input: {subjectId: $subject, content: EYES}) { reaction { id } } }' --jq '.data.addReaction.reaction.id // empty' </dev/null) && [ -n "$id" ]; then
    export EYES_REACTION_PATH="graphql:$review_node" EYES_REACTION_ID="$id"
  fi
  return 0
fi
subject="issues/$PR_NUMBER/reactions"
if [ "$(jq -r '.action // ""' "$GITHUB_EVENT_PATH")" != deleted ]; then
  comment=$(jq -r '.comment.id // empty' "$GITHUB_EVENT_PATH")
  case "$GITHUB_EVENT_NAME" in
    issue_comment) [ -z "$comment" ] || subject="issues/comments/$comment/reactions" ;;
    pull_request_review_comment) [ -z "$comment" ] || subject="pulls/comments/$comment/reactions" ;;
  esac
fi
mark_eyes() {
  bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api "repos/$GITHUB_REPOSITORY/$subject" -f content=eyes \
    --jq '[.id, (select(.content == "eyes" and (.user.id | type) == "number") | .user.login, .user.id)] | @tsv' </dev/null
}
reaction=$(mark_eyes) || {
  # A comment can disappear after its webhook was queued; the PR body remains a usable target.
  [ "$subject" != "issues/$PR_NUMBER/reactions" ] || exit 1
  subject="issues/$PR_NUMBER/reactions"
  reaction=$(mark_eyes)
}
IFS=$'\t' read -r id eyes_login eyes_id <<< "$reaction"
[[ "$id" =~ ^[1-9][0-9]*$ ]] || exit 1
# REST can label an App as a User. Match the authenticated login, never the webhook sender.
if [[ -n "$eyes_login" && "$eyes_login" == "$BOT_LOGIN" && "$eyes_id" =~ ^[1-9][0-9]*$ ]]; then EYES_BOT_ID=$eyes_id; fi
export EYES_REACTION_PATH="$subject/$id" EYES_REACTION_ID="$id"
