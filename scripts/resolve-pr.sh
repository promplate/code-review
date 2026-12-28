#!/usr/bin/env bash
# For queued reviews the PR's head SHA can lag a push. Resolve the actual branch tip in the same read.
set -eo pipefail
catalog=${2:-}
read_catalog=false
if [[ "$catalog" =~ ^[a-zA-Z0-9_./-]+$ && "/$catalog/" != *//* && "/$catalog/" != */../* && "/$catalog/" != */./* ]]; then read_catalog=true; fi
# shellcheck disable=SC2016 # GraphQL variables are bound by gh.
if pr=$(gh api graphql -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" -F number="$1" -f catalog="$catalog" -F readCatalog="$read_catalog" -f query='
  query($owner: String!, $name: String!, $number: Int!, $catalog: String!, $readCatalog: Boolean!) {
    repository(owner: $owner, name: $name) {
      nameWithOwner
      defaultBranchRef @include(if: $readCatalog) { prefix name target { __typename ... on Commit { file(path: $catalog) { path type mode oid } } } }
      pullRequest(number: $number) {
        number state isDraft author { __typename login } baseRefName headRefName headRepository { nameWithOwner }
        headRef { prefix name target { __typename oid } }
      }
    }
  }' </dev/null | jq -ces --arg number "$1" --arg catalog "$catalog" '
    def present: type == "string" and length > 0;
    select(length == 1) | .[0] | select(.errors == null) | .data.repository | select(.nameWithOwner == env.GITHUB_REPOSITORY) |
    .defaultBranchRef as $ref | $ref.target.file as $file |
    .pullRequest | select((.number | tostring) == $number and .state == "OPEN" and (.isDraft | type == "boolean")
      and (.author.__typename | IN("User", "Bot")) and (.author.login | present) and (.baseRefName | present)
      and .headRepository.nameWithOwner == env.GITHUB_REPOSITORY and (.headRefName | present)
      and .headRef.prefix == "refs/heads/" and .headRef.name == .headRefName and .headRef.target.__typename == "Commit"
      and (.headRef.target.oid | type == "string" and test("^[0-9a-f]{40}$"))) |
    {number, state: "open", draft: .isDraft, user: {login: (.author | if .__typename == "Bot" then .login | rtrimstr("[bot]") + "[bot]" else .login end)},
      base: {ref: .baseRefName}, head: {ref: .headRefName, sha: .headRef.target.oid, repo: {full_name: .headRepository.nameWithOwner}}} +
    # Only ordinary files (100644 or 100755). The Contents API handles symlinks differently.
    (if $catalog != "" and $ref.prefix == "refs/heads/" and ($ref.name | present) and $ref.target.__typename == "Commit"
      and $file.path == $catalog and $file.type == "blob" and ($file.mode | IN(33188, 33261)) and ($file.oid | type == "string" and length == 40 and test("^[0-9a-f]+$"))
    then {catalog_oid: $file.oid} else {} end)'); then
  printf '%s\n' "$pr"
  exit 0
fi

# Preserve the original behavior for forks, closed PRs, missing refs and incomplete GraphQL responses.
pr=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$1" </dev/null)
if jq -e '.state == "open" and .head.repo.full_name == env.GITHUB_REPOSITORY' <<< "$pr" >/dev/null; then
  head=$(bash "$GITHUB_ACTION_PATH/scripts/branch-head.sh" "$(jq -r .head.ref <<< "$pr")") \
    || { echo "Could not read the live head of PR #$1." >&2; exit 1; }
  jq -c --arg head "$head" '.head.sha = $head' <<< "$pr"
else
  printf '%s\n' "$pr"
fi
