#!/usr/bin/env bash
# Bind both independent merge gates to one exact PR identity. Use the existing
# App authorization, not the workflow inventory token.
set -eo pipefail
if [ "${2:-}" = --stdin ]; then
  pr=$(cat)
elif [ "${2:-}" = --policy-tip ] || [ "${2:-}" = --with-policy ]; then
  # The trusted policy tip and the PR's recorded base can differ. Check the tip
  # separately and pass the same PR fields through the existing identity check.
  initial=false
  if [ "$2" = --with-policy ]; then initial=true; fi
  # shellcheck disable=SC2016 # GraphQL variables are bound by gh.
  pr=$(gh api graphql -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" -F number="$PR_NUMBER" -F initial="$initial" -f path="$3" -f query='
    query($owner: String!, $name: String!, $number: Int!, $initial: Boolean!, $path: String!) {
      repository(owner: $owner, name: $name) {
        databaseId nameWithOwner
        defaultBranchRef { prefix target { __typename oid ... on Commit @include(if: $initial) {
          file(path: $path) { path mode oid object { ... on Blob { text isTruncated } } }
        } } }
        pullRequest(number: $number) {
          fullDatabaseId number state isDraft
          author @include(if: $initial) { __typename login }
          headRefOid headRefName headRepository { id: databaseId full_name: nameWithOwner }
          baseRefOid baseRefName baseRepository { id: databaseId full_name: nameWithOwner }
        }
      }
    }' </dev/null | jq -sce --argjson initial "$initial" --arg tip "$3" --arg repo "$GITHUB_REPOSITORY" '
    select(length == 1 and .[0].errors == null) | .[0].data.repository
    | select(.nameWithOwner == $repo and .databaseId == .pullRequest.baseRepository.id)
    | .defaultBranchRef as $ref | select($ref.prefix == "refs/heads/" and $ref.target.__typename == "Commit" and ($initial or $ref.target.oid == $tip))
    | .pullRequest | select((.state | IN("OPEN", "CLOSED", "MERGED")) and (.fullDatabaseId | type == "string" and test("^[1-9][0-9]*$")))
    | select(($initial | not) or ((.author.__typename | IN("User", "Bot")) and (.author.login | type == "string" and length > 0)))
    | {id: (.fullDatabaseId | tonumber), number, state: (.state | ascii_downcase), draft: .isDraft,
       head: {sha: .headRefOid, ref: .headRefName, repo: .headRepository},
       base: {sha: .baseRefOid, ref: .baseRefName, repo: .baseRepository}}
      + (if $initial then {policy: $ref.target, user: {login: (.author | if .__typename == "Bot" then .login | rtrimstr("[bot]") + "[bot]" else .login end)}} else {} end)')
  if [ "$initial" = true ]; then
    # The caller checks the same identity via --stdin and verifies the policy bytes before executing them.
    printf '%s\n' "$pr"
    exit 0
  fi
else
  pr=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" </dev/null)
fi
jq -sce --arg head "$1" --arg repo "$GITHUB_REPOSITORY" --arg number "$PR_NUMBER" '
  (if length == 1 then .[0] else empty end)
  | select(.state == "open" and .draft == false and (.number | tostring) == $number
      and (.id | type) == "number" and .id > 0
      and .head.sha == $head and (.head.ref | type) == "string" and .head.ref != ""
      and .head.repo.full_name == $repo and .base.repo.full_name == $repo
      and (.head.repo.id | type) == "number" and .head.repo.id > 0
      and .base.repo.id == .head.repo.id
      and (.base.sha | type) == "string" and (.base.sha | test("^[0-9a-f]{40}$"))
      and (.base.ref | type) == "string" and .base.ref != "")
  | [.id, .number, .state, .draft, .head.sha, .head.ref, .head.repo.id, .head.repo.full_name,
     .base.sha, .base.ref, .base.repo.id, .base.repo.full_name]' <<< "$pr"
