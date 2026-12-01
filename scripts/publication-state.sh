#!/usr/bin/env bash
# GitHub Check Runs are the durable record of completed PR publication. The
# marker is separate from the commit verdict (which may precede PR publication).
# Only opaque delivery IDs are stored; never store event bodies or session data.
set -euo pipefail
prefix='<!-- promplate-review-publication:v1:'
api() { bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "$@" </dev/null; }
checks() { api "repos/$GITHUB_REPOSITORY/commits/$1/check-runs?check_name=code-review&filter=all&per_page=100" --paginate; }
read_head() {
    checks "$1" | jq -cs -L "$GITHUB_ACTION_PATH/scripts" --arg bot "$BOT_LOGIN" --arg pr "$PR_NUMBER" --arg head "$1" --arg prefix "$prefix" '
      include "checks";
      def marker:
        (.output.text // "" | split("\n")[] | select(startswith($prefix) and endswith(" -->")))
        | try (ltrimstr($prefix) | rtrimstr(" -->") | @base64d | fromjson) catch empty;
      [.[].check_runs[]? | select(.name == "code-review" and .head_sha == $head and our_verdict($bot))
        | marker | select(type == "object")
        | select(.pr == $pr and .head == $head and (.deliveries | type) == "array")] as $records
      | {pr: $pr, head: $head, published: ($records | length > 0),
         deliveries: (reduce ($records | reverse | .[].deliveries[] | select(type == "string")) as $id
           ([]; map(select(. != $id)) + [$id]) | .[-200:])}'
}
case "$1" in
  read)
    [ -n "${PR_NUMBER:-}" ] || { printf '%s\n' '{"published":false,"deliveries":[]}'; exit 0; }
    current=$(read_head "$HEAD_SHA") || exit 1
    # A synchronize webhook names the preceding head, including when a push rewrites history.
    # Carry its receipts forward without treating its verdict as publication of the new head.
    previous=
    if [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
      previous=$(jq -r --arg head "$HEAD_SHA" 'select(.action == "synchronize" and .after == $head) | .before // empty' "$GITHUB_EVENT_PATH") || exit 1
    fi
    if [ -n "$previous" ] && [ "$previous" != "$HEAD_SHA" ]; then
      prior=$(read_head "$previous") || prior='{"deliveries":[]}'
      jq -cn --argjson current "$current" --argjson prior "$prior" '$current | .head_deliveries = .deliveries | .deliveries = (reduce ($prior.deliveries[], $current.deliveries[]) as $id ([]; map(select(. != $id)) + [$id]) | .[-200:])'
    else
      printf '%s\n' "$current"
    fi
    ;;
  write)
    head=$2
    id="${CHECK_ID:-}"
    if [ "$head" != "$HEAD_SHA" ]; then
      # An inline CI autofix can advance the checkout. Only mark a check
      # created by this execution, not a different PR's existing verdict.
      id=$(checks "$head" | jq -rs -L "$GITHUB_ACTION_PATH/scripts" --arg bot "$BOT_LOGIN" --arg head "$head" --arg details "${DETAILS_URL:-$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID}" '
        include "checks"; first(.[].check_runs[]? | select(.name == "code-review" and .head_sha == $head and our_verdict($bot) and .details_url == $details) | .id) // empty')
    fi
    [[ $id =~ ^[0-9]+$ ]] || exit 1
    # A check is also the handoff key for a forked session. Preserve its
    # external_id, annotations, summary and all existing user-visible text.
    check=$(api "repos/$GITHUB_REPOSITORY/check-runs/$id")
    marker=$(jq -Rsrc --arg pr "$PR_NUMBER" --arg head "$head" '
      {pr: $pr, head: $head, deliveries: (split("\n") | map(select(length > 0 and utf8bytelength <= 128))
        | reduce .[] as $id ([]; map(select(. != $id)) + [$id]) | .[-200:])} | @base64' "$RUNNER_TEMP/injected-deliveries.log")
    payload=$(jq -ce -L "$GITHUB_ACTION_PATH/scripts" --arg bot "$BOT_LOGIN" --arg head "$head" --arg prefix "$prefix" --arg marker "$prefix$marker -->" '
      include "checks";
      select(.name == "code-review" and .head_sha == $head and our_verdict($bot))
      | select((.output.title | type) == "string" and (.output.summary | type) == "string")
      | {output: {title: .output.title, summary: .output.summary,
          text: ((.output.text // "" | split("\n") | map(select(startswith($prefix) | not)) | join("\n")) as $old
            | if $old == "" then $marker else $old + "\n" + $marker end)}}' <<< "$check")
    printf '%s' "$payload" | bash "$GITHUB_ACTION_PATH/scripts/retry.sh" gh api "repos/$GITHUB_REPOSITORY/check-runs/$id" -X PATCH --input - >/dev/null
    ;;
  *) exit 2 ;;
esac
