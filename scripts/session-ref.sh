#!/usr/bin/env bash
# Store session snapshots under refs/<prefix>/<hash> so they never consume Actions artifact storage.
# Each changed snapshot appends a commit containing the complete session.
# Usage: session-ref.sh find <session-key> | restore <session-key> <dir> [commit] | save <session-key>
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
encryption=$(jq -nr --arg value "${ENCRYPT_SNAPSHOTS-false}" '$value | gsub("^\\s+|\\s+$"; "") | ascii_downcase')
case "$encryption" in true|false) ;; *) echo "::error::encrypt-snapshots must be true or false" >&2; exit 1 ;; esac
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)

if [ -n "${GITHUB_REPOSITORY:-}" ]; then
  remote=https://github.com/$GITHUB_REPOSITORY.git
else
  remote=${SESSION_REF_REMOTE:?Set the snapshot remote for local runs}
fi
hash_stream() {
  if command -v sha256sum >/dev/null; then sha256sum | cut -d' ' -f1
  else shasum -a 256 | cut -d' ' -f1
  fi
}
key_hash() { printf '%s\0%s' "$MODEL_NAME" "$1" | hash_stream; }
ref_for() { printf 'refs/%s/%s' "$SESSION_REF_PREFIX" "$(key_hash "$1")"; }

git_ref() {
  # gh reads the renewed installation token from GH_CONFIG_DIR on each request.
  # Snapshot commits are machine-written, so a runner's signing or hook config must never abort them.
  GH_TOKEN= GITHUB_TOKEN= GIT_TERMINAL_PROMPT=0 command git \
    -c credential.https://github.com.helper= -c 'credential.https://github.com.helper=!gh auth git-credential' \
    -c gc.auto=0 -c maintenance.auto=false -c commit.gpgSign=false -c core.hooksPath=/dev/null "$@"
}

# ls-remote and fetch only read, so replaying one cannot corrupt a snapshot.
retry_read() {
  local attempt out
  for attempt in 1 2 3 4; do
    if out=$(git_ref "$@"); then printf '%s\n' "$out"; return 0; fi
    [ "$attempt" = 4 ] || { echo "::notice::Retrying a session snapshot read after a transient failure." >&2; sleep $((attempt * 2)); }
  done
  return 1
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
  if [ -e "$codir/sessions" ] || [ -L "$codir/sessions" ]; then
    [ -d "$codir/sessions" ] && [ ! -L "$codir/sessions" ] || { echo "::error::Expected a directory at sessions" >&2; return 1; }
    find "$codir/sessions" ! -type d -print0 | LC_ALL=C sort -z > "$work/files"
    while IFS= read -r -d '' file; do files+=("$file"); done < "$work/files"
  fi
  for name in last-thread-id check-runs.jsonl; do [ -e "$codir/$name" ] || [ -L "$codir/$name" ] && files+=("$codir/$name"); done

  [ "${#files[@]}" -gt 0 ] || { echo "::error::No session files to save"; return 1; }
  local entries=() rel hash path_hash size count limit=104857600
  # Encryption needs headroom for its compression framing, nonce and authentication tag.
  [ "$encryption" != true ] || limit=16777216
  for file in "${files[@]}"; do
    rel=${file#"$codir"/}
    # A snapshot holds only the regular files Codex keeps. Storing a link would publish its target's
    # bytes beside the conversation, and dropping one would lose history without a trace.
    if [ ! -f "$file" ] || [ -L "$file" ]; then
      # A path can contain line breaks. Keep it inside one Actions annotation.
      rel=${rel//%/%25}; rel=${rel//$'\r'/%0D}; rel=${rel//$'\n'/%0A}
      printf '::error::Refusing to snapshot a linked or special session file: %s\n' "$rel" >&2
      return 1
    fi
    path_hash=$(printf '%s' "$rel" | hash_stream)
    mkdir -p "$tree/chunks/$path_hash"
    # Sessions are append-only JSONL, so each line becomes its own blob; other files stay whole.
    if [ -s "$file" ]; then
      case "$rel" in
        *.jsonl) split -l 1 -d -a 8 "$file" "$tree/chunks/$path_hash/" ;;
        *) cat "$file" > "$tree/chunks/$path_hash/00000000" ;;
      esac
    fi
    # GitHub rejects blobs over 100 MiB. Keep each oversized record's pieces together in tree order.
    find "$tree/chunks/$path_hash" -type f -size +"${limit}"c -exec sh -ec '
      for chunk do
        split -b 16777216 -d -a 8 "$chunk" "$chunk-"
        rm "$chunk"
      done
    ' sh {} +
    # Derive the manifest from the captured blobs even if the source changed during the save.
    count=$(find "$tree/chunks/$path_hash" -maxdepth 1 -type f | wc -l | tr -d ' ')
    if [ "$count" -gt 0 ]; then
      size=$(find "$tree/chunks/$path_hash" -maxdepth 1 -type f -exec cat {} + | wc -c | tr -d ' ')
      hash=$(find "$tree/chunks/$path_hash" -maxdepth 1 -type f -print0 | LC_ALL=C sort -z | xargs -0 cat | hash_stream)
    else
      size=0; hash=$(hash_stream < /dev/null)
    fi
    entries+=("$(printf '{"path":%s,"size":%s,"sha256":"%s"}' \
      "$(printf '%s' "$rel" | jq -Rs .)" "$size" "$hash")")
  done
  {
    printf '{"version":2,"model":%s,"files":[' "$(printf '%s' "$MODEL_NAME" | jq -R .)"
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
  retry_read ls-remote "$remote" "$1" | awk -v want="$1" '$2 == want { print $1 }'
}

# Git can inherit URL rewrites and additional push destinations on a self-hosted runner.
require_snapshot_url() {
  local resolved
  resolved=$(git_ref "$@") || return 1
  [ "$resolved" = "$remote" ] || { echo "::error::Git resolved a different session snapshot destination" >&2; return 1; }
}

# Fetch by object ID so a concurrent ref change cannot substitute another commit.
prepare() {
  local work=$1 ref=$2 tip=${3:-} cache
  unset GIT_OBJECT_DIRECTORY
  # Only restore can reuse find's exact commit. Every save attempt must observe the live ref for its lease.
  if [ -z "$tip" ]; then
    tip=$(lookup_tip "$ref") || return 1
  elif ! [[ "$tip" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
    echo "::error::Invalid session snapshot commit" >&2; return 1
  fi
  git_ref init -q --template= "$work" || return 1
  git_ref -C "$work" config core.autocrlf false || return 1
  git_ref -C "$work" remote add origin "$remote" || return 1
  require_snapshot_url -C "$work" remote get-url --all origin || return 1
  if [ -n "${SESSION_REF_CACHE:-}" ]; then
    # Only immutable objects are shared. Ref, shallow boundary, index and worktree
    # remain private to this operation; this directory is never restored into CODEX_HOME.
    cache=$SESSION_REF_CACHE/$(printf '%s\0%s' "$remote" "$ref" | hash_stream)/objects
    if mkdir -p "$cache/info" "$cache/pack" && [ -w "$cache" ]; then
      GIT_OBJECT_DIRECTORY=$(cd "$cache" && pwd); export GIT_OBJECT_DIRECTORY
    else
      echo "::warning::Session object cache is unavailable; using a temporary object database." >&2
    fi
  fi
  [ -n "$tip" ] || return 3
  if [ -n "${GIT_OBJECT_DIRECTORY:-}" ] && git_ref -C "$work" cat-file -e "$tip^{commit}" 2>/dev/null; then
    # Cached fetches were shallow too. Do not require their unneeded parent history.
    printf '%s\n' "$tip" > "$work/.git/shallow"
    if git_ref -C "$work" rev-list --objects --missing=error "$tip" >/dev/null 2>&1; then
      printf '%s\n' "$tip" > "$work/.git/FETCH_HEAD"
      return 0
    fi
    # A partial cache is only a performance hint, never evidence of a missing ref.
    echo "::notice::Session object cache is incomplete; fetching into a temporary object database."
    unset GIT_OBJECT_DIRECTORY
    rm "$work/.git/shallow"
  fi
  retry_read -C "$work" fetch -q --no-tags --depth 1 origin "$tip" || return 1
}

export_tree() {
  local repo=$1 dest=$2
  mkdir -p "$dest"
  GIT_ATTR_NOSYSTEM=1 git_ref -C "$repo" -c core.attributesFile=/dev/null archive --format=tar FETCH_HEAD \
    | tar -xf - -C "$dest"
}

crypt_tree() {
  # Bun must not load a bunfig.toml from the checkout under review.
  (cd "$cleanup" && bun "$script_dir/session-ref-crypto.ts" "$@")
}

restore_files() {
  local work=$1 dest=$2 manifest=$work/manifest.json
  local entries entry path hash size path_hash actual
  jq -e '(.version == 1 or .version == 2) and (.files | type == "array")' "$manifest" >/dev/null \
    || { echo "::error::Unsupported session snapshot manifest"; return 1; }
  # Older manifests listed their chunks; both layouts use numbered blobs in the path's directory.
  entries=$(jq -c '.files[]' "$manifest") || { echo "::error::Unreadable session snapshot manifest"; return 1; }
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    { IFS= read -r -d '' path && IFS= read -r -d '' hash && IFS= read -r -d '' size; } \
      < <(jq -j '.path, "\u0000", .sha256, "\u0000", .size, "\u0000"' <<<"$entry") || return 1
    # A snapshot may only restore the files Codex itself keeps; config, auth and hooks must not come from it.
    case "$path" in
      sessions/*|last-thread-id|check-runs.jsonl) ;;
      *) echo "::error::Unsafe session snapshot path: $path"; return 1 ;;
    esac
    case "$path" in
      ""|/*|..|../*|*/../*|*/..) echo "::error::Unsafe session snapshot path: $path"; return 1 ;;
    esac
    [[ "$size" =~ ^[0-9]+$ ]] || { echo "::error::Malformed session snapshot manifest entry"; return 1; }
    path_hash=$(printf '%s' "$path" | hash_stream)
    [[ "$path" != */* ]] || mkdir -p "$dest/${path%/*}"
    # Archive order is Git tree order, so the zero-padded chunk names concatenate back in line order.
    if [ "$size" -gt 0 ]; then
      GIT_ATTR_NOSYSTEM=1 git_ref -C "$work" -c core.attributesFile=/dev/null archive --format=tar FETCH_HEAD "chunks/$path_hash" \
        | tar -xO -f - > "$dest/$path" || { echo "::error::Missing session snapshot chunks for $path"; return 1; }
    else
      : > "$dest/$path"
    fi
    [ "$(bytes "$dest/$path")" = "$size" ] || { echo "::error::Session snapshot size mismatch for $path"; return 1; }
    actual=$(digest "$dest/$path")
    [ "$actual" = "$hash" ] || { echo "::error::Session snapshot digest mismatch for $path"; return 1; }
  done <<< "$entries"
}

restore() {
  local key=$1 dest=$2 ref work rc staging
  ref=$(ref_for "$key"); work=$(tmpdir); cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
  if prepare "$work" "$ref" "${3:-}"; then rc=0; else rc=$?; fi
  if [ "$rc" = 3 ]; then echo "::error::The session ref $ref disappeared before it could be restored"; return 1; fi
  [ "$rc" = 0 ] || return "$rc"
  git_ref -C "$work" show FETCH_HEAD:manifest.json > "$work/manifest.json"
  # Verify the whole snapshot in a private tree; a partial restore must not leave receipts beside the session.
  staging=$work/restore; mkdir -p "$staging"
  if jq -e '.version == 3' "$work/manifest.json" >/dev/null; then
    export_tree "$work" "$work/encrypted"
    crypt_tree open "$work/encrypted" "$staging" "$(key_hash "$key")"
  else
    restore_files "$work" "$staging"
  fi
  [ -e "$staging/sessions" ] || [ -e "$staging/last-thread-id" ] || [ -e "$staging/check-runs.jsonl" ] \
    || { echo "::error::The session snapshot $ref is empty"; return 1; }
  mkdir -p "$dest"; cp -R "$staging"/. "$dest"/
  emit "ref=$ref" "commit=$(git_ref -C "$work" rev-parse FETCH_HEAD)"
  echo "Restored $ref into $dest"
}

# Stage the fetched snapshot's tree as the seal base when it is an encrypted snapshot.
encrypted_base() {
  git_ref -C "$1" show FETCH_HEAD:manifest.json | jq -e '.version == 3' >/dev/null 2>&1 || return 1
  export_tree "$1" "$2"
}

save() {
  local key=$1 ref tree work attempt expected candidate tip seed seed_tip base_hash rc sealed=false base=()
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
      if [ -n "$expected" ]; then
        # Use an absent-ref lease so a writer that recreated the ref first keeps its snapshot.
        echo "::notice::The session ref $ref disappeared after it was restored; saving a fresh one."
        expected=""
      fi
      # A fork's first snapshot continues the snapshot it forked from, so the child ref's history
      # reaches the parent's commits and both refs keep their shared chunks as one object each.
      # Seed from the commit the fork restored: the parent may have advanced since, and the child
      # carries the older state.
      if [ -n "${FORK_KEY:-}" ]; then
        seed=$(ref_for "$FORK_KEY")
        seed_tip=${FORK_COMMIT:-}
        [ -n "$seed_tip" ] || seed_tip=$(lookup_tip "$seed") || seed_tip=""
        if [ -n "$seed_tip" ] && retry_read -C "$work/repo" fetch -q --no-tags --depth 1 origin "$seed_tip"; then
          git_ref -C "$work/repo" update-ref HEAD "$seed_tip"
          # The fork keeps its source's chunk identity, so the ciphertext it inherited stays
          # reusable instead of being re-encrypted under a fresh nonce.
          if [ "$encryption" = true ] && [ "${#base[@]}" -eq 0 ] && encrypted_base "$work/repo" "$work/base-encrypted"; then
            base=("$work/base-encrypted"); base_hash=$(key_hash "$FORK_KEY")
          fi
        else
          echo "::notice::The session to fork from has no snapshot to continue; saving a root snapshot."
        fi
      fi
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
    if [ "$encryption" = true ] && [ "$sealed" = false ]; then
      if [ "$rc" = 0 ] && encrypted_base "$work/repo" "$work/base-encrypted"; then
        base=("$work/base-encrypted")
      fi
      crypt_tree seal "$tree" "$work/sealed" "$(key_hash "$key")" ${base[@]+"${base[@]}"} ${base_hash:+"$base_hash"}
      tree=$work/sealed; sealed=true
    fi
    cp -R "$tree"/. "$work/repo"/
    # Stage all snapshot bytes, including paths global ignore rules or clean filters would change.
    GIT_ATTR_NOSYSTEM=1 git_ref -C "$work/repo" -c core.attributesFile=/dev/null add --force --all
    if git_ref -C "$work/repo" diff --cached --quiet; then
      candidate=$(git_ref -C "$work/repo" rev-parse HEAD)
      # A seeded fork can match its source snapshot exactly, and then the child ref still has to be
      # created before the snapshot counts as saved.
      if [ "$rc" = 3 ]; then
        git_ref -C "$work/repo" update-ref "$ref" "$candidate"
        require_snapshot_url -C "$work/repo" remote get-url --push --all origin || return 1
        if git_ref -C "$work/repo" push -q --force-with-lease="$ref:$expected" origin "refs/$SESSION_REF_PREFIX/*:refs/$SESSION_REF_PREFIX/*"; then
          emit "saved=true" "commit=$candidate" "ref=$ref"; echo "Saved $ref at $candidate"; return 0
        fi
        echo "::notice::Retrying session snapshot push after a transient failure."
        continue
      fi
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
  restore) restore "$2" "$3" "${4:-}" ;;
  save) save "$2" ;;
  *) echo "usage: session-ref.sh find|restore|save <session-key> [dir]" >&2; exit 64 ;;
esac
