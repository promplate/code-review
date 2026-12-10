#!/usr/bin/env bash
set -euo pipefail
curl_pid= parser_pid= sleep_pid= warned= pipe_dir= retry_delay=1 connection=0
response_file=$RUNNER_TEMP/sse-response
cleanup() {
  status=$?
  trap - EXIT
  for pid in "$curl_pid" "$parser_pid" "$sleep_pid"; do
    [ -z "$pid" ] || { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
  done
  rm -f -- "$response_file"
  [ -z "$pipe_dir" ] || { rm -f "$pipe_dir/stream" "$pipe_dir/reconnect"; rmdir "$pipe_dir"; }
  # The same channel that reports interruptions reports the end of them, so a wait blocked on the stream wakes instead of timing out.
  if [ "$status" != 0 ] && [ "$status" != 130 ] && [ "$status" != 143 ]; then
    recovery subscription_failed "$status" >> "$RUNNER_TEMP/sse.jsonl"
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
  # A recovery read during the outage cannot cover activity missed before the connection returns.
  [ "$connection" = 0 ] || recovery connection_restored > "$pipe_dir/reconnect"
  connection=$((connection + 1))
  started=$SECONDS
  # Separate children let cancellation interrupt wait and reap the entire subscription, including the frame parser.
  bash "$GITHUB_ACTION_PATH/scripts/sse-frames.sh" "$response_file" "$pipe_dir/reconnect" < "$pipe_dir/stream" >> "$RUNNER_TEMP/sse.jsonl" &
  parser_pid=$!
  # The broker pings every 15 seconds; a silent minute means the stream is dead even if TCP is still open, including while waiting for headers.
  curl -ifsSN --suppress-connect-headers --connect-timeout 30 --speed-limit 1 --speed-time 60 "$EVENTS_URL&pr=${PR_NUMBER:-}&sha=$HEAD_SHA&run=$GITHUB_RUN_ID" > "$pipe_dir/stream" 2>>"$RUNNER_TEMP/sse.err" &
  curl_pid=$!
  # curl closing the FIFO wakes the parser at EOF. If the parser exits first, it can stop a response that never ends.
  parser_status=0; wait "$parser_pid" || parser_status=$?; parser_pid=
  response=$(cat "$response_file")
  : > "$response_file"
  if [ "$parser_status" != 0 ] || [ "$response" != '200 text/event-stream' ]; then kill "$curl_pid" 2>/dev/null || true; fi
  curl_status=0; wait "$curl_pid" || curl_status=$?; curl_pid=
  [ "$parser_status" = 0 ] || exit "$parser_status"
  if [ "$response" != '200 text/event-stream' ]; then
    printf 'Expected HTTP 200 text/event-stream, received %s (curl %s).\n' "${response:-no response}" "$curl_status" >> "$RUNNER_TEMP/sse.err"
    curl_status=invalid_response
  fi
  # Every EOF or timeout is an interruption. Coalesce failed retries, but report each established stream that ends.
  [ "$response" != '200 text/event-stream' ] || warned=
  if [ -z "$warned" ]; then
    recovery connection_failed "$curl_status" >> "$RUNNER_TEMP/sse.jsonl"
    warned=true
  fi
  # Short-lived streams also back off; reset after a connection has stayed healthy for at least a minute.
  if [ "$response" = '200 text/event-stream' ] && [ "$((SECONDS - started))" -ge 60 ]; then retry_delay=1; fi
  jitter=$((retry_delay / 4)); delay=$((retry_delay - jitter + RANDOM % (jitter + 1)))
  retry_delay=$((retry_delay * 2)); [ "$retry_delay" -le 30 ] || retry_delay=30
  sleep "$delay" & sleep_pid=$!
  wait "$sleep_pid"; sleep_pid=
done
