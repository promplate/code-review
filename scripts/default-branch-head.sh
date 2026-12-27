#!/usr/bin/env bash
set -eo pipefail
repo=(-f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}")
if [ "$#" -eq 0 ]; then
  # Recheck the tip immediately before every merge attempt.
  exec gh api graphql "${repo[@]}" -f query='
    query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { defaultBranchRef { target { oid } } }
    }' --jq .data.repository.defaultBranchRef.target.oid </dev/null
fi

# Read the policy from the exact commit returned by defaultBranchRef.
if [ "${3:-}" = --stdin ]; then
  target=$(jq -ce .policy)
else
  target=$(gh api graphql "${repo[@]}" -f path="$1" -f query='
    query($owner: String!, $name: String!, $path: String!) {
      repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
        oid file(path: $path) { path mode oid object { ... on Blob { text isTruncated } } }
      } } } }
    }' </dev/null | jq -sce 'select(length == 1 and .[0].errors == null) | .[0].data.repository.defaultBranchRef.target')
fi
# Accept only regular files (100644 or 100755) and preserve every byte, including trailing newlines.
jq -ej --arg path "$1" '
  .file | select(.path == $path and (.mode == 33188 or .mode == 33261))
  | .object | select(.isTruncated == false) | .text | strings | select(length > 0)
' <<< "$target" > "$2"
blob=$(git hash-object --stdin < "$2")
jq -er --arg blob "$blob" 'select(.file.oid == $blob) | .oid' <<< "$target"
