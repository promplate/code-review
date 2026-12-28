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
# Most pushes have at most one associated PR. Only use its tree if the last commit is the exact PR head.
# On ambiguity read every REST page: another merged PR can have a conflicting verdict for the same tree.
# shellcheck disable=SC2016 # gh binds the GraphQL variables.
if ! pulls=$(gh api graphql -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" -f head="$head" -f query='
  query($owner: String!, $name: String!, $head: GitObjectID!) {
    repository(owner: $owner, name: $name) {
      nameWithOwner
      object(oid: $head) { ... on Commit {
        oid
        associatedPullRequests(first: 1) {
          totalCount pageInfo { hasNextPage }
          nodes { number merged headRefOid commits(last: 1) { nodes { commit { oid tree { oid } } } } }
        }
      } }
    }
  }' </dev/null 2>/dev/null | jq -ers --arg head "$head" '
    def sha: type == "string" and length == 40 and test("^[0-9a-f]+$");
    select(length == 1) | .[0] | select(.errors == null) | .data.repository | select(.nameWithOwner == env.GITHUB_REPOSITORY) |
    .object | select(.oid == $head) | .associatedPullRequests | select(.pageInfo.hasNextPage == false) |
    if .totalCount == 0 and .nodes == [] then "" else
      select(.totalCount == 1 and (.nodes | length) == 1) | .nodes[0] |
      select(.merged == true and (.number | type == "number" and . > 0 and floor == .) and (.headRefOid | sha)) |
      select((.commits.nodes | length) == 1) | .commits.nodes[0].commit as $tip | select($tip.oid == .headRefOid and ($tip.tree.oid | sha)) |
      "\(.number) \(.headRefOid) \($tip.tree.oid)"
    end'); then
  pulls=$(api "commits/$head/pulls?per_page=100" --paginate \
    | jq -rs '.[][] | select(.merged_at != null) | "\(.number) \(.head.sha)"') || exit 1
fi
verdict='' covered=''
while read -r number prhead prtree; do
  [ -n "$number" ] || continue
  [ -n "$prtree" ] || prtree=$(api "git/commits/$prhead" | jq -er .tree.sha) || exit 1
  [ "$tree" = "$prtree" ] || continue
  # A successful commit check only says that commit introduced no blocker; an earlier commit may still have one.
  # Reviews are chronological. Take the latest App verdict before checking its head and state, so a dismissal
  # or a review of another head cannot revive an older approval. Comments carry no tree verdict.
  conclusion=$(api "pulls/$number/reviews?per_page=100" --paginate \
    | jq -rs -L "$GITHUB_ACTION_PATH/scripts" --arg bot "$BOT_LOGIN" --arg head "$prhead" '
      include "summary";
      [.[][] | select(.user.login == $bot and .state != "COMMENTED")] | last
      | select(attests_to_head($head))
      | if .state == "APPROVED" then "success" elif .state == "CHANGES_REQUESTED" then "failure" else empty end') || exit 1
  [ -n "$conclusion" ] || continue
  # One commit can be associated with several merged PRs, and their verdicts can disagree; only an agreed
  # verdict describes the tree, so a conflict falls back to the normal review instead of following API order.
  [ -z "$verdict" ] || [ "$verdict" = "$conclusion" ] || exit 1
  verdict=$conclusion covered=$prhead
done <<< "$pulls"
[ -n "$verdict" ] || exit 1
printf '%s %s\n' "$verdict" "$covered"
