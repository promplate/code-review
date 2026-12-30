#!/usr/bin/env bash
# Commit working-tree changes through the Git database API so GitHub signs them as the App (Verified); git push would leave them unsigned. An unfinished git merge becomes a merge commit.
set -eo pipefail
# Never commit an issue fix to the default branch or update a closed PR from a discussion.
if [[ "$AGENT" = true && "$REVIEW_SEPARATE_DISCUSSIONS" = true && ( "$HEAD_BRANCH" = "$DEFAULT_BRANCH" || "$PR_STATE" = closed ) ]]; then echo "Open a fix PR from a new branch instead." >&2; exit 1; fi
if [ -n "$REVIEW_FIX_MODE" ]; then
  [ "$REVIEW_FIX_MODE" = once ] || { echo "This review can report findings but cannot push changes." >&2; exit 1; }
  if [ "$REVIEW_NEW_BRANCH" != true ] && [ "$(git rev-parse HEAD)" != "$HEAD_SHA" ]; then echo "The reviewed head has moved. Report any remaining findings." >&2; exit 1; fi
  # The sandbox cannot write GitHub contents. Bundle the same Git objects for a single, head-bound publication.
  bundle=$(mktemp -d)
  trap 'rm -rf "$bundle"' EXIT
  touch "$bundle/blobs" "$bundle/tree"
fi
api() {
  if [ -z "$REVIEW_FIX_MODE" ]; then bash "$GITHUB_ACTION_PATH/scripts/retry.sh" "${@:2}" gh api "repos/$GITHUB_REPOSITORY/$1" --input - --jq .sha; return; fi
  case "$1" in
    git/blobs) cat >> "$bundle/blobs" ;;
    git/trees) cat > "$bundle/tree"; git write-tree ;;
    git/commits)
      jq -c --slurpfile blobs "$bundle/blobs" --slurpfile trees "$bundle/tree" --arg branch "$HEAD_BRANCH" --arg draft "$REVIEW_NEW_BRANCH" \
        '{kind: (if $draft == "true" then "draft" else "fix" end), branch: $branch, commit: ., entries: ($trees[0].tree // []), blobs: [$blobs[].content]}' \
        | "$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file "$RUNNER_TEMP/publish.js" ;;
  esac
}
# Stage only the paths the fix touched; tests leave untracked artifacts such as __pycache__ behind.
git --literal-pathspecs add -A -- "${@:2}"
upload_blob() { base64 | tr -d '\n' | jq -Rs '{content: ., encoding: "base64"}' | api git/blobs --idempotent > /dev/null; }
if git rev-parse -q --verify MERGE_HEAD > /dev/null; then
  # Git can combine edits outside the resolved paths into new blobs that neither parent contains.
  staged_tree=$(git write-tree)
  git rev-list --objects --no-object-names --filter=object:type=blob --filter-provided-objects "$staged_tree" '^HEAD^{tree}' '^MERGE_HEAD^{tree}' | while read -r sha; do
    git cat-file blob "$sha" | upload_blob
  done
else
  # Upload the staged bytes so GitHub computes the same blob IDs as the index.
  git --literal-pathspecs diff --cached --ignore-submodules=none --no-renames --diff-filter=AMT --name-only -z -- "${@:2}" | while IFS= read -r -d '' path; do
    # A type change can replace a file with a submodule, whose commit lives in a different repository.
    [ "$(git --literal-pathspecs ls-files --format='%(objectmode)' -- "$path")" != 160000 ] || continue
    git cat-file blob ":0:$path" | upload_blob
  done
fi
# A merge can add a parent without changing any files. GitHub rejects an empty list of tree entries.
if git rev-parse -q --verify MERGE_HEAD > /dev/null && git diff --cached --ignore-submodules=none --quiet HEAD; then
  tree=$(git rev-parse 'HEAD^{tree}')
else
  tree=$(git diff --cached --ignore-submodules=none --no-renames --raw --no-abbrev -z HEAD | while IFS= read -r -d '' entry && IFS= read -r -d '' path; do
    # Use the diff's exact entry: looking up a deleted file by name also matches children of a directory that replaced it.
    read -r _ mode _ sha status <<< "$entry"
    case "$status" in
      D) mode=100644 sha= ;; # The tree drops a deleted path.
      U) echo "Unresolved conflict in $path" >&2; exit 1 ;;
    esac
    jq -n --arg path "$path" --arg mode "$mode" --arg sha "$sha" '{path: $path, mode: $mode, type: (if $mode == "160000" then "commit" else "blob" end), sha: (if $sha == "" then null else $sha end)}'
  done | jq -s --arg base "$(git rev-parse 'HEAD^{tree}')" '{base_tree: $base, tree: .}' | api git/trees --idempotent)
fi
commit=$(git rev-parse HEAD $(git rev-parse -q --verify MERGE_HEAD) | jq -R . | jq -s --arg message "$1" --arg tree "$tree" '{message: $message, tree: $tree, parents: .}' | api git/commits)
if [ -z "$REVIEW_FIX_MODE" ]; then
  # Encode each ref component so gh treats characters like # and % as part of the branch name.
  branch=$(jq -nr --arg branch "$HEAD_BRANCH" '$branch | split("/") | map(@uri) | join("/")')
  # Without force GitHub only fast-forwards, so a branch that moved past HEAD rejects the commit.
  jq -n --arg sha "$commit" '{sha: $sha}' | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api -X PATCH "repos/$GITHUB_REPOSITORY/git/refs/heads/$branch" --input - > /dev/null
fi
echo "$commit"
bash "$GITHUB_ACTION_PATH/scripts/retry.sh" git fetch -q origin "$HEAD_BRANCH" < /dev/null
git reset -q --hard FETCH_HEAD
