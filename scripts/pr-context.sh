#!/usr/bin/env bash
set -eo pipefail
repo=$GITHUB_REPOSITORY
# This optional read replaces the agent's initial PR lookup. An API failure
# leaves the agent free to fetch what it needs using the usual tools.
gh api graphql -f owner="${repo%/*}" -f name="${repo#*/}" -F number="$PR_NUMBER" -f query='
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      title body state isDraft headRefOid baseRefName
      commits(last: 1) { nodes { commit { oid statusCheckRollup {
        contexts(first: 30) {
          pageInfo { hasNextPage }
          nodes { ... on CheckRun { databaseId name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl } } } } } } }
      comments(last: 10) {
        pageInfo { hasPreviousPage }
        nodes { fullDatabaseId body author { __typename login } } }
      reviews(last: 10) {
        pageInfo { hasPreviousPage }
        nodes { state body author { __typename login } } }
      reviewThreads(first: 20) {
        pageInfo { hasNextPage }
        nodes { id path line isResolved isOutdated
          comments(first: 3) {
            pageInfo { hasNextPage }
            nodes { fullDatabaseId body author { __typename login } } } } }
    } }
  }' | jq -ce --arg head "$HEAD_SHA" --arg base "$1" '
  .data.repository.pullRequest | select(.headRefOid == $head and .baseRefName == $base) |
  (tojson | utf8bytelength <= 12000) as $fits |
  def clip($n): (. // "" | gsub("^\\s*\n|\\s+$"; "")) | if ($fits | not) and length > $n then .[:$n] + " [truncated]" else . end;
  def compact: with_entries(select(.value != null and .value != "" and .value != []));
  def author: .author | if .__typename == "Bot" then .login | rtrimstr("[bot]") + "[bot]" else .login end;
  def message: {id: .fullDatabaseId, author: author, body: (.body | clip(700))} | compact;
  def page($items; $more): {items: $items, more: (if $more then true else null end)} | compact | select(length > 0) // null;
  def reviews: reduce (.nodes[] | message + {state}) as $review ([];
    # A bodyless approval can supersede a change request already shown for this reviewer.
    if $review.body or $review.state == "CHANGES_REQUESTED" or
      ($review.state == "APPROVED" and any(.[]; .author == $review.author and .state == "CHANGES_REQUESTED"))
    then . + [$review] else . end);
  def ci:
    .statusCheckRollup.contexts | {
      checks: ([.nodes[]?
        | select(.databaseId == null or (.databaseId | tostring | IN(env.CHECK_ID, env.JOB_CHECK_RUN_ID) | not))
        | {status: (.conclusion // .status // .state), name: (.name // .context), url: (.detailsUrl // .targetUrl)}]
        | group_by(.status) | map({key: .[0].status, value: (map(
          if .url and (.status | IN("SUCCESS", "SKIPPED", "NEUTRAL") | not) then {name, url} else .name end) | unique)}) | from_entries),
      more: (if .pageInfo.hasNextPage then true else null end)} | compact;
  {headRefOid, title, body: (.body | clip(2000)), state: (select(.state != "OPEN").state // null), draft: (if .isDraft then true else null end),
    ci: (first(.commits.nodes[].commit | select(.oid == $head) | ci) // null),
    comments: (.comments | page([.nodes[] | message | select(.body)]; .pageInfo.hasPreviousPage)),
    reviews: (.reviews | page(reviews; .pageInfo.hasPreviousPage)),
    reviewThreads: (.reviewThreads | page([.nodes[] | select(.isResolved == false) |
      {id, path, line, outdated: (if .isOutdated then true else null end),
        comments: (.comments | page([.nodes[] | message]; .pageInfo.hasNextPage))} | compact]; .pageInfo.hasNextPage))} | compact'
