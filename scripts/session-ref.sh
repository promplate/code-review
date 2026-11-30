#!/usr/bin/env bash
# Store session snapshots under refs/<prefix>/<hash> so they never consume Actions artifact storage.
# Each save appends a commit with the complete current snapshot; nothing is pruned.
# Usage: session-ref.sh find <session-key> | restore <session-key> <dir> | save <session-key>
set -euo pipefail

: "${SESSION_REF_PREFIX:?Set session-ref-prefix to the ref namespace, for example agent-sessions}"
: "${MODEL_NAME:?MODEL_NAME is required to key a session ref}"
case "$SESSION_REF_PREFIX" in
  refs/*|heads/*|tags/*|*//*|*/|/*|*..*|*' '*|*'~'*|*'^'*|*':'*|*'?'*|*'*'*|*'['*|*'\\'*|*'{'*|*'}'*)
    echo "::error::session-ref-prefix must be a plain ref namespace such as agent-sessions" >&2; exit 1 ;;
esac
command -v jq >/dev/null || { echo "::error::jq is required"; exit 1; }

chunk_bytes=${SESSION_REF_CHUNK_BYTES:-16777216}
remote=${SESSION_REF_REMOTE:-https://github.com/${GITHUB_REPOSITORY:?}.git}
# The App token rotates in the background; read the current one instead of the step's snapshot.
if [ -z "${SESSION_REF_TOKEN:-}" ] && [ -n "${GH_CONFIG_DIR:-}" ] && command -v gh >/dev/null; then
  SESSION_REF_TOKEN=$(env -u GH_TOKEN -u GITHUB_TOKEN GH_CONFIG_DIR="$GH_CONFIG_DIR" gh auth token 2>/dev/null || true)
fi

hash_stream() {
  if command -v sha256sum >/dev/null; then sha256sum | cut -d' ' -f1
  else shasum -a 256 | cut -d' ' -f1
  fi
}
key_hash() { printf '%s\0%s' "$MODEL_NAME" "$1" | hash_stream; }
ref_for() { printf 'refs/%s/%s' "$SESSION_REF_PREFIX" "$(key_hash "$1")"; }

git_ref() {
  local -a auth=()
  if [ -n "${SESSION_REF_TOKEN:-}" ]; then
    auth=(-c "http.extraHeader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$SESSION_REF_TOKEN" | base64 | tr -d '\n')")
  fi
  command git ${auth[@]+"${auth[@]}"} "$@"
}

digest() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

bytes() { wc -c < "$1" | tr -d ' '; }

emit() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$@" >> "$GITHUB_OUTPUT"; else printf '%s\n' "$@"; fi
}

tmpdir() { mktemp -d "${TMPDIR:-/tmp}/session-ref.XXXXXX"; }
cleanup=""

# Write manifest.json and chunks for the snapshot under codir into tree.
build_tree() {
  local codir=$1 tree=$2
  local files=()
  [ ! -d "$codir/sessions" ] || while IFS= read -r -d '' file; do files+=("$file"); done < <(find "$codir/sessions" -type f -print0 | LC_ALL=C sort -z)
  for name in last-thread-id check-runs.jsonl; do [ ! -f "$codir/$name" ] || files+=("$codir/$name"); done

  local entries=() file rel hash path_hash
  for file in "${files[@]}"; do
    rel=${file#"$codir"/}
    hash=$(digest "$file")
    path_hash=$(printf '%s' "$rel" | hash_stream)
    mkdir -p "$tree/chunks/$path_hash"
    local chunks=() chunk
    if [ "$(bytes "$file")" -gt 0 ]; then
      split -b "$chunk_bytes" -d -a 6 "$file" "$tree/chunks/$path_hash/"
      while IFS= read -r chunk; do
        chunks+=("$(printf '{"path":"%s","size":%s,"sha256":"%s"}' "chunks/$path_hash/$(basename "$chunk")" "$(bytes "$chunk")" "$(digest "$chunk")")")
      done < <(find "$tree/chunks/$path_hash" -type f | LC_ALL=C sort)
    fi
    entries+=("$(printf '{"path":%s,"size":%s,"sha256":"%s","chunks":[%s]}' \
      "$(printf '%s' "$rel" | jq -R .)" "$(bytes "$file")" "$hash" "$(IFS=,; printf '%s' "${chunks[*]:-}")")")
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

# Fetch the exact ref into a fresh work tree; leaves $work with FETCH_HEAD when it exists.
# Returns 0 when found, 3 when the ref does not exist, and 1 on any other failure.
prepare() {
  local work=$1 ref=$2 status
  git_ref init -q "$work"
  git_ref -C "$work" config core.autocrlf false
  git_ref -C "$work" remote add origin "$remote"
  set +e
  # An explicit source and destination refspec cannot match a branch that merely shares the suffix.
  git_ref -C "$work" fetch -q --depth 1 origin "+$ref:refs/session-ref/tip" 2>/dev/null
  status=$?
  set -e
  [ "$status" = 0 ] && return 0
  set +e
  git_ref -C "$work" ls-remote --exit-code "$remote" "$ref" >/dev/null 2>&1
  status=$?
  set -e
  [ "$status" = 2 ] && return 3
  return 1
}

checkout_tree() {
  local work=$1 base=$2
  git_ref -C "$work" checkout -q --detach "$base" 2>/dev/null || git_ref -C "$work" checkout -q --orphan session "$base" 2>/dev/null || git_ref -C "$work" checkout -q --orphan session
  find "$work" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
}

restore_files() {
  local work=$1 dest=$2 manifest=$work/manifest.json
  local entries entry path hash size chunk chunk_size chunk_hash actual temporary
  jq -e '.version == 1 and (.files | type == "array")' "$manifest" >/dev/null \
    || { echo "::error::Unsupported session snapshot manifest"; return 1; }
  entries=$(jq -c '.files[]' "$manifest") || { echo "::error::Unreadable session snapshot manifest"; return 1; }
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    path=$(jq -r .path <<<"$entry") || return 1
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
    mkdir -p "$dest/$(dirname "$path")"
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
  echo "Restored $ref into $dest"
}

save() {
  local key=$1 ref tree work attempt expected candidate tip rc
  ref=$(ref_for "$key"); work=$(tmpdir); tree=$work/tree; mkdir -p "$tree"
  cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
  build_tree "$CODEX_HOME" "$tree"
  # The snapshot belongs to the state this run restored. Never replace a newer ref with older state.
  expected=${SESSION_REF_BASE:-}
  candidate=""
  for attempt in 1 2 3 4 5; do
    rm -rf "$work/repo"; mkdir -p "$work/repo"
    if prepare "$work/repo" "$ref"; then rc=0; else rc=$?; fi
    [ "$rc" = 3 ] || [ "$rc" = 0 ] || return "$rc"
    if [ "$rc" = 3 ]; then
      [ -z "$expected" ] || { echo "::warning::The session ref disappeared after it was restored; keeping the saved snapshot."; emit "saved=false"; return 0; }
      checkout_tree "$work/repo" ""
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
      checkout_tree "$work/repo" FETCH_HEAD
    fi
    cp -R "$tree"/. "$work/repo"/
    git_ref -C "$work/repo" add -A
    if git_ref -C "$work/repo" diff --cached --quiet; then
      candidate=$(git_ref -C "$work/repo" rev-parse HEAD)
      emit "saved=true" "commit=$candidate" "ref=$ref"; echo "Session snapshot already at $candidate"; return 0
    fi
    git_ref -C "$work/repo" -c user.name=muspi-merol-review -c user.email=review@promplate.dev \
      commit -q -m "session snapshot ${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
    candidate=$(git_ref -C "$work/repo" rev-parse HEAD)
    if git_ref -C "$work/repo" push -q origin "HEAD:$ref"; then
      emit "saved=true" "commit=$candidate" "ref=$ref"; echo "Saved $ref at $candidate"; return 0
    fi
    echo "::notice::Retrying session snapshot push after a transient failure."
  done
  echo "::error::Could not append the session snapshot to $ref"
  return 1
}

find_ref() {
  local key=$1 ref sha status
  ref=$(ref_for "$key")
  set +e
  # Filter to the exact ref: ls-remote matches patterns by suffix.
  sha=$(git_ref ls-remote --exit-code "$remote" "$ref" 2>/dev/null | awk -v want="$ref" '$2 == want { print $1 }')
  status=$?
  set -e
  case $status in
    0) [ -z "$sha" ] || emit "ref=$ref" "commit=$sha" ;;
    2) ;;
    *) echo "::error::Could not query the session ref $ref" >&2; return 1 ;;
  esac
}

case ${1:?usage: session-ref.sh find|restore|save <session-key> [dir]} in
  find) find_ref "$2" ;;
  restore) restore "$2" "$3" ;;
  save) save "$2" ;;
  *) echo "usage: session-ref.sh find|restore|save <session-key> [dir]" >&2; exit 64 ;;
esac
