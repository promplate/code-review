import { readFileSync } from "node:fs";

const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH, GITHUB_REPOSITORY: repo, BOT_LOGIN, HEAD_SHA,
  ISSUE_NUMBER: issue, PR_NUMBER: pr, EYES_REACTION_PATH, EYES_REACTION_ID } = process.env;
const positive = id => Number.isSafeInteger(id) && id > 0;
const nodeId = id => typeof id === "string" && /^[\w=-]+$/.test(id);
const sameRepo = name => typeof name === "string" && name.toLowerCase() === repo.toLowerCase();

// Markers are best effort. Even a 5xx can follow a successful write, so never replay it.
function api(...args) {
  return Bun.spawnSync(["gh", "api", ...args], { stdin: "ignore", timeout: 10000 });
}

function rest(path, ...args) {
  const result = api(`repos/${repo}/${path}`, "--include", ...args);
  const response = result.stdout.toString();
  const status = Number(/^HTTP\/[\d.]+\s+(\d{3})\b/.exec(response)?.[1]);
  if (!result.success || (status !== 200 && status !== 201)) return { status };
  const [, body] = response.split(/\r?\n\r?\n/, 2);
  return { status, body: JSON.parse(body) };
}

function graphql(subject, query) {
  const result = api("graphql", "-f", `subject=${subject}`, "-f", `query=${query}`);
  if (!result.success) return;
  const { data, errors } = JSON.parse(result.stdout);
  if (!errors?.length) return data;
}

function mark(path, parent) {
  const { status, body } = rest(`${path}/reactions`, "-f", "content=eyes");
  if (status === 404 && parent) return mark(parent);
  if (!BOT_LOGIN || body?.content !== "eyes" || body.user?.login !== BOT_LOGIN || !positive(body.user.id) || !positive(body.id)) return;
  // A 200 identifies the App but leaves another attempt's marker in place.
  return status === 201 ? [body.user.id, `${path}/reactions/${body.id}`, body.id] : [body.user.id];
}

function markComment(comment, collection, parent) {
  if (!positive(comment?.id)) return parent && mark(parent);
  const path = `${collection}/${comment.id}`;
  const { status, body } = rest(path);
  if (status === 404 && parent) return mark(parent);
  if (body?.id !== comment.id || (comment.node_id && comment.node_id !== body.node_id)) return;
  // Comment IDs are repository-wide. A matching number on the envelope alone is insufficient.
  if (collection === "comments") {
    if (body.commit_id !== HEAD_SHA) return;
  } else {
    const url = collection === "issues/comments" ? body.issue_url : body.pull_request_url;
    const resource = collection === "issues/comments" ? parent : `pulls/${pr}`;
    if (!url || !new URL(url).pathname.toLowerCase().endsWith(`/repos/${repo}/${resource}`.toLowerCase())) return;
  }
  return mark(path, parent);
}

function reviewEyes(reaction, subject) {
  return nodeId(reaction?.id) && reaction.content === "EYES" && reaction.reactable?.id === subject
    && BOT_LOGIN && reaction.user?.login === BOT_LOGIN;
}

function markReview(review, parent) {
  let subject = review?.node_id;
  if (!subject) {
    if (!positive(review?.id)) return mark(parent);
    const { status, body } = rest(`pulls/${pr}/reviews/${review.id}`);
    if (status === 404) return mark(parent);
    if (body?.id !== review.id) return;
    subject = body.node_id;
  }
  if (!nodeId(subject)) return;
  // GraphQL has no 200/201 distinction. Require an explicit absence before adding.
  const node = graphql(subject, `query($subject: ID!) {
    node(id: $subject) { ... on PullRequestReview {
      id fullDatabaseId repository { nameWithOwner } pullRequest { number }
      reactionGroups { content viewerHasReacted }
    } }
  }`)?.node;
  if (node?.id !== subject || !sameRepo(node.repository?.nameWithOwner) || node.pullRequest?.number !== Number(pr)
    || (review.id != null && String(node.fullDatabaseId) !== String(review.id))
    || node.reactionGroups?.find(group => group.content === "EYES")?.viewerHasReacted !== false) return;
  const reaction = graphql(subject, `mutation($subject: ID!) {
    addReaction(input: {subjectId: $subject, content: EYES}) { reaction { id content user { login } reactable { id } } }
  }`)?.addReaction?.reaction;
  if (reviewEyes(reaction, subject)) return ["", `graphql:${subject}`, reaction.id];
}

function removeReviewMarker() {
  // removeReaction addresses the viewer and review, not the reaction. Never replay
  // it or remove a replacement after the original reaction disappears.
  const subject = EYES_REACTION_PATH.slice("graphql:".length);
  if (!nodeId(subject) || !nodeId(EYES_REACTION_ID)) return;
  const node = graphql(EYES_REACTION_ID, `query($subject: ID!) {
    node(id: $subject) { ... on Reaction { id content user { login } reactable { id } } }
  }`)?.node;
  if (node?.id !== EYES_REACTION_ID || !reviewEyes(node, subject)) return;
  return graphql(subject, `mutation($subject: ID!) {
    removeReaction(input: {subjectId: $subject, content: EYES}) { clientMutationId }
  }`)?.removeReaction;
}

function markTrigger(body) {
  if (body.repository?.full_name != null && !sameRepo(body.repository.full_name)) return;
  if (issue && pr) return;
  if (event === "commit_comment") {
    if (!issue && HEAD_SHA && body.comment?.commit_id === HEAD_SHA && body.action !== "deleted")
      return markComment(body.comment, "comments");
    return;
  }
  const number = issue || pr;
  if (!/^[1-9]\d*$/.test(number) || !positive(Number(number))) return;
  const parent = `issues/${number}`;
  if (event === "workflow_dispatch" || (event === "repository_dispatch" && pr)) return mark(parent);
  if (body.issue && (body.issue.number !== Number(number) || !!body.issue.pull_request !== !!pr)) return;
  if (body.pull_request && (!pr || body.pull_request.number !== Number(pr))) return;
  if (!body.issue && !body.pull_request) return;
  if (event === "issues" && issue) return mark(parent);
  if (event === "issue_comment") return body.action === "deleted" ? mark(parent) : markComment(body.comment, "issues/comments", parent);
  if (!pr || !body.pull_request) return;
  switch (event) {
    case "pull_request":
    case "pull_request_target":
    case "pull_request_review_thread": // Threads aren't reactable. Use the resolved PR.
      return mark(parent);
    case "pull_request_review_comment":
      return body.action === "deleted" ? mark(parent) : markComment(body.comment, "pulls/comments", parent);
    case "pull_request_review":
      return body.action === "deleted" ? mark(parent) : markReview(body.review, parent);
  }
}

try {
  if (process.argv[2] === "--remove-review") {
    if (!removeReviewMarker()) console.error("Could not remove the temporary eyes from the triggering review.");
  } else {
    const marker = markTrigger(JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")));
    if (marker) console.log(marker.join("|"));
  }
} catch {
  console.error("Could not update the temporary eyes on the triggering activity.");
}
