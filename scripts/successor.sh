#!/usr/bin/env bash
# Callers use pipefail because retry.sh can emit completed pages on failure.
review_workflow() {
  local pages workflow
  pages=$(GH_TOKEN=$REVIEW_ACTIONS_TOKEN bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/actions/runs?head_sha=$1&per_page=100" --paginate </dev/null \
    | jq -cs '
      if length == 0 or any(.[]; (.workflow_runs | type) != "array") then error("Missing workflow runs")
      else map({total_count, workflow_runs: [.workflow_runs[] | {id, workflow_id, event}]}) end') || return 1
  workflow=null
  if jq -e 'any(.[]; .workflow_runs | length > 0)' <<< "$pages" >/dev/null; then
    [[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]] || return 1
    workflow=$(GH_TOKEN=$REVIEW_ACTIONS_TOKEN bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
      --jq '.workflow_id | select(type == "number" and . > 0 and floor == .)' </dev/null) || return 1
    [[ "$workflow" =~ ^[1-9][0-9]*$ ]] || return 1
  fi
  jq -r --argjson workflow "$workflow" --argjson extra "${REVIEW_SUCCESSOR_WORKFLOW_IDS:-[]}" --arg self "${GITHUB_RUN_ID:-}" '
    def valid_id: type == "number" and . > 0 and floor == .;
    if ($extra | type != "array" or any(.[]; valid_id | not)) then error("Invalid successor workflow IDs")
    else
      ($extra + [$workflow] | map(select(. != null))) as $allowed |
      (map(.workflow_runs | length) | add) as $count |
      # A cron run on the same SHA is not proof that this push triggered another review.
      [.[].workflow_runs[] | select(.event != "schedule" and (.id | tostring) != $self
        and (.workflow_id as $id | $allowed | any(. == $id)))] as $candidates |
      # Without both fields we cannot rule out this run or a scheduled run.
      if any($candidates[]; (.id | valid_id) and (.event | type == "string" and length > 0)) then true
      # GitHub caps head_sha searches at 1,000 runs, even with pagination.
      # A run inserted between pages can shift an earlier result onto the next page and hide the new run.
      elif ($candidates | length) > 0 or $count >= 1000 or any(.[]; .total_count != null and .total_count != $count)
        or ([.[].workflow_runs[].id | select(. != null)] | group_by(.) | any(length > 1))
        or any(.[].workflow_runs[]; .workflow_id | valid_id | not)
      then error("Incomplete workflow listing")
      else false end
    end' <<< "$pages"
}

# Print the successor SHA, nothing if ruled out, or fail if any candidate remains unresolved.
review_successor() {
  local sha covered status seen=" $HEAD_SHA " uncertain=false
  for sha in "$@"; do
    [[ "$seen" != *" $sha "* ]] || continue
    seen+="$sha "
    covered=$(review_workflow "$sha") || { uncertain=true; continue; }
    [ "$covered" = true ] || continue
    # A seeded trigger can name an older push. Compare with the App's Contents access.
    status=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/compare/$HEAD_SHA...$sha" \
      --jq .status </dev/null) || { uncertain=true; continue; }
    case "$status" in
      ahead) printf '%s\n' "$sha"; return 0 ;;
      behind|identical|diverged) ;;
      *) uncertain=true ;;
    esac
  done
  [ "$uncertain" = false ]
}
