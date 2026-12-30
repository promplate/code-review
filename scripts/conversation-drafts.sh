#!/usr/bin/env bash
# Failed requests share their session with later messages. Only a checkpoint for the original request can release its drafts.
set -eo pipefail
if [ "$REVIEW_HOSTED" = true ]; then
  request=${REVIEW_REQUEST_ID:-${ACTIVITY_ID:?Missing activity ID}}
else
  # Actions preserves the workflow run ID across attempts.
  request=${GITHUB_RUN_ID:?Missing workflow run ID}
fi
digest() {
  if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi
}
key=$(printf '%s' "$request" | digest | cut -d' ' -f1)
held="$CODEX_HOME/sessions/.github-unfinished-drafts-$key"
opened="$RUNNER_TEMP/forked-prs"
case "$1" in
  stage)
    [ ! -s "$opened" ] || cat "$opened" >> "$held"
    ;;
  checkpoint)
    [ -s "$held" ] || exit 0
    # Recovered drafts need proof of this attempt's snapshot too, even if this attempt opened no new PR.
    sort -u "$held" > "$opened"
    pending="$CODEX_HOME/sessions/.github-pending-drafts"
    # A retry can see the same draft in both files if a previous checkpoint stopped before removing the hold.
    next=$(mktemp "$pending.XXXXXX")
    trap 'rm -f -- "$next"' EXIT
    inputs=("$opened")
    if [ -f "$pending" ]; then inputs+=("$pending"); fi
    sort -u "${inputs[@]}" > "$next"
    mv -f -- "$next" "$pending"
    rm -f -- "$held"
    ;;
  *) exit 1 ;;
esac
