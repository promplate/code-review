# A silent cut would hide the actual change from the reviewer.
def clip($n): if . == null then null else length as $len
  | if $len > $n then .[0:$n] + "…[truncated at \($n) of \($len) characters; read the full text on GitHub]" else . end end;
# The review already knows its repository, so links inside it lose the prefix and external links stay absolute.
def repo_url: ("https://github.com/" + env.GITHUB_REPOSITORY) as $base
  | if . != null and (. == $base or startswith($base + "/")) then .[($base | length):] else . end;
def prune: walk(if type == "object" then with_entries(select(.value != null)) else . end);

# A label change or a title-only edit must not attribute someone else's description to the sender.
def changed_text($item):
  {title: (if .action == "opened" or (.action == "edited" and .changes.title != null) then ($item.title | clip(200)) else null end),
   body: (if .action == "opened" or (.action == "edited" and .changes.body != null) then ($item.body // "" | clip(2000)) else null end)};

# Keep webhook names and nesting: sender is the actor, not necessarily the author of the text or the owner of a check.
def event_context($event):
  {event: $event, action, sender: (.sender | {login, type})}
  + (if $event == "check_run" then {check_run: (.check_run | {id, name, app: (.app | {name, slug}), check_suite: {id: .check_suite.id}, conclusion, head_sha, url, details_url: (.details_url | repo_url)})}
    elif $event == "workflow_run" then {workflow_run: (.workflow_run | {id, name, path, check_suite_id, conclusion, head_sha, html_url: (.html_url | repo_url)})}
    elif $event == "status" then {state, context, sha, target_url: (.target_url | repo_url)}
    elif $event == "push" then {ref, after}
    elif $event == "deployment_status" then {deployment: (.deployment | {sha, ref, environment}),
      deployment_status: (.deployment_status | {state, description, environment, environment_url: (.environment_url | repo_url), log_url: (.log_url | repo_url), target_url: (.target_url | repo_url)})}
    elif $event == "pull_request" then {pull_request: (changed_text(.pull_request) + {number: .pull_request.number, head: {sha: .pull_request.head.sha},
      base: (.pull_request.base | if .ref == null then null else {ref} end), draft: .pull_request.draft,
      merged: (if .action == "closed" then .pull_request.merged else null end)}),
      changes: (if .changes.base then {base: {ref: {from: .changes.base.ref.from}}} else null end)}
    elif $event == "issues" then {issue: (changed_text(.issue) + (.issue | {number, state, html_url: (.html_url | repo_url)}))}
    elif $event == "issue_comment" then {issue: (.issue | {number, html_url: (.html_url | repo_url)}), comment: {id: .comment.id,
      body: (if .action == "deleted" then null else .comment.body end), user: (if .comment.user then .comment.user | {login, type} else null end), html_url: (.comment.html_url | repo_url)}}
    elif $event == "pull_request_review" then {review: (.review | {state, body, html_url: (.html_url | repo_url)})}
    elif $event == "pull_request_review_thread" then {thread: {node_id: .thread.node_id, comments: [.thread.comments[]? | {body, path, line, html_url: (.html_url | repo_url)}]}}
    elif $event | IN("pull_request_review_comment", "commit_comment") then {comment: (.comment | {id, commit_id, body, path, line, html_url: (.html_url | repo_url)})}
    else {} end)
  + (if $event | IN("pull_request_review", "pull_request_review_comment", "pull_request_review_thread") then {pull_request: {number: .pull_request.number, head: {sha: .pull_request.head.sha}}} else {} end)
  + (if ($event | IN("pull_request", "issues")) and (.action | IN("labeled", "unlabeled")) then {label: {name: .label.name}}
    elif ($event | IN("pull_request", "issues")) and (.action | IN("assigned", "unassigned")) then {assignee: {login: .assignee.login}}
    elif $event == "pull_request" and (.action | IN("review_requested", "review_request_removed")) then
      if (.requested_reviewer.login? // null | type) == "string" then {requested_reviewer: {login: .requested_reviewer.login}}
      elif (.requested_team.slug? // null | type) == "string" then {requested_team: {slug: .requested_team.slug}} else {} end
    elif $event == "pull_request" and (.action | IN("milestoned", "demilestoned")) and (.milestone.number? // null | type) == "number" then {milestone: {number: .milestone.number}}
    else {} end)
  | prune;
