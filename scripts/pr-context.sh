#!/usr/bin/env bash
set -eo pipefail
repo=$1 number=$2
context=$RUNNER_TEMP/pr-context.json
rm -f -- "$context"
retry() { bash "$GITHUB_ACTION_PATH/scripts/retry.sh" "$@"; }

# Use the same read that selects the checkout. A failed optional context read
# must still allow the usual REST target resolution.
if pr=$(retry gh api graphql -f owner="${repo%/*}" -f name="${repo#*/}" -F number="$number" -f query='
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      number title body state isDraft headRefOid headRefName baseRefName
      headRepository { nameWithOwner } author { __typename login }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state
        contexts(first: 30) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on CheckRun { name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl } } } } } } }
      comments(last: 10) {
        pageInfo { hasPreviousPage startCursor }
        nodes { id body author { __typename login } } }
      reviews(last: 10) {
        pageInfo { hasPreviousPage startCursor }
        nodes { id state body author { __typename login } } }
      reviewThreads(first: 20) {
        pageInfo { hasNextPage endCursor }
        nodes { id path line isResolved isOutdated
          comments(first: 3) {
            pageInfo { hasNextPage endCursor }
            nodes { id body author { __typename login } } } } }
    } }
  }' --jq '.data.repository.pullRequest' </dev/null) &&
  jq -e --argjson number "$number" '.number == $number and
    ([.headRefOid, .headRefName, .baseRefName] | all(.[]; type == "string" and length > 0))' <<< "$pr" >/dev/null; then
  # The draft and publication guards compare logins in the REST format.
  pr=$(jq -c 'walk(if type == "object" and .__typename == "Bot" and (.login | endswith("[bot]") | not)
    then .login += "[bot]" else . end)' <<< "$pr")
  jq -c '
    def clip($n): if length > $n then .[:$n] + " [truncated]" else . end;
    def excerpts: .nodes |= map(.body |= clip(700));
    .headRefOid as $head |
    {number, title, body: (.body | clip(2000)), state, isDraft, headRefOid, baseRefName, author,
      ci: ([.commits.nodes[].commit | select(.oid == $head) | .statusCheckRollup] | first // null),
      comments: (.comments | excerpts),
      reviews: (.reviews | excerpts),
      reviewThreads: (.reviewThreads | .nodes |= map(.comments |= excerpts))}' <<< "$pr" > "$context"
  # Keep the metadata shape expected by both target resolvers.
  jq -c '{number, draft: .isDraft, head: {sha: .headRefOid, ref: .headRefName, repo: {full_name: .headRepository.nameWithOwner}},
    base: {ref: .baseRefName}, user: {login: .author.login}}' <<< "$pr"
else
  retry gh api "repos/$repo/pulls/$number" </dev/null
fi
