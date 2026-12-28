#!/usr/bin/env bash
set -euo pipefail
curl_pid= parser_pid= sleep_pid= warned= pipe_dir= retry_delay=1 connection=0 short_streams=0
response_file=$RUNNER_TEMP/sse-response
cursor_file=$RUNNER_TEMP/sse-replay.cursor ready_file=$RUNNER_TEMP/sse-replay.ready gap_file=$RUNNER_TEMP/sse-replay.gap
initial=$RUNNER_TEMP/sse-replay.initial
if [ "${1:-}" = --prepare ]; then
  # Snapshot before reading GitHub state. Taking a new snapshot after a failed GET would skip events in the outage.
  rm -f -- "$initial"
  [ -n "${EVENTS_URL:-}" ] || exit 0
  # curl --retry misses TLS failures and empty replies. Even a successful HEAD can end mid-header.
  for attempt in 1 2; do
    # Append text so awk cannot mistake a lone CR at EOF for a complete blank line.
    probe=$(curl --head -s --max-time 3 --suppress-connect-headers --write-out 'end\n' "$EVENTS_URL" | awk '
      /^HTTP\// { status = $2; baseline = ""; complete = deferred = 0; next }
      /^\r?$/ { complete = 1; next }
      /^[ \t]/ { baseline = ""; next }
      tolower($0) ~ /^retry-after:/ && $0 !~ /^[^:]*:[ \t]*0*[01][ \t]*\r?$/ { deferred = 1 }
      tolower($0) ~ /^x-review-replay-cursor:/ { baseline = $0; sub(/^[^:]*:[ \t]*/, "", baseline); sub(/[ \t\r]*$/, "", baseline) }
      END {
        if (!complete || status ~ /^1/) print "incomplete headers"
        else if (status == 200 && baseline ~ /^r1:[0-9a-f-]+:(0|[1-9][0-9]*)$/) print baseline
        else if (status ~ /^(408|429|500|502|503|504|522|524)$/) print "HTTP " status (deferred ? " (Retry-After)" : "")
      }
    ') || probe="curl $?"
    case "$probe" in
      r1:*) printf '%s\n' "$probe" > "$initial"; exit 0 ;;
      "") exit 0 ;; # Legacy brokers may not implement HEAD.
      *Retry-After*) break ;;
    esac
    if [ "$attempt" = 1 ]; then sleep 1; fi
  done
  printf '::warning::SSE cursor probe failed (%s). Events before the first subscription may be missed.\n' "$probe" >&2
  exit 0
fi
rm -f -- "$cursor_file" "$ready_file" "$gap_file" "$RUNNER_TEMP/sse-replay.scanned"
if [ -s "$initial" ]; then mv -- "$initial" "$cursor_file"; fi
cleanup() {
  status=$?
  trap - EXIT
  for pid in "$curl_pid" "$parser_pid" "$sleep_pid"; do
    [ -z "$pid" ] || { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
  done
  rm -f -- "$response_file" "$ready_file"
  [ -z "$pipe_dir" ] || { rm -f "$pipe_dir/stream" "$pipe_dir/reconnect"; rmdir "$pipe_dir"; }
  if [ "$status" != 0 ] && [ "$status" != 130 ] && [ "$status" != 143 ]; then
    if [ -s "$cursor_file" ] || [ -s "$gap_file" ]; then
      [ -s "$gap_file" ] || printf 'The replay subscriber stopped before it could recover.\n' > "$gap_file"
      printf ': review-replay-gap\n\n' >> "$RUNNER_TEMP/sse.jsonl"
    else
      recovery subscription_failed "$status" >> "$RUNNER_TEMP/sse.jsonl"
    fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pipe_dir=$(mktemp -d "$RUNNER_TEMP/sse.XXXXXX")
mkfifo "$pipe_dir/stream"
recovery() {
  jq -nr -f "$GITHUB_ACTION_PATH/scripts/sse-frame.jq" --arg event subscription_recovery --argjson writer false --arg id "" \
    --arg delivery "subscription:$GITHUB_RUN_ID:${GITHUB_RUN_ATTEMPT:-1}:$connection:$1" \
    --arg body "$(jq -cn --arg reason "$1" --arg status "${2:-}" '{reason: $reason, status: $status}')"
}
while true; do
  : > "$response_file"
  : > "$pipe_dir/reconnect"
  requested=
  [ ! -s "$cursor_file" ] || requested=$(cat "$cursor_file")
  headers=()
  if [ -n "$requested" ]; then
    headers=(-H "Last-Event-ID: $requested")
  elif [ "$connection" != 0 ]; then
    # A legacy stream cannot cover the outage when it reconnects.
    recovery connection_restored > "$pipe_dir/reconnect"
  fi
  connection=$((connection + 1))
  started=$SECONDS
  # Separate children let cancellation interrupt wait and reap the entire subscription, including the frame parser.
  SSE_REQUESTED_CURSOR=$requested SSE_REPLAY_CONNECTION=$connection SSE_REPLAY_CURSOR_FILE=$cursor_file SSE_REPLAY_READY_FILE=$ready_file SSE_REPLAY_GAP_FILE=$gap_file \
    bash "$GITHUB_ACTION_PATH/scripts/sse-frames.sh" "$response_file" "$pipe_dir/reconnect" < "$pipe_dir/stream" >> "$RUNNER_TEMP/sse.jsonl" &
  parser_pid=$!
  # The broker pings every 15 seconds; a silent minute is a dead stream, including while waiting for headers.
  curl -ifsSN --suppress-connect-headers --connect-timeout 30 --speed-limit 1 --speed-time 60 ${headers[@]+"${headers[@]}"} \
    "$EVENTS_URL&pr=${PR_NUMBER:-}&sha=$HEAD_SHA&run=$GITHUB_RUN_ID&review_replay=1" > "$pipe_dir/stream" 2>>"$RUNNER_TEMP/sse.err" &
  curl_pid=$!
  # curl closing the FIFO wakes the parser at EOF. If the parser exits first, it can stop a response that never ends.
  parser_status=0; wait "$parser_pid" || parser_status=$?; parser_pid=
  rm -f -- "$ready_file"
  response=$(cat "$response_file")
  : > "$response_file"
  if [ "$parser_status" != 0 ] || [ "$response" != '200 text/event-stream' ]; then kill "$curl_pid" 2>/dev/null || true; fi
  curl_status=0; wait "$curl_pid" || curl_status=$?; curl_pid=
  [ "$parser_status" = 0 ] || exit "$parser_status"
  # A broker can repeatedly close before the first scheduled ping without curl reporting an error.
  if [ "$response" = '200 text/event-stream' ] && [ "$curl_status" = 0 ] && [ "$((SECONDS - started))" -lt 15 ]; then
    short_streams=$((short_streams + 1))
    if [ "$short_streams" = 2 ]; then echo 'SSE: repeated early EOF' >> "$RUNNER_TEMP/sse.err"; fi
  else
    short_streams=0
  fi
  if [ "$response" != '200 text/event-stream' ]; then
    printf 'Expected HTTP 200 text/event-stream, received %s (curl %s).\n' "${response:-no response}" "$curl_status" >> "$RUNNER_TEMP/sse.err"
    if [ -n "$requested" ]; then
      case "$response" in
        # A late response must not overwrite a failed Stop scan with a recoverable 410.
        409*|410*) printf 'The broker cannot replay the saved event cursor (HTTP %s).\n' "${response%% *}" >> "$gap_file"; exit 1 ;;
      esac
    fi
    curl_status=invalid_response
  fi
  if [ -s "$cursor_file" ]; then
    # Only wake the CI waiter. The model gets the actual replayed webhooks, never a transport message.
    printf ': review-replay-paused\n\n' >> "$RUNNER_TEMP/sse.jsonl"
  else
    # Coalesce legacy failed retries, but report each established stream that ends.
    [ "$response" != '200 text/event-stream' ] || warned=
    if [ -z "$warned" ]; then
      recovery connection_failed "$curl_status" >> "$RUNNER_TEMP/sse.jsonl"
      warned=true
    fi
  fi
  # Short-lived streams also back off; reset after a connection that stayed healthy for at least a minute.
  if [ "$response" = '200 text/event-stream' ] && [ "$((SECONDS - started))" -ge 60 ]; then retry_delay=1; fi
  jitter=$((retry_delay / 4)); delay=$((retry_delay - jitter + RANDOM % (jitter + 1)))
  retry_delay=$((retry_delay * 2)); [ "$retry_delay" -le 30 ] || retry_delay=30
  sleep "$delay" & sleep_pid=$!
  wait "$sleep_pid"; sleep_pid=
done
