#!/usr/bin/env bash
# Usage: wait-ci.sh <sha> [<check run name regex>] [pass]. SSE wakes this wait; pass also requires successful conclusions.
set -euo pipefail
export SHA=$1 NAME=${2:-.}
# Other runs of this workflow are review status, not CI: one queued behind this job can never start, so waiting for it would deadlock.
# Use the same gh authentication as the check lookup, including the App credentials in GH_CONFIG_DIR.
list_runs() {
  gh api "repos/$GITHUB_REPOSITORY/actions/runs?head_sha=$SHA&per_page=100" --paginate < /dev/null |
    jq -sc 'def live_pr:
        (.event | IN("pull_request_target", "pull_request")) and (.status | IN("queued", "pending", "in_progress")) and .conclusion == null
        and .head_repository.full_name == env.GITHUB_REPOSITORY and .head_branch == env.HEAD_BRANCH
        and (.pull_requests | type == "array" and length == 1) and (.pull_requests[0] |
          (.number | tostring) == env.PR_NUMBER and .head.sha == env.SHA and .head.ref == env.HEAD_BRANCH and .base.ref == env.BASE
          and (.head.repo.id | tostring) == env.GITHUB_REPOSITORY_ID and .base.repo.id == .head.repo.id);
      (env.SHA != env.HEAD_SHA) as $moved |
      [.[].workflow_runs[] | {id, workflow_id, check_suite_id, head_sha, repo: .repository.full_name, live_pr: (try ($moved and live_pr) catch false)}] as $runs |
      {runs: $runs, complete: (all(.[]; .total_count == ($runs | length)) and ($runs | length) < 1000)}'
}
WORKFLOW_ID='' SELF_RUN_ID='' first_runs=''
if [ "${REVIEW_HOSTED:-}" = true ] || [[ ! "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]]; then
  # A hosted attempt has a UUID, not an Actions run. Resolve its exact caller path;
  # display names are not identities: absent/invalid refs retain every check.
  if [ -n "${GITHUB_WORKFLOW_REF:-}" ]; then
    if [[ $GITHUB_WORKFLOW_REF =~ ^"$GITHUB_REPOSITORY"/(\.github/workflows/[^/]+\.ya?ml)@(.+)$ ]] && git check-ref-format "refs/${BASH_REMATCH[2]}"; then
      workflow_path=${BASH_REMATCH[1]}
      workflow_file=$(jq -rn --arg path "${workflow_path##*/}" '$path | @uri')
      WORKFLOW_ID=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow_file" --paginate < /dev/null |
        jq -er --arg path "$workflow_path" 'select(.path == $path) | .id | select(type == "number")') || WORKFLOW_ID=
    fi
  fi
else
  SELF_RUN_ID=$GITHUB_RUN_ID
  # The head listing usually includes this run. A fix pushed during review can move the wait to a different SHA.
  first_runs=$(list_runs) || first_runs='{"runs":[]}'
  WORKFLOW_ID=$(jq -er 'select(.complete) | [.runs[] | select((.id | tostring) == env.GITHUB_RUN_ID)] |
    select(length == 1) | .[0] | select(.repo == env.GITHUB_REPOSITORY and .head_sha == env.SHA and (.id | type) == "number") |
    .workflow_id | select(type == "number" and . > 0 and floor == .)' <<< "$first_runs") ||
    WORKFLOW_ID=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$SELF_RUN_ID" --paginate < /dev/null | jq -er '.workflow_id | select(type == "number")') || WORKFLOW_ID=
fi
[ -n "$WORKFLOW_ID" ] || echo "::notice::Waiting for every check: this workflow's other runs are not readable."
# A queued review may be blocked by this very job. Only yield an informational wait on a verified descendant.
has_successor() {
  [[ "$SELF_RUN_ID" =~ ^[1-9][0-9]*$ && "$WORKFLOW_ID" =~ ^[1-9][0-9]*$ && "${PR_STATE:-}" == open && -n "${HEAD_BRANCH:-}" && -n "${BASE:-}" &&
     "${PR_NUMBER:-}" =~ ^[1-9][0-9]*$ && "${GITHUB_REPOSITORY_ID:-}" =~ ^[1-9][0-9]*$ &&
     "${AGENT:-}" != true && -z "${OVERRIDE_INSTRUCTIONS:-}" && "${HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ && "$SHA" =~ ^[0-9a-f]{40}$ && "$SHA" != "$HEAD_SHA" ]] &&
    jq -e --argjson workflow "$WORKFLOW_ID" '.complete and ([.runs[].id] | length == (unique | length)) and
      any(.runs[]; .live_pr and .repo == env.GITHUB_REPOSITORY and .head_sha == env.SHA and .workflow_id == $workflow
        and (.id | type == "number" and floor == . and . > (env.GITHUB_RUN_ID | tonumber)))' <<< "$first_runs" > /dev/null &&
    GIT_NO_LAZY_FETCH=1 git --no-replace-objects merge-base --is-ancestor "$HEAD_SHA" "$SHA" 2>/dev/null
}
checks() {
  own='[]'
  if [ -n "$WORKFLOW_ID" ]; then
    own=$(jq -c --arg self "$SELF_RUN_ID" --arg workflow "$WORKFLOW_ID" '
      [.runs[] | select((.workflow_id | tostring) == $workflow and (.id | tostring) != $self)
        | .check_suite_id | select(. != null)]' <<< "$first_runs") || own='[]'
  fi
  export OWN_CHECK_SUITES=$own
  gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?filter=latest&per_page=100" --paginate < /dev/null | jq -s -c '[.[].check_runs[] | select((.id | tostring) != (env.CHECK_ID // "") and (.id | tostring) != (env.JOB_CHECK_RUN_ID // ""))
    | select(.check_suite.id as $suite | (env.OWN_CHECK_SUITES | fromjson | index($suite)) | not)
    | select(.app.slug != ((env.BOT_LOGIN // "") | rtrimstr("[bot]")))
    | select(.name | test(env.NAME))]'
}
# Reading from the start covers webhooks arriving between the API request and the wait.
exec 3< <(exec tail -n +1 -F "$RUNNER_TEMP/sse.jsonl")
tail_pid=$!
trap 'exec 3<&-; kill "$tail_pid" 2>/dev/null || true; wait "$tail_pid" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
deadline=$((SECONDS + ${WAIT_CI_TIMEOUT:-1800}))
dead='' partial=''
expired() { echo "No CI checks matching \"$NAME\" completed on $SHA within ${WAIT_CI_TIMEOUT:-1800}s" >&2; exit 1; }
while true; do
  # A successor can join the queue while we wait. Share this poll's inventory with check filtering.
  if [ -n "$WORKFLOW_ID" ] && [ -z "$first_runs" ]; then first_runs=$(list_runs) || first_runs='{"runs":[]}'; fi
  if [ -z "${3:-}" ] && has_successor; then
    echo "A successor review is handling $SHA. Finish the verdict for $HEAD_SHA without waiting for the successor's CI or proposing a merge." >&2
    exit 2
  fi
  current=$(checks) || { echo "Could not read CI checks for $SHA" >&2; exit 1; }
  first_runs=
  # An empty list usually means the checks have not appeared yet, except for callers that may proceed without any.
  if jq -e '(length > 0 or env.WAIT_CI_ALLOW_EMPTY == "1") and all(.status == "completed")' <<< "$current" > /dev/null; then break; fi
  buffered=0
  while true; do
    # Heartbeats cannot postpone the deadline; the API is read again only when a frame says events may have been missed.
    [ "$SECONDS" -lt "$deadline" ] || expired
    # A subscription that reported its own end will send nothing more, so the API is re-read before the deadline runs out.
    window=$((deadline - SECONDS))
    if [ -n "$dead" ]; then
      window=$((window / 2 < 30 ? window / 2 : 30))
      [ "$window" -gt 0 ] || window=1
    fi
    if (( buffered )); then
      # One fresh inventory covers events already buffered before that read. Bound a busy stream
      # and never wait for another event or for a partial line to finish before refreshing.
      if (( buffered >= 64 )) || ! IFS= read -r -t 0 <&3; then break; fi
      window=0.05
    fi
    if IFS= read -r -t "$window" line <&3; then
      line=$partial$line
      partial=
      [[ "$line" != *subscription_failed* ]] || dead=1
      if [ "$line" = ': review-replay-gap' ]; then echo 'The event subscription lost replay continuity.' >&2; exit 1; fi
      # During a reconnect, re-read CI without inserting transport state into the review.
      [[ "$line" != *subscription_recovery* && "$line" != ': review-replay-paused' ]] || break
      if (( buffered )); then ((++buffered)); continue; fi
      # Most frames are for other commits, and jq per line costs more than the match that rejects them.
      [[ "$line" == *"$SHA"* ]] || continue
      if jq -eR 'select(startswith("data: ")) | .[6:] | fromjson? | .event as $event | .body | fromjson
        | ($event == "check_run" and .check_run.head_sha == env.SHA) or ($event == "workflow_run" and .workflow_run.head_sha == env.SHA) or ($event == "status" and .sha == env.SHA)' <<< "$line" > /dev/null; then
        # Keep the original one-event path on older Bash without reliable nonblocking reads.
        (( BASH_VERSINFO[0] >= 5 )) || break
        buffered=1
      fi
    else
      status=$?
      [ "$SECONDS" -lt "$deadline" ] || expired
      if (( buffered )); then partial=${line:-}; break; fi
      if [ "$status" -le 128 ]; then
        [ -n "$dead" ] || { echo "CI event stream closed before checks completed" >&2; exit 1; }
        # EOF is immediate on every read, so a closed tail needs the delay the read would otherwise supply.
        sleep "$window"
      fi
      break
    fi
  done
done
jq -r '.[] | "\(.name): \(.conclusion)"' <<< "$current"
if [ "${3:-}" = pass ]; then
  jq -e 'all(.conclusion | IN("success", "neutral", "skipped"))' <<< "$current" > /dev/null
fi
