#!/usr/bin/env bash
set -eo pipefail
[ "$REVIEW_FIX_MODE" != verify ] || exit 0
merge=$(jq -c 'select(.conclusion == "success") | .merge // empty' "$RUNNER_TEMP/review.json")
[ -n "$merge" ] || exit 0
# Unless a repository opts into a merge gate, the verdict already weighed running or flaky checks.
# A push (such as a formatter) or a person can move the branch or close the PR while the review runs; merging then would land code no review saw, or fail on a closed PR.
# Only the publication from this attempt authorizes a merge, including any CI fix past HEAD_SHA.
if ! target=$(cat "$RUNNER_TEMP/published-head" 2>/dev/null) || [ -z "$target" ]; then
  echo "::notice::Not merging: this attempt did not publish a PR verdict."
  exit 0
fi
# The policy comes from a trusted default-branch commit, not the worktree under review.
gate_file=${MERGE_GATE_FILE:-}
script=
require_ci=${REQUIRE_GREEN_CI:-false}
if [ "$require_ci" != true ] && [ "$require_ci" != false ]; then
  echo "::notice::Not merging: invalid require-green-ci setting."
  exit 0
fi
identity=
policy_input=()
valid_gate() { [[ "$gate_file" =~ ^\.github/scripts/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.sh$ ]]; }
# The full identity already requires an open PR at the published head.
if [ "$require_ci" = false ]; then
  # Check the lookup's exit status before parsing stdout, which can contain an HTTP error body.
  pr=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" --jq '.state + " " + .head.sha + " " + ((.user.login | strings) // "")' </dev/null)
  [ -n "$pr" ] || exit 1
  read -r state head author <<< "$pr"
  [ "$state" = open ] || { echo "::notice::Not merging: the pull request is $state."; exit 0; }
  [ "$head" = "$target" ] || { echo "::notice::Not merging: the branch moved past $target to $head."; exit 0; }
else
  # A failed initial lookup must fail the step. A successful lookup can still reveal a closed or moved PR.
  if valid_gate && pr=$(bash "$GITHUB_ACTION_PATH/scripts/merge-pr-identity.sh" "$target" --with-policy "$gate_file"); then
    policy_input=(--stdin)
  else
    pr=$(bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" </dev/null)
  fi
  if ! identity=$(bash "$GITHUB_ACTION_PATH/scripts/merge-pr-identity.sh" "$target" --stdin <<< "$pr"); then
    echo "::notice::Not merging: could not bind the configured gates to the current PR."
    exit 0
  fi
fi
# Hosted reviews only need the author when this attempt actually proposed a merge.
if [ "${1:-}" = --skip-own-pr ]; then
  if [ "$require_ci" = true ]; then author=$(jq -r '.user.login | strings' <<< "$pr"); fi
  [ -n "$author" ] || exit 1
  [ "$author" != "${BOT_LOGIN:?GitHub App login}" ] || exit 0
fi
merge_command=(gh pr merge)
if [ -n "$REVIEW_FIX_MODE" ]; then
  # Keep the publication and CI gates below. Only the coordinator can merge the approved head.
  request=$(jq -c --arg head "$target" '{kind: "merge", head: $head, merge: .}' <<< "$merge")
  merge_command=(bash -c 'exec "$GITHUB_ACTION_PATH/scripts/review-bun.sh" --no-env-file "$RUNNER_TEMP/publish.js" <<< "$1"' _ "$request")
fi
if [ -n "$gate_file" ]; then
  gate_ready() {
    valid_gate || return 1
    script=$(mktemp) || return 1
    base=$(bash "$GITHUB_ACTION_PATH/scripts/default-branch-head.sh" "$gate_file" "$script" "${policy_input[@]}" <<< "$pr") || return 1
    [[ "$base" =~ ^[0-9a-f]{40}$ ]] && [ -s "$script" ]
  }
  if ! gate_ready; then
    [ -z "$script" ] || rm -f "$script"
    echo "::notice::Not merging: configured repository merge gate has not passed."
    exit 0
  fi
  # Backoff can outlast both the policy commit and its requirements. Revalidate
  # the published head, the exact trusted policy and readiness before every attempt.
  merge_command=(bash -c '
    matches_pr() {
      if [ "${REQUIRE_GREEN_CI:-false}" = true ]; then
        before=$(bash "$GITHUB_ACTION_PATH/scripts/merge-pr-identity.sh" "$1") && [ "$before" = "$2" ]
      else
        live=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" --jq ".state + \" \" + .head.sha" </dev/null) && [ "$live" = "open $1" ]
      fi
    }
    matches_policy() {
      if [ "${REQUIRE_GREEN_CI:-false}" = true ]; then
        after=$(bash "$GITHUB_ACTION_PATH/scripts/merge-pr-identity.sh" "$2" --policy-tip "$1") && [ "$after" = "$3" ]
      else
        current=$(bash "$GITHUB_ACTION_PATH/scripts/default-branch-head.sh") && [ "$current" = "$1" ]
      fi
    }
    if ! matches_pr "$3" "$4" ||
       ! MERGE_GATE_EXPECTED_PR="$4" bash "$2" "$PR_NUMBER" "$3" "$1" </dev/null ||
       { [ "${REQUIRE_GREEN_CI:-false}" = true ] && ! bun "$GITHUB_ACTION_PATH/scripts/merge-ci.mjs" "$3" "$4" --merge-only </dev/null; } ||
       ! matches_policy "$1" "$3" "$4"; then
      echo "::notice::Not merging: configured repository merge gate has not passed."
      exit 0
    fi 2>&4
    shift 4
    exec "$@"
  ' _ "$base" "$script" "$target" "$identity" "${merge_command[@]}")
elif [ "$require_ci" = true ]; then
  # The opt-in is also useful without a repository-specific policy. Every
  # actual retry must read the current PR and CI again after backoff.
  merge_command=(bash -c '
    if ! before=$(bash "$GITHUB_ACTION_PATH/scripts/merge-pr-identity.sh" "$1") || [ "$before" != "$2" ] ||
       ! bun "$GITHUB_ACTION_PATH/scripts/merge-ci.mjs" "$1" "$2" --merge-only </dev/null ||
       ! after=$(bash "$GITHUB_ACTION_PATH/scripts/merge-pr-identity.sh" "$1") || [ "$after" != "$2" ]; then
      echo "::notice::Not merging: exact-head CI has not passed."
      exit 0
    fi 2>&4
    shift 2
    exec "$@"
  ' _ "$target" "$identity" "${merge_command[@]}")
fi
log=$(mktemp)
trap 'rm -f "$log"; [ -z "$script" ] || rm -f "$script"' EXIT
# Keep stdout on fd 3 so tee forwards each retry's stderr even if the job is cancelled during backoff.
# Send gate diagnostics directly to stderr on fd 4 so retry.sh only classifies merge errors.
{
  bash "$GITHUB_ACTION_PATH/scripts/retry.sh" "${merge_command[@]}" "$PR_NUMBER" --$(jq -r .method <<< "$merge") --subject "$(jq -r .subject <<< "$merge")" --body "$(jq -r .body <<< "$merge")" --match-head-commit "$target" </dev/null 2>&1 >&3 | tee "$log" >&2
} 3>&1 4>&2 && exit 0
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ] && grep -Eq '^GraphQL: refusing to allow a GitHub App to create or update workflow( .+)? without (workflows|`workflows`) permission [(]mergePullRequest[)]$' "$log"; then
  message="Review published, but PR #$PR_NUMBER was not merged: the GitHub App lacks Workflows write permission. Ask a maintainer with permission to merge the reviewed commit."
  printf '::error title=Automatic merge blocked::%s\n' "$message"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '**Automatic merge blocked:** %s\n' "$message" >> "$GITHUB_STEP_SUMMARY"
  fi
fi
exit "$status"
