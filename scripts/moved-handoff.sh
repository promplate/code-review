#!/usr/bin/env bash
# open-pr.sh starts a branch with one commit. CI can advance the draft before its first review.
set -eo pipefail
# Ordinary resumes already have their own context. A manual run can also clean up a legacy placeholder.
if [ -s "$CODEX_HOME/last-thread-id" ] && [ "$GITHUB_EVENT_NAME" != workflow_dispatch ]; then exit 0; fi
api() { bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/$1" "${@:2}" </dev/null; }
first=$(api "pulls/$PR_NUMBER/commits?per_page=1" | jq -r '.[0] | select(.author.login == env.BOT_LOGIN) | .sha')
[[ "$first" =~ ^[0-9a-f]{40}$ ]] || exit 0

# The session key comes from this App's check, never from the branch name or PR body.
# Keep the neutral marker readable in case the new run fails before saving the child session.
continued='Review continued on a newer commit'
marker() {
  jq -rs --arg sha "$first" --arg continued "$continued" '
    def handoff:
      .name == "code-review" and .head_sha == $sha and .app.slug == (env.BOT_LOGIN | rtrimstr("[bot]"))
      and (.id | type == "number" and . > 0 and floor == .)
      and ((.details_url // "") == "" or .details_url == .app.external_url)
      and (.pull_requests | length == 1) and (.pull_requests[0] | (.number | tostring) == env.PR_NUMBER
        and .head.ref == env.HEAD_BRANCH and (.head.repo.id | tostring) == env.GITHUB_REPOSITORY_ID)
      and (.external_id | type == "string" and length > 0 and . != env.SESSION_KEY and (test("[[:cntrl:]]|(^|/)\\.\\.(/|$)|^/") | not))
      and ((.status == "queued" and .output.title == "Waiting for the review that opened this PR")
        or (.status == "completed" and .conclusion == "neutral" and .output.title == $continued));
    if .[0].check_runs then
      [.[].check_runs[]] as $checks |
      if all(.[]; .total_count == ($checks | length)) and ($checks | unique_by(.id) | length) == ($checks | length)
      then $checks else error("Incomplete handoff check listing") end
    else . end |
    map(select(handoff)) | select(length == 1) | .[0] | "\(.id)\t\(.status)\t\(.external_id)"'
}
match=$(api "commits/$first/check-runs?check_name=code-review&filter=all&per_page=100" --paginate | marker)
[ -n "$match" ] || exit 0
IFS=$'\t' read -r id state key <<< "$match"
if [ "$state" = queued ]; then
  # A retry back on the opening commit may read a neutral marker, but must leave its queued check alone.
  [ "$first" != "$HEAD_SHA" ] || exit 0
  if [ "$PR_STATE" = open ]; then
    live=$(bash "$GITHUB_ACTION_PATH/scripts/branch-head.sh" "$HEAD_BRANCH")
    [ "$live" != "$first" ] || exit 0
  fi
  # A check claimed since the listing belongs to its live owner, not this run.
  current=$(api "check-runs/$id" | marker)
  [ "$current" = "$match" ] || exit 0
  api "check-runs/$id" -X PATCH -f status=completed -f conclusion=neutral -f "output[title]=$continued" \
    -f "output[summary]=PR #$PR_NUMBER moved to $HEAD_SHA before review. This check only recorded the opening session." >/dev/null
fi
[ -s "$CODEX_HOME/last-thread-id" ] || printf 'fork-key=%s\n' "$key" >> "$GITHUB_OUTPUT"
