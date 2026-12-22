#!/usr/bin/env bash
set -o pipefail
# Metadata is display-only: look it up here, never in the hook that delivers activity to the review.
# The worker owns its tail so the end marker drains every delivered event before both processes exit.
# Bash 3.2 cannot wait for a process substitution. Start tail as a background job so cleanup can reap it.
pipe_dir=$(mktemp -d "$RUNNER_TEMP/injected.XXXXXX") || exit 1
cleanup() {
  # TERM can arrive before a separate assignment saves the PID of our only background job.
  local tail_pid=$!
  if [ -n "$tail_pid" ]; then
    # The writer can still have our TERM trap while opening the FIFO, before exec.
    kill -KILL "$tail_pid" 2>/dev/null || true
    wait "$tail_pid" 2>/dev/null || true
  fi
  rm -f "$pipe_dir/stream"
  rmdir "$pipe_dir"
}
trap cleanup EXIT
trap 'exit 0' TERM INT
mkfifo "$pipe_dir/stream" || exit 1
tail -n +1 -f "$1" > "$pipe_dir/stream" 2>/dev/null &
exec 3< "$pipe_dir/stream" || exit 1
# A macOS runner's bash is 3.2, which has no associative arrays, so the lookup cache is two parallel lists.
# A run only ever probes a handful of keys, and a miss is cached too so a matrix does not repeat a denied lookup per job.
nkeys=0 workflow_keys=() workflow_values=() cached_value=
cached() { local i; for ((i = 0; i < nkeys; i++)); do [ "${workflow_keys[i]}" = "$1" ] && { cached_value=${workflow_values[i]}; return 0; }; done; return 1; }
remember() { workflow_keys[nkeys]=$1; workflow_values[nkeys]=$2; nkeys=$((nkeys + 1)); }
while IFS= read -r line <&3; do
  request=$(jq -er '
    if .review_log_end == true then "end"
    else select(.event == "check_run" and .check_run.app.slug == "github-actions" and ((.workflow // "") == ""))
      | select(.check_run.check_suite.id | type == "number" and . > 0 and . <= 9007199254740991 and floor == .)
      | select(.check_run.head_sha | type == "string" and test("^[a-fA-F0-9]{40}$"))
      | [.check_run.check_suite.id, .check_run.head_sha] | @tsv end
  ' <<< "$line" 2>/dev/null) || request=
  [ "$request" != end ] || break
  if [ -n "$request" ]; then
    IFS=$'\t' read -r suite head <<< "$request"
    key="$suite:$head"
    if ! cached "$key"; then
      workflow=
      if [ ! -f "$RUNNER_TEMP/injected.done" ]; then
        workflow=$(GH_TOKEN="${REVIEW_ACTIONS_TOKEN:-${GH_TOKEN:-}}" timeout --kill-after=1s 4s gh api \
          "repos/$GITHUB_REPOSITORY/actions/runs?check_suite_id=$suite&per_page=1" </dev/null 2>/dev/null \
          | jq -er --argjson suite "$suite" --arg head "$head" '
            [.workflow_runs[]? | select(.check_suite_id == $suite and .head_sha == $head) | .name | strings | select(length > 0)]
            | if length == 1 then .[0] else empty end
          ' 2>/dev/null) || workflow=
      fi
      remember "$key" "$workflow"
      cached_value=$workflow
    fi
    if [ -n "$cached_value" ]; then
      enriched=$(jq -c --arg workflow "$cached_value" '. + {workflow: $workflow}' <<< "$line" 2>/dev/null) && line=$enriched
    fi
  fi
  # JSON-string framing publishes a complete record only after its final newline, even across multiple jq writes.
  if [ -n "${LOG_RENDERED:-}" ]; then
    printf '%s\n' "$line" | jq --unbuffered -c -L "$GITHUB_ACTION_PATH/scripts" -f "$GITHUB_ACTION_PATH/scripts/injected-log.jq" >> "$LOG_RENDERED"
  else
    printf '%s\n' "$line" | jq --unbuffered -L "$GITHUB_ACTION_PATH/scripts" -r -f "$GITHUB_ACTION_PATH/scripts/injected-log.jq"
  fi
done
