#!/usr/bin/env bash
# Parse the session-data-storage object and expose the backend this run uses.
set -euo pipefail

raw=${SESSION_DATA_STORAGE:-}
[ -n "$raw" ] || raw='{"type":"workflow-artifacts"}'
command -v jq >/dev/null || { echo "::error::jq is required"; exit 1; }
jq -e 'type == "object"' <<<"$raw" >/dev/null 2>&1 || { echo "::error::session-data-storage must be a JSON object"; exit 1; }

type=$(jq -r '.type // "workflow-artifacts"' <<<"$raw")
case "$type" in
  workflow-artifacts|artifacts|github-artifacts) type=workflow-artifacts ;;
  github-actions-cache|actions-cache|cache) type=github-actions-cache ;;
  git-refs) type=git-refs ;;
  *) echo "::error::Unknown session-data-storage type: $type" >&2; exit 1 ;;
esac
default_prefix() {
  case "$type" in
    workflow-artifacts) printf 'agent-session-' ;;
    git-refs) printf 'agent-sessions' ;;
    *) printf 'code-review' ;;
  esac
}
prefix=$(jq -r --arg default "$(default_prefix)" 'if .prefix != null then .prefix elif ."key-prefix" != null then ."key-prefix" else $default end' <<<"$raw")
key_prefix=$prefix

encryption=$(printf '%s' "${ENCRYPT_SNAPSHOTS:-false}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
case "$encryption" in
  true)
    [ "$type" = workflow-artifacts ] || { echo "::error::encrypt-snapshots is only supported with workflow-artifacts" >&2; exit 1; } ;;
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
if [ "$type" != workflow-artifacts ]; then
  bash "$(dirname "$0")/require-private-session-repo.sh"
fi
if [ "$type" = github-actions-cache ] && [ "${GITHUB_REF:-}" != "${GITHUB_REF#refs/pull/}" ]; then
  echo "::warning::github-actions-cache is scoped to this pull-request merge ref; other triggers for the same session will not see it." >&2
fi
{
  echo "type=$type"
  echo "prefix=$prefix"
  echo "key_prefix=$key_prefix"
} >> "${GITHUB_OUTPUT:-/dev/stdout}"
