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
  GH_TOKEN='' GITHUB_TOKEN='' GIT_TERMINAL_PROMPT=0 command git \
    -c credential.https://github.com.helper= -c 'credential.https://github.com.helper=!gh auth git-credential' \
    -c http.https://github.com/.proactiveAuth=basic \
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

emit() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$@" >> "$GITHUB_OUTPUT"; else printf '%s\n' "$@"; fi
}

tmpdir() { mktemp -d "${TMPDIR:-/tmp}/session-ref.XXXXXX"; }
cleanup=""

# Keep the NUL-delimited file list outside the tree that Git will publish.
list_files() {
  local codir=$1 work=$2 LC_ALL=C
  local files=() file name
  if [ -e "$codir/sessions" ] || [ -L "$codir/sessions" ]; then
    [ -d "$codir/sessions" ] && [ ! -L "$codir/sessions" ] || { echo "::error::Expected a directory at sessions" >&2; return 1; }
    find "$codir/sessions" ! -type d -print0 | LC_ALL=C sort -z > "$work/files"
    while IFS= read -r -d '' file; do files+=("$file"); done < "$work/files"
  fi
  for name in last-thread-id check-runs.jsonl; do [ -e "$codir/$name" ] || [ -L "$codir/$name" ] && files+=("$codir/$name"); done

  [ "${#files[@]}" -gt 0 ] || { echo "::error::No session files to save" >&2; return 1; }
  local rel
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
    printf '%s\0' "$rel"
  done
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

init_repo() {
  local work=$1 ref=$2 cache
  git_ref init -q --template= "$work" || return 1
  git_ref -C "$work" config core.autocrlf false || return 1
  # A few chunks can hold many MiB. Keep their incoming pack to avoid recompressing them as loose objects.
  git_ref -C "$work" config fetch.unpackLimit 1 || return 1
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
}

prepare() {
  local mode=$1 work=$2 ref=$3 tip=${4:-} visibility="" status=0
  unset GIT_OBJECT_DIRECTORY
  # Only restore can reuse find's exact commit. Every save attempt must observe the live ref for its lease.
  if [ -z "$tip" ]; then
    # ls-remote reads only the ref. Both checks must finish before we fetch or stage any snapshot bytes.
    if [ "$mode" = save ] && [ "$encryption" = false ] && [ -n "${GITHUB_REPOSITORY:-}" ]; then
      bash "$script_dir/require-private-session-repo.sh" &
      visibility=$!
    fi
    tip=$(lookup_tip "$ref") || status=$?
    if [ -n "$visibility" ]; then wait "$visibility" || return 1; fi
    [ "$status" = 0 ] || return 1
  elif ! [[ "$tip" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
    echo "::error::Invalid session snapshot commit" >&2; return 1
  fi
  init_repo "$work" "$ref" || return 1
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
  local work=$1
  # Keep Git tree order and stream the raw blobs for every file through a single batch.
  # Git before 2.36 lacks ls-tree --format. Preserve the entire path after the tab for validation.
  git_ref -C "$work" ls-tree -r FETCH_HEAD -- chunks \
    | LC_ALL=C awk '{ print $3, $1, substr($0, index($0, "\t") + 1) }' \
    | git_ref -C "$work" cat-file --batch='%(rest) %(objecttype) %(objectsize)' --buffer \
    | (cd "$work" && bun "$script_dir/session-ref-restore.ts")
}

restore() {
  local key=$1 dest=$2 ref work rc staging commit digest
  ref=$(ref_for "$key"); work=$(tmpdir); cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
  if prepare restore "$work" "$ref" "${3:-}"; then rc=0; else rc=$?; fi
  if [ "$rc" = 3 ]; then echo "::error::The session ref $ref disappeared before it could be restored"; return 1; fi
  [ "$rc" = 0 ] || return "$rc"
  git_ref -C "$work" show FETCH_HEAD:manifest.json > "$work/manifest.json"
  # Verify the whole snapshot in a private tree; a partial restore must not leave receipts beside the session.
  staging=$work/restore; mkdir -p "$staging"
  if jq -e '.version == 3' "$work/manifest.json" >/dev/null; then
    export_tree "$work" "$work/encrypted"
    crypt_tree open "$work/encrypted" "$staging" "$(key_hash "$key")"
  else
    restore_files "$work"
  fi
  [ -e "$staging/sessions" ] || [ -e "$staging/last-thread-id" ] || [ -e "$staging/check-runs.jsonl" ] \
    || { echo "::error::The session snapshot $ref is empty"; return 1; }
  # A fresh runner home can take ownership of the verified tree. Keep the merge behavior
  # for existing homes and systems without mv -T (which prevents nesting the tree).
  mkdir -p "$(dirname -- "$dest")"
  if [ -e "$dest" ] || [ -L "$dest" ] || ! mv -T -- "$staging" "$dest" 2>/dev/null; then
    mkdir -p "$dest"; cp -R "$staging"/. "$dest"/
  fi
  commit=$(git_ref -C "$work" rev-parse FETCH_HEAD)
  # Only a completed restore can vouch for the decoded bytes. Keep the digest outside the mutable job cache.
  if [ -s "$work/prefixes" ] && digest=$(hash_stream < "$work/prefixes") && mv "$work/prefixes" "$GIT_OBJECT_DIRECTORY/../prefixes-$digest"; then
    emit "prefixes=$commit-$digest"
  fi
  emit "ref=$ref" "commit=$commit"
  echo "Restored $ref into $dest"
}

# Stage the fetched snapshot's tree as the seal base when it is an encrypted snapshot.
encrypted_base() {
  git_ref -C "$1" show FETCH_HEAD:manifest.json | jq -e '.version == 3' >/dev/null 2>&1 || return 1
  export_tree "$1" "$2"
}

save() {
  local key=$1 ref tree work attempt expected candidate tip seed seed_tip rc built=false base=()
  # Bun runs outside the checkout, even when a local caller supplies a relative home.
  [[ "${CODEX_HOME:?}" = /* ]] || CODEX_HOME="$PWD/$CODEX_HOME"
  ref=$(ref_for "$key"); work=$(tmpdir); tree=$work/tree; mkdir -p "$tree"
  cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
  # The snapshot belongs to the state this run restored. Never replace a newer ref with older state.
  expected=${SESSION_REF_BASE:-}
  candidate=""
  for attempt in 1 2 3 4 5; do
    rm -rf "$work/repo"; mkdir -p "$work/repo"
    if prepare save "$work/repo" "$ref"; then rc=0; else rc=$?; fi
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
    # Use the exact parent selected above, including a fork's seed. Retry pushes with the same captured bytes.
    if [ "$built" = false ]; then
      list_files "$CODEX_HOME" "$work" > "$work/paths"
      if git_ref -C "$work/repo" rev-parse --verify --quiet HEAD >/dev/null; then
        if [ "$encryption" = false ]; then
          git_ref -C "$work/repo" ls-tree -rl HEAD -- chunks > "$work/previous"
          if [ "$rc" != 0 ] || [[ ${SESSION_REF_PREFIXES:-} != "$tip"-* ]]; then unset SESSION_REF_PREFIXES; fi
        elif encrypted_base "$work/repo" "$work/base-encrypted"; then
          base=(base-encrypted)
          # A seeded fork keeps its source's chunk identity so it can reuse the inherited ciphertext.
          if [ "$rc" = 3 ]; then base+=("$(key_hash "$FORK_KEY")"); fi
        fi
      fi
      (cd "$work" && bun "$script_dir/session-ref-chunks.ts" "$encryption" "$(key_hash "$key")" ${base[@]+"${base[@]}"})
      built=true
    fi
    # Link only our immutable capture into this attempt's fresh repository, never the live home.
    if ! cp -Rl "$tree"/. "$work/repo"/ 2>/dev/null; then
      # A failed link attempt may already have populated part of the repository.
      rm -rf "$work/repo/chunks" "$work/repo/manifest.json" "$work/repo/manifest.bin"
      cp -R "$tree"/. "$work/repo"/
    fi
    # Stage all snapshot bytes, including paths global ignore rules or clean filters would change.
    GIT_ATTR_NOSYSTEM=1 git_ref -C "$work/repo" -c core.attributesFile=/dev/null add --force --all
    if [ -s "$work/reused" ]; then git_ref -C "$work/repo" update-index --index-info < "$work/reused"; fi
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

prefetch_tip() {
  local work=$1 ref=$2 error
  # Even a full ref can resolve to a prefixed name or refs/remotes/<ref>/HEAD. Exclude both before Git requests their objects.
  if error=$(LC_ALL=C git_ref -C "$work" fetch -q --no-tags --depth 1 --refmap='refs/*:refs/session/*' origin "$ref" "^*/$ref" "^refs/remotes/$ref/HEAD" 2>&1); then
    git_ref -C "$work" show-ref --verify --hash "refs/session/${ref#refs/}" 2>/dev/null
  else
    # Only Git's exact missing-ref diagnostic is a clean miss. Recheck all other failures with ls-remote.
    [[ $? == 128 && "$error" == "fatal: couldn't find remote ref $ref" ]]
  fi
}

find_ref() {
  local ref sha work
  ref=$(ref_for "$1")
  if [ -n "${SESSION_REF_CACHE:-}" ]; then
    work=$(tmpdir); cleanup=$work; trap 'rm -rf "$cleanup"' EXIT
    init_repo "$work" "$ref"
  fi
  if [ -z "${GIT_OBJECT_DIRECTORY:-}" ] || ! sha=$(prefetch_tip "$work" "$ref"); then
    sha=$(lookup_tip "$ref") || { echo "::error::Could not query the session ref $ref" >&2; return 1; }
  fi
  [ -z "$sha" ] || emit "ref=$ref" "commit=$sha"
}

case ${1:?usage: session-ref.sh find|restore|save <session-key> [dir]} in
  find) find_ref "$2" ;;
  restore) restore "$2" "$3" "${4:-}" ;;
  save) save "$2" ;;
  *) echo "usage: session-ref.sh find|restore|save <session-key> [dir]" >&2; exit 64 ;;
esac
