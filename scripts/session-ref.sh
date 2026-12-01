#!/usr/bin/env bash
# Store session snapshots under refs/<prefix>/<hash> so they never consume Actions artifact storage.
# Each changed snapshot appends a commit containing the complete session.
# Usage: session-ref.sh find <session-key> | restore <session-key> <dir> | save <session-key>
set -euo pipefail

# Snapshot Git commands operate on a temporary repository, including its index and object database.
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX \
  GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_SHALLOW_FILE GIT_GRAFT_FILE

: "${SESSION_REF_PREFIX:?Set session-data-storage type git-refs with a prefix, for example agent-sessions}"
: "${MODEL_NAME:?MODEL_NAME is required to key a session ref}"
case "$SESSION_REF_PREFIX" in
  refs|refs/*|heads|heads/*|tags|tags/*|*'{'*|*'}'*)
    echo "::error::session-data-storage git-refs prefix must be a plain ref namespace such as agent-sessions" >&2; exit 1 ;;
esac
git check-ref-format "refs/$SESSION_REF_PREFIX/snapshot" || { echo "::error::Invalid session-data-storage git-refs prefix" >&2; exit 1; }
command -v jq >/dev/null || { echo "::error::jq is required"; exit 1; }

chunk_bytes=${SESSION_REF_CHUNK_BYTES:-16777216}
remote=${SESSION_REF_REMOTE:-https://github.com/${GITHUB_REPOSITORY:?}.git}
hash_stream() {
  if command -v sha256sum >/dev/null; then sha256sum | cut -d' ' -f1
  else shasum -a 256 | cut -d' ' -f1
  fi
}
key_hash() { printf '%s\0%s' "$MODEL_NAME" "$1" | hash_stream; }
ref_for() { printf 'refs/%s/%s' "$SESSION_REF_PREFIX" "$(key_hash "$1")"; }

git_ref() {
  # gh reads the renewed installation token from GH_CONFIG_DIR on each request.
  GH_TOKEN=${SESSION_REF_TOKEN:-} GITHUB_TOKEN= GIT_TERMINAL_PROMPT=0 command git \
    -c credential.https://github.com.helper= -c 'credential.https://github.com.helper=!gh auth git-credential' "$@"
}

digest() {
  hash_stream < "$1"
}

bytes() { wc -c < "$1" | tr -d ' '; }

emit() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$@" >> "$GITHUB_OUTPUT"; else printf '%s\n' "$@"; fi
}

tmpdir() { mktemp -d "${TMPDIR:-/tmp}/session-ref.XXXXXX"; }
cleanup=""

# Write manifest.json and chunks for the snapshot under codir into tree.
build_tree() {
  local codir=$1 work=$2 tree=$2/tree LC_ALL=C
  local files=() file name
  if [ -d "$codir/sessions" ]; then
    find "$codir/sessions" -type f -print0 | LC_ALL=C sort -z > "$work/files"
    while IFS= read -r -d '' file; do files+=("$file"); done < "$work/files"
  fi
  for name in last-thread-id check-runs.jsonl; do [ ! -f "$codir/$name" ] || files+=("$codir/$name"); done

  [ "${#files[@]}" -gt 0 ] || { echo "::error::No session files to save"; return 1; }
  local entries=() rel hash path_hash size chunk chunk_size chunk_hash
  for file in "${files[@]}"; do
    rel=${file#"$codir"/}
    path_hash=$(printf '%s' "$rel" | hash_stream)
    mkdir -p "$tree/chunks/$path_hash"
    split -b "$chunk_bytes" -d -a 6 "$file" "$tree/chunks/$path_hash/"
    # Derive the manifest from the captured bytes even if the source changed during the save.
    local chunks=()
    size=0
    for chunk in "$tree/chunks/$path_hash"/*; do
      [ -f "$chunk" ] || continue
      chunk_size=$(bytes "$chunk")
      chunk_hash=$(digest "$chunk")
      size=$((size + chunk_size))
      chunks+=("$(printf '{"path":"%s","size":%s,"sha256":"%s"}' "${chunk#"$tree"/}" "$chunk_size" "$chunk_hash")")
    done
    if [ "$size" -gt 0 ]; then hash=$(cat "$tree/chunks/$path_hash"/* | hash_stream)
    else hash=$(hash_stream < /dev/null)
    fi
    entries+=("$(printf '{"path":%s,"size":%s,"sha256":"%s","chunks":[%s]}' \
      "$(printf '%s' "$rel" | jq -Rs .)" "$size" "$hash" "$(IFS=,; printf '%s' "${chunks[*]:-}")")")
  done
  {
    printf '{"version":1,"model":%s,"files":[' "$(printf '%s' "$MODEL_NAME" | jq -R .)"
    local first=1 entry
    for entry in "${entries[@]}"; do
      [ "$first" = 1 ] || printf ','
      printf '%s' "$entry"; first=0
    done
    printf ']}\n'
  } > "$tree/manifest.json"
}

# ls-remote patterns also match suffixes. Only an exact match identifies this session.
lookup_tip() {
  require_snapshot_url ls-remote --get-url "$remote" || return 1
  git_ref ls-remote "$remote" "$1" | awk -v want="$1" '$2 == want { print $1 }'
}

# Git can inherit URL rewrites and additional push destinations on a self-hosted runner.
require_snapshot_url() {
  local resolved
  resolved=$(git_ref "$@") || return 1
  [ "$resolved" = "$remote" ] || { echo "::error::Git resolved a different session snapshot destination" >&2; return 1; }
}

# Fetch by object ID so a concurrent ref change cannot substitute another commit.
prepare() {
  local work=$1 ref=$2 tip
  tip=$(lookup_tip "$ref") || return 1
  git_ref init -q --template= "$work" || return 1
  git_ref -C "$work" config core.autocrlf false || return 1
  git_ref -C "$work" remote add origin "$remote" || return 1
  [ -n "$tip" ] || return 3
  require_snapshot_url -C "$work" remote get-url --all origin || return 1
  git_ref -C "$work" fetch -q --no-tags --depth 1 origin "$tip" || return 1
}

restore_files() {
  local work=$1 dest=$2 manifest=$work/manifest.json
  local entries entry path hash size chunk chunk_size chunk_hash actual temporary
  jq -e '.version == 1 and (.files | type == "array")' "$manifest" >/dev/null \
    || { echo "::error::Unsupported session snapshot manifest"; return 1; }
  entries=$(jq -c '.files[]' "$manifest") || { echo "::error::Unreadable session snapshot manifest"; return 1; }
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    IFS= read -r -d '' path < <(jq -j '.path, "\u0000"' <<<"$entry") || return 1
    hash=$(jq -r .sha256 <<<"$entry"); size=$(jq -r .size <<<"$entry")
    if [ "$path" = "null" ] || [ "$hash" = "null" ] || [ "$size" = "null" ]; then
      echo "::error::Malformed session snapshot manifest entry"; return 1
    fi
    # A snapshot may only restore the files Codex itself keeps; config, auth and hooks must not come from it.
    case "$path" in
      sessions/*|last-thread-id|check-runs.jsonl) ;;
      *) echo "::error::Unsafe session snapshot path: $path"; return 1 ;;
    esac
    case "$path" in
      ""|/*|..|../*|*/../*|*/..) echo "::error::Unsafe session snapshot path: $path"; return 1 ;;
    esac
    [[ "$path" != */* ]] || mkdir -p "$dest/${path%/*}"
    : > "$dest/$path"
    while IFS=$'\t' read -r chunk chunk_size chunk_hash; do
      [ -n "$chunk" ] || continue
      case "$chunk" in
        chunks/*) ;;
        *) echo "::error::Unsafe session snapshot chunk: $chunk"; return 1 ;;
      esac
      case "$chunk" in *..*) echo "::error::Unsafe session snapshot chunk: $chunk"; return 1 ;; esac
      temporary=$(mktemp "${work}/chunk.XXXXXX")
      if ! git_ref -C "$work" cat-file blob "FETCH_HEAD:$chunk" > "$temporary"; then
        rm -f "$temporary"; echo "::error::Missing session snapshot chunk: $chunk"; return 1
      fi
      if [ "$(bytes "$temporary")" != "$chunk_size" ] || [ "$(digest "$temporary")" != "$chunk_hash" ]; then
        rm -f "$temporary"; echo "::error::Corrupt session snapshot chunk: $chunk"; return 1
      fi
      cat "$temporary" >> "$dest/$path"; rm -f "$temporary"
    done <<< "$(jq -r '.chunks[] | [.path, (.size | tostring), .sha256] | @tsv' <<<"$entry")"
    [ "$(bytes "$dest/$path")" = "$size" ] || { echo "::error::Session snapshot size mismatch for $path"; return 1; }
    actual=$(digest "$dest/$path")
    [ "$actual" = "$hash" ] || { echo "::error::Session snapshot digest mismatch for $path"; return 1; }
  done <<< "$entries"
}

restore() {
  local key=$1 dest=$2 ref work rc staging
  ref=$(ref_for "$key"); work=$(tmpdir); cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
  if prepare "$work" "$ref"; then rc=0; else rc=$?; fi
  if [ "$rc" = 3 ]; then echo "::error::The session ref $ref disappeared before it could be restored"; return 1; fi
  [ "$rc" = 0 ] || return "$rc"
  git_ref -C "$work" show FETCH_HEAD:manifest.json > "$work/manifest.json"
  # Verify the whole snapshot in a private tree; a partial restore must not leave receipts beside the session.
  staging=$work/restore; mkdir -p "$staging"
  restore_files "$work" "$staging"
  [ -e "$staging/sessions" ] || [ -e "$staging/last-thread-id" ] || [ -e "$staging/check-runs.jsonl" ] \
    || { echo "::error::The session snapshot $ref is empty"; return 1; }
  mkdir -p "$dest"; cp -R "$staging"/. "$dest"/
  emit "commit=$(git_ref -C "$work" rev-parse FETCH_HEAD)"
  echo "Restored $ref into $dest"
}

save() {
  local key=$1 ref tree work attempt expected candidate tip rc
  ref=$(ref_for "$key"); work=$(tmpdir); tree=$work/tree; mkdir -p "$tree"
  cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
  build_tree "$CODEX_HOME" "$work"
  # The snapshot belongs to the state this run restored. Never replace a newer ref with older state.
  expected=${SESSION_REF_BASE:-}
  candidate=""
  for attempt in 1 2 3 4 5; do
    rm -rf "$work/repo"; mkdir -p "$work/repo"
    if prepare "$work/repo" "$ref"; then rc=0; else rc=$?; fi
    [ "$rc" = 3 ] || [ "$rc" = 0 ] || return "$rc"
    if [ "$rc" = 3 ]; then
      [ -z "$expected" ] || { echo "::warning::The session ref disappeared after it was restored; keeping the saved snapshot."; emit "saved=false"; return 0; }
    else
      tip=$(git_ref -C "$work/repo" rev-parse FETCH_HEAD)
      # A push can succeed even when its response is lost; accept our own commit as the new tip.
      if [ -n "$candidate" ] && [ "$tip" = "$candidate" ]; then
        emit "saved=true" "commit=$tip" "ref=$ref"; echo "Saved $ref at $tip"; return 0
      fi
      if [ "$tip" != "$expected" ]; then
        echo "::warning::The session ref advanced during this run; keeping the newer snapshot."
        emit "saved=false"; return 0
      fi
      git_ref -C "$work/repo" update-ref HEAD "$tip"
    fi
    cp -R "$tree"/. "$work/repo"/
    # Stage all snapshot bytes, including paths global ignore rules or clean filters would change.
    GIT_ATTR_NOSYSTEM=1 git_ref -C "$work/repo" -c core.attributesFile=/dev/null add --force --all
    if git_ref -C "$work/repo" diff --cached --quiet; then
      candidate=$(git_ref -C "$work/repo" rev-parse HEAD)
      emit "saved=true" "commit=$candidate" "ref=$ref"; echo "Session snapshot already at $candidate"; return 0
    fi
    git_ref -C "$work/repo" -c user.name=muspi-merol-review -c user.email=review@promplate.dev \
      commit -q -m "session snapshot ${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
    candidate=$(git_ref -C "$work/repo" rev-parse HEAD)
    # A literal push refspec can resolve to a branch with the same suffix. A pattern maps the sole local snapshot ref exactly.
    git_ref -C "$work/repo" update-ref "$ref" "$candidate"
    require_snapshot_url -C "$work/repo" remote get-url --push --all origin || return 1
    if git_ref -C "$work/repo" push -q --force-with-lease="$ref:$expected" origin "refs/$SESSION_REF_PREFIX/*:refs/$SESSION_REF_PREFIX/*"; then
      emit "saved=true" "commit=$candidate" "ref=$ref"; echo "Saved $ref at $candidate"; return 0
    fi
    echo "::notice::Retrying session snapshot push after a transient failure."
  done
  echo "::error::Could not append the session snapshot to $ref"
  return 1
}

find_ref() {
  local ref sha
  ref=$(ref_for "$1")
  sha=$(lookup_tip "$ref") || { echo "::error::Could not query the session ref $ref" >&2; return 1; }
  [ -z "$sha" ] || emit "ref=$ref" "commit=$sha"
}

case ${1:?usage: session-ref.sh find|restore|save <session-key> [dir]} in
  find) find_ref "$2" ;;
  restore) restore "$2" "$3" ;;
  save) save "$2" ;;
  *) echo "usage: session-ref.sh find|restore|save <session-key> [dir]" >&2; exit 64 ;;
esac
