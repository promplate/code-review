#!/usr/bin/env bash
# Resolve the current default branch and its tip together, without putting a branch name in a URL.
gh api graphql -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" -f query='
  query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) { defaultBranchRef { target { oid } } }
  }' --jq .data.repository.defaultBranchRef.target.oid </dev/null
