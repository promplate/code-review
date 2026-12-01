#!/usr/bin/env bash
# Parse the session-data-storage object and expose the backend this run uses.
set -euo pipefail

raw=${SESSION_DATA_STORAGE:-}
[ -n "$raw" ] || raw='{"type":"workflow-artifacts"}'
command -v jq >/dev/null || { echo "::error::jq is required"; exit 1; }
# Step outputs are line-oriented. Validate the JSON strings before the shell reads them.
jq -se 'length == 1 and (.[0] | type == "object" and
  all(.type, .prefix, .["key-prefix"]; . == null or (type == "string" and all(explode[]; . >= 32 and . != 127))))' \
  <<<"$raw" >/dev/null || { echo "::error::session-data-storage must be one JSON object with single-line string options" >&2; exit 1; }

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
# Fallback lookups must use the namespace where the previous backend saved the session.
key_prefix=code-review
artifact_prefix=agent-session-
case "$type" in
  workflow-artifacts) artifact_prefix=$prefix ;;
  github-actions-cache) key_prefix=$prefix ;;
esac

encryption=$(jq -nr --arg value "${ENCRYPT_SNAPSHOTS-false}" '$value | gsub("^\\s+|\\s+$"; "") | ascii_downcase')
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
if [ "$type" = github-actions-cache ] && [[ ${GITHUB_REF:-} == refs/pull/*/merge ]]; then
  echo "::warning::github-actions-cache is scoped to this pull-request merge ref; other triggers for the same session will not see it." >&2
fi
printf 'type=%s\nprefix=%s\nkey_prefix=%s\nartifact_prefix=%s\n' "$type" "$prefix" "$key_prefix" "$artifact_prefix" >> "${GITHUB_OUTPUT:-/dev/stdout}"
