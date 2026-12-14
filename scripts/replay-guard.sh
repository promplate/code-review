#!/usr/bin/env bash
set -euo pipefail
cursor=$RUNNER_TEMP/sse-replay.cursor ready=$RUNNER_TEMP/sse-replay.ready gap=$RUNNER_TEMP/sse-replay.gap
if [ "${1:-}" = --stop ] && [ -s "$cursor" ]; then
  # Wait before scanning, so a backlog that arrives during Stop can still reach the model as real events.
  deadline=$((SECONDS + ${REVIEW_REPLAY_STOP_TIMEOUT:-15}))
  while [ ! -s "$ready" ] && [ ! -s "$gap" ] && [ "$SECONDS" -lt "$deadline" ]; do sleep 1; done
  if [ ! -s "$ready" ] && [ ! -s "$gap" ]; then
    # Do not let a reconnect after this scan turn an incomplete turn into a publishable verdict.
    printf 'Replay did not finish before the final event scan.\n' > "$gap"
  fi
fi
if [ -s "$gap" ]; then printf '::error::Event replay was incomplete: %s\n' "$(cat "$gap")"; exit 1; fi
if [ -s "$cursor" ] && [ ! -s "$ready" ]; then
  echo '::error::The event subscription is still catching up; refusing to publish an incomplete result.'
  exit 1
fi
