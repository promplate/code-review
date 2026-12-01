#!/usr/bin/env bash
# Resolve where session snapshots live and expose the backend this run uses.
set -euo pipefail

type=${SESSION_DATA_STORAGE:-workflow-artifacts}
case "$type" in
  workflow-artifacts|git-refs|github-actions-cache) ;;
  *) echo "::error::Unknown session-data-storage: $type" >&2; exit 1 ;;
esac
prefix=${SESSION_DATA_STORAGE_PREFIX:-}
[ -n "$prefix" ] || case "$type" in
  workflow-artifacts) prefix=agent-session ;;
  git-refs) prefix=agent-sessions ;;
  *) prefix=code-review ;;
esac
# Fallback lookups must use the namespace where the previous backend saved the session.
key_prefix=code-review
artifact_prefix=agent-session
case "$type" in
  workflow-artifacts) artifact_prefix=$prefix ;;
  github-actions-cache) key_prefix=$prefix ;;
esac

# Match String.trim() in snapshot.ts independently of the runner's locale.
encryption=$(jq -nr --arg value "${ENCRYPT_SNAPSHOTS-false}" '
  "[\\p{Zs}\t-\r\u2028\u2029\uFEFF]" as $space |
  $value | gsub("\\A\($space)+|\($space)+\\z"; "") | ascii_downcase')
case "$encryption" in
  true)
    [ "$type" != github-actions-cache ] || { echo "::error::encrypt-snapshots is not supported with github-actions-cache" >&2; exit 1; } ;;
  false) ;;
  *) echo "::error::encrypt-snapshots must be true or false" >&2; exit 1 ;;
esac

case "$type" in
  workflow-artifacts|github-actions-cache)
    [[ "$prefix" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "::error::$type prefix must contain only letters, digits, dots, underscores or hyphens" >&2; exit 1; } ;;
  git-refs)
    case "$prefix" in
      ''|refs|refs/*|heads|heads/*|tags|tags/*|*'{'*|*'}'*) echo "::error::git-refs requires a plain ref prefix such as agent-sessions" >&2; exit 1 ;;
    esac
    git check-ref-format "refs/$prefix/snapshot" || { echo "::error::Invalid git-refs prefix: $prefix" >&2; exit 1; } ;;
esac
if [ "$type" = github-actions-cache ] || { [ "$type" = git-refs ] && [ "$encryption" = false ]; }; then
  bash "$(dirname "$0")/require-private-session-repo.sh"
fi
if [ "$type" = github-actions-cache ] && [[ ${GITHUB_REF:-} == refs/pull/*/merge ]]; then
  echo "::warning::github-actions-cache is scoped to this pull-request merge ref; other triggers for the same session will not see it." >&2
fi
printf 'type=%s\nprefix=%s\nkey_prefix=%s\nartifact_prefix=%s\nencryption=%s\n' "$type" "$prefix" "$key_prefix" "$artifact_prefix" "$encryption" >> "${GITHUB_OUTPUT:-/dev/stdout}"
