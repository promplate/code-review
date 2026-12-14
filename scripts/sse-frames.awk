# One process per connection: EOF discards a partial frame.
BEGIN {
  requested = ENVIRON["SSE_REQUESTED_CURSOR"]
  cursor_file = ENVIRON["SSE_REPLAY_CURSOR_FILE"]
  ready_file = ENVIRON["SSE_REPLAY_READY_FILE"]
  gap_file = ENVIRON["SSE_REPLAY_GAP_FILE"]
}
function save(path, value) {
  if (path != "") { print value > path; close(path) }
}
function fail(message) {
  save(gap_file, message)
  print "sse-frames: " message > "/dev/stderr"
  exit 1
}
function advance(s,   i, digit) {
  # Cursor comparison never rounds through awk's floating-point representation.
  for (i = length(s); i > 0; i--) {
    digit = substr(s, i, 1)
    if (digit != "9") return substr(s, 1, i - 1) (digit + 1) substr(s, i + 1)
    s = substr(s, 1, i - 1) "0" substr(s, i + 1)
  }
  return "1" s
}
{
  sub(/\r$/, "")
  # curl -i puts response headers before the body. Reject non-SSE bytes before they can enter the log.
  if (response_file != "" && !headers_done) {
    if ($1 ~ /^HTTP\//) { status = $2; media = ""; baseline = ""; broker_error = "" }
    # curl -f discards error bodies. Only accept public diagnostic codes on a failed response.
    if (tolower($0) ~ /^x-review-error:/) {
      code = $0; sub(/^[^:]*:[ \t]*/, "", code); sub(/[ \t]*$/, "", code)
      if (status == 500 && code ~ /^(do_read_limit|channel_unavailable|storage_readonly|storage_full|storage_io_error|storage_unavailable)$/) broker_error = code
      if (status == 503 && (code == "storage_busy" || code == "broker_draining")) broker_error = code
    }
    if (tolower($0) ~ /^content-type:/) { media = tolower($0); sub(/^[^:]*:[ \t]*/, "", media); sub(/[ \t]*;.*/, "", media); sub(/[ \t]*$/, "", media) }
    if (tolower($0) ~ /^x-review-replay-cursor:/) { baseline = $0; sub(/^[^:]*:[ \t]*/, "", baseline); sub(/[ \t]*$/, "", baseline) }
    if ($0 == "") {
      if (status >= 100 && status < 200) { status = ""; media = ""; baseline = ""; next }
      headers_done = 1
      print status " " (status == 500 || status == 503 ? broker_error : media) > response_file
      close(response_file)
      if (status != 200 || media != "text/event-stream") exit
      if (requested != "" && baseline != requested) fail("The broker did not resume at the requested cursor.")
      if (baseline != "") {
        if (baseline !~ /^r1:[0-9a-f-]+:(0|[1-9][0-9]*)$/) fail("Invalid replay baseline.")
        cursor = baseline
        prefix = baseline; sub(/[0-9]+$/, "", prefix)
        seq = substr(baseline, length(prefix) + 1)
        save(cursor_file, cursor)
      }
      # A first baseline on reconnect cannot replay the preceding outage.
      if (requested == "" && reconnect_file != "") {
        while ((getline line < reconnect_file) > 0) print line
        close(reconnect_file)
        fflush()
      }
    }
    next
  }
  if (response_file != "" && (status != 200 || media != "text/event-stream")) next
  if (cursor != "") {
    if ($0 ~ /^id: /) id = substr($0, 5)
    if ($0 ~ /^event: /) event = substr($0, 8)
    if ($0 ~ /^data: /) { data = substr($0, 7); has_data = 1 }
  }
  frame = frame $0 "\n"
  if ($0 == "") {
    if (cursor != "" && event == "replay_ready") {
      if (!has_data || data != cursor) fail("Replay catch-up does not match the committed cursor.")
      # Include the connection number: even an empty replay must invalidate an earlier scan.
      save(ready_file, cursor " " ENVIRON["SSE_REPLAY_CONNECTION"])
    } else {
      if (cursor != "" && has_data && id != prefix advance(seq)) fail("The replay stream skipped an event cursor.")
      printf "%s", frame
      if (fflush() != 0) fail("Could not append a complete event frame.")
      # Publish the cursor only after the entire event reaches the log; replay can safely repeat uncommitted frames.
      if (cursor != "" && has_data) { cursor = id; seq = substr(id, length(prefix) + 1); save(cursor_file, cursor) }
    }
    frame = id = event = data = has_data = ""
  }
}
