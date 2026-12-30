#!/usr/bin/env bash
# Usage: reply-thread.sh <id of a comment in the thread> <reply>. Answers a review comment in its own thread, leaving the thread open.
set -eo pipefail
# REST only accepts the top-level comment ID. Reuse the triggering webhook for a reply to a reply.
[[ "$1" =~ ^[1-9][0-9]*$ ]] || exit 2
root=
if [ "$GITHUB_EVENT_NAME" = pull_request_review_comment ] && [ -f "$GITHUB_EVENT_PATH" ]; then
  root=$(jq -r --arg id "$1" '.comment | select((.id | tostring) == $id) | .in_reply_to_id // .id' "$GITHUB_EVENT_PATH")
fi
if [ -z "$root" ]; then root=$(gh api "repos/$GITHUB_REPOSITORY/pulls/comments/$1" --jq '.in_reply_to_id // .id'); fi
[[ "$root" =~ ^[1-9][0-9]*$ ]] || exit 1
# Replying is not idempotent, so unlike resolving it is never retried.
gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/comments/$root/replies" -f body="$2" --jq .html_url
