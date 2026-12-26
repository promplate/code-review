#!/usr/bin/env bash
# Bind both independent merge gates to one exact PR identity. Use the existing
# App authorization, not the workflow inventory token.
set -eo pipefail
if [ "${2:-}" = --stdin ]; then
  pr=$(cat)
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
