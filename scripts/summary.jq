# What a run page says when the reviewer itself had nothing to add: the verdict it reached and how much detail sits beside it.
# $conclusion is the verdict that page shows, which differs from the review's own when a commit is published on its own.
def summary_line($conclusion):
  if (.summary | test("\\S")) then .summary
  else "\(if $conclusion == "failure" then "Changes requested" else "Approved" end) · \(.annotations | length) annotation\(if (.annotations | length) == 1 then "" else "s" end)" end;

# A commit verdict stands on its own: the pull request review carries the findings.
def commit_title($conclusion):
  if $conclusion == "failure" then "Blocking defect introduced here" else "Innocent commit" end;

def commit_summary($conclusion):
  if $conclusion == "failure" then "This commit introduced a must-fix defect." else "This commit introduced no blocking defect." end;

# Whether a verdict covers a head, so publication and its warning agree on what was reviewed.
def reviewed($sha):
  any(.commits[]?; .sha == $sha);

# A formal review attests to the checkout judged by the publisher, not GitHub's default head.
def reviewed_head_marker($sha): "<!-- code-review:reviewed-head=\($sha) -->";
def attests_to_head($sha):
  .commit_id == $sha and ((.body // "" | sub("[\\r\\n]+$"; "")) as $body
    | ($body == reviewed_head_marker($sha) or ($body | endswith("\n\n" + reviewed_head_marker($sha)))));
