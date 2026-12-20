#!/usr/bin/env bash
# Callers use pipefail because retry.sh can emit completed pages on failure.
review_workflow() {
  GH_TOKEN=$REVIEW_ACTIONS_TOKEN bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/actions/runs?head_sha=$1&per_page=100" --paginate </dev/null \
    | jq -rs '
      (map(.workflow_runs | length) | add) as $count |
      if length == 0 or any(.[]; (.workflow_runs | type) != "array") then error("Missing workflow runs")
      elif any(.[].workflow_runs[]; .name == env.GITHUB_WORKFLOW) then true
      # GitHub caps head_sha searches at 1,000 runs, even with pagination.
      # A run inserted between pages can shift an earlier result onto the next page and hide the new run.
      elif $count >= 1000 or any(.[]; .total_count != null and .total_count != $count)
        or ([.[].workflow_runs[].id | select(. != null)] | group_by(.) | any(length > 1))
        or any(.[].workflow_runs[]; (.name | type) != "string")
      then error("Incomplete workflow listing")
      else false end'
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
