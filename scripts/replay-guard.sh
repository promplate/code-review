#!/usr/bin/env bash
set -euo pipefail
cursor=$RUNNER_TEMP/sse-replay.cursor ready=$RUNNER_TEMP/sse-replay.ready gap=$RUNNER_TEMP/sse-replay.gap
# The parser briefly truncates the cursor each time it advances.
if [ "${1:-}" = --stop ] && [ -e "$cursor" ]; then
  # Wait before scanning, so a backlog that arrives during Stop can still reach the model as real events.
  deadline=$((SECONDS + ${REVIEW_REPLAY_STOP_TIMEOUT:-15}))
  while [ ! -s "$ready" ] && [ ! -s "$gap" ] && [ "$SECONDS" -lt "$deadline" ]; do sleep 1; done
fi
if [ -s "$gap" ]; then
  # A 410 says exactly what was lost: a replay window the broker no longer retains. That is only fatal
  # if the review's basis could have moved inside it. Reconcile with GitHub — if the PR head is still
  # the commit under review, no push hid in the gap, so the verdict still describes current code and
  # the checks below (which exist to catch a stale basis) are satisfied. Anything unverifiable — a moved
  # head, a failed lookup, a non-PR review with no head to compare — stays fail-closed.
  if [ -n "${PR_NUMBER:-}" ] && [ -n "${HEAD_SHA:-}" ] &&
     [ "$(gh api "repos/${GITHUB_REPOSITORY:?}/pulls/$PR_NUMBER" --jq .head.sha 2>/dev/null)" = "$HEAD_SHA" ]; then
    printf '::warning::Event replay was incomplete (%s), but the PR head still matches the reviewed commit; publishing anyway.\n' "$(cat "$gap")"
    exit 0
  fi
  printf '::error::Event replay was incomplete: %s\n' "$(cat "$gap")"
  exit 1
fi
if [ -e "$cursor" ] && [ ! -s "$ready" ]; then
  # Every skipped Stop scan must block publication even if the subscriber reconnects later.
  if [ "${1:-}" = --stop ]; then printf 'Replay did not finish before the final event scan.\n' > "$gap"; fi
  echo '::error::The event subscription is still catching up; refusing to publish an incomplete result.'
  exit 1
fi
if [ "${1:-}" != --stop ] && [ -e "$cursor" ] && ! cmp -s "$ready" "$RUNNER_TEMP/sse-replay.scanned"; then
  echo '::error::The replay connection has not been checked by a quiet Stop scan; refusing to publish an incomplete result.'
  exit 1
fi
