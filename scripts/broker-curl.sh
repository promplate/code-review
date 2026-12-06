#!/usr/bin/env bash
# The prune request arrives on stdin. Each new curl process needs the same JSON.
input=$(cat) || exit 1
response=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/broker-response.XXXXXX") || exit 1
trap 'rm -f "$response"' EXIT
for delay in 1 2 4 8 16 0; do
  status=0
  # A file lets curl discard a failed response before its built-in HTTP retries.
  curl --retry 5 --output "$response" "$@" <<< "$input" || status=$?
  # A TLS handshake failure precedes the HTTP request. A lost reply can follow a completed POST.
  if [ "$status" != 35 ] || [ "$delay" = 0 ]; then
    cat "$response" || exit 1
    exit "$status"
  fi
  sleep "$delay" || exit 1
done
