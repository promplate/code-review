#!/usr/bin/env bash
set -eo pipefail
. "$GITHUB_ACTION_PATH/scripts/successor.sh"
review_workflow_id=null
jq -c --arg head "$HEAD_SHA" '.commits[] | select(.sha != $head)' "$RUNNER_TEMP/review.json" | while read -r verdict; do
  sha=$(jq -r .sha <<< "$verdict")
  conclusion=$(jq -r .conclusion <<< "$verdict")
  hint=$(jq -rs --arg sha "$sha" 'map(select(.sha == $sha)) | last | .id // empty' "$CODEX_HOME/check-runs.jsonl")
  # Restored session IDs are hints. Only GitHub can confirm they still point to this App's check for this commit.
  state=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/commits/$sha/check-runs?check_name=code-review&filter=all&per_page=100" --paginate </dev/null \
    | jq -rs -L "$GITHUB_ACTION_PATH/scripts" --arg bot "$BOT_LOGIN" --arg sha "$sha" --arg hint "$hint" '
      include "checks";
      [.[].check_runs[] | select(.head_sha == $sha and our_check($bot))] as $checks
      | [(first($checks[] | select((.id | tostring) == $hint)).id // "-"), any($checks[]; our_verdict($bot))] | join(" ")')
  read -r id reviewed <<< "$state"
  [ "$id" != "-" ] || id=
  # An intermediate commit may already have a verdict from an earlier attempt, even when there is no local ID.
  [ -n "$id" ] || [ "$reviewed" != true ] || continue
  # The newer review covers reviewed heads and commits with their own runs, but not commits CI pushed during this one.
  if [ "$SUPERSEDED" = true ] || [ "$SUCCESSOR_UNCERTAIN" = true ]; then
    [ -z "$id" ] || continue
    review_workflow "$sha" || { [ "$SUCCESSOR_UNCERTAIN" = true ] && continue; exit 1; }
    [ "$covered" = false ] || continue
  fi
  bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh"
  # A commit verdict stands on its own: the pull request review carries the findings, so this check names the conclusion only.
  jq -n -L "$GITHUB_ACTION_PATH/scripts" --arg sha "$sha" --arg conclusion "$conclusion" --arg details "${DETAILS_URL:-$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID}" 'include "summary"; {name: "code-review", head_sha: $sha, status: "completed", conclusion: $conclusion, details_url: $details, output: {
    title: commit_title($conclusion),
    summary: commit_summary($conclusion)}}' \
    | if [ -n "$id" ]; then jq 'del(.head_sha)' | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" --idempotent gh api repos/$GITHUB_REPOSITORY/check-runs/$id -X PATCH --input -
      else bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api repos/$GITHUB_REPOSITORY/check-runs --input - > /dev/null; fi
done
if [ "$SUCCESSOR_UNCERTAIN" = true ]; then
  echo "::error::Could not rule out a successor review. Rerun to retry publication."
  exit 1
fi
