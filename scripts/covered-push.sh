#!/usr/bin/env bash
# Usage: covered-push.sh <base> <head>
# Prints "<verdict> <reviewed head>" when a merged pull request already reviewed the tree this push lands, and exits 1 otherwise.
set -euo pipefail
base=$1 head=$2
[ -n "$base" ] || exit 1
[ -n "${BOT_LOGIN:-}" ] || exit 1
git cat-file -e "$base^{commit}" 2>/dev/null || exit 1
# A rewind lands older, unreviewed state; only a head extending the base can repeat a tree this session reviewed.
git merge-base --is-ancestor "$base" "$head" 2>/dev/null || exit 1
api() { gh api "repos/${GITHUB_REPOSITORY:?}/$1" "${@:2}" 2>/dev/null; }
# Tree equality permits reuse only when the verdict covers the whole PR, not just its tip commit.
tree=$(git rev-parse "$head^{tree}")
# Only a merged PR vouches for its head; the API also lists unmerged ones whose branch happens to share a commit.
pulls=$(api "commits/$head/pulls?per_page=100" --paginate --slurp \
  | jq -r '.[][] | select(.merged_at != null) | "\(.number) \(.head.sha)"') || exit 1
while read -r number prhead; do
  [ -n "$number" ] || continue
  prtree=$(api "git/commits/$prhead" | jq -r .tree.sha) || continue
  [ "$tree" = "$prtree" ] || continue
  # A successful commit check only says that commit introduced no blocker; an earlier commit may still have one.
  # Reviews are chronological. Take the latest App verdict before checking its head and state, so a dismissal
  # or a review of another head cannot revive an older approval. Comments carry no tree verdict.
  conclusion=$(api "pulls/$number/reviews?per_page=100" --paginate --slurp \
    | jq -r --arg bot "$BOT_LOGIN" --arg head "$prhead" '
      [.[][] | select(.user.login == $bot and .state != "COMMENTED")] | last
      | select(.commit_id == $head)
      | if .state == "APPROVED" then "success" elif .state == "CHANGES_REQUESTED" then "failure" else empty end') || conclusion=
  [ -n "$conclusion" ] || continue
  printf '%s %s\n' "$conclusion" "$prhead"
  exit 0
done <<< "$pulls"
exit 1
