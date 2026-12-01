#!/usr/bin/env bash
set -eo pipefail
jq -c --arg head "$HEAD_SHA" '.commits[] | select(.sha != $head)' "$RUNNER_TEMP/review.json" | while read -r verdict; do
  sha=$(jq -r .sha <<< "$verdict")
  conclusion=$(jq -r .conclusion <<< "$verdict")
  # GitHub, not the restored session's history, owns per-commit verdicts.
  # Do not overwrite another run's check (or trust an old local check ID).
  checks=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/commits/$sha/check-runs?check_name=code-review&filter=all&per_page=100" --paginate </dev/null \
    | jq -cs '[.[].check_runs[]?]') || exit 1
  if jq -e -L "$GITHUB_ACTION_PATH/scripts" --arg bot "$BOT_LOGIN" 'include "checks"; any(.[]; our_verdict($bot))' <<< "$checks" >/dev/null; then continue; fi
  # A newer review owns its own runs, but not intermediate commits CI pushed during this one.
  if [ "$SUPERSEDED" = true ]; then
    if jq -e --arg bot "$BOT_LOGIN" 'any(.[]; .app.slug == ($bot | rtrimstr("[bot]")) and .status != "completed")' <<< "$checks" >/dev/null; then continue; fi
    runs=$(GH_TOKEN=$REVIEW_ACTIONS_TOKEN bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/actions/runs?head_sha=$sha" \
      --jq 'any(.workflow_runs[]; .name == env.GITHUB_WORKFLOW)' </dev/null) || exit 1
    [ "$runs" != true ] || continue
  fi
  # A commit verdict stands on its own: the pull request review carries the findings.
  jq -n -L "$GITHUB_ACTION_PATH/scripts" --arg sha "$sha" --arg conclusion "$conclusion" --arg details "${DETAILS_URL:-$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID}" 'include "summary"; {name: "code-review", head_sha: $sha, status: "completed", conclusion: $conclusion, details_url: $details, output: {
    title: commit_title($conclusion),
    summary: commit_summary($conclusion)}}' \
    | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/check-runs" --input - > /dev/null
done
