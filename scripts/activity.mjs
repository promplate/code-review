import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const hash = text => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 40);
const webhook = event => event === "pull_request_target" ? "pull_request" : event;

// Actions has no X-GitHub-Delivery. Derive the same identity from both payloads before the hook clips or omits fields.
export function activityId(name, body, delivery, receivedAt) {
  // Each Dashboard rerun has its own delivery even though it reuses the original webhook payload.
  if (delivery?.startsWith("manual:")) return delivery;
  const event = webhook(name);
  const { action = "", comment, review, pull_request: pr, issue, workflow_run: run } = body;
  const subject = event === "pull_request" ? pr : event === "issues" ? issue : null;
  const resource = comment ?? review ?? run ?? body.check_suite ?? body.deployment_status ?? (event === "status" ? body : null);
  const id = resource?.id ?? subject?.number ?? (event === "push" && body.after ? "" : null);
  const sha = body.after ?? resource?.head_sha ?? body.sha ?? pr?.head?.sha ?? "";
  // Repeated thread and check transitions can be identical. Only the delivery GUID (or the triggering run) distinguishes them.
  if (id == null) return delivery;

  const object = resource ?? subject;
  if (action === "edited" && object) {
    // GitHub timestamps have second precision. Hash the full text and the changed fields, including edits that restore earlier text.
    const updated = object.updated_at ?? pr?.updated_at ?? review?.submitted_at;
    const { title, body: text, base } = body.changes ?? {};
    const revision = hash(JSON.stringify([event, action, id, sha, updated, body.sender?.login, object.title, object.body, object.base?.ref, title?.from, text?.from, base?.ref?.from]));
    // Legacy brokers reuse a five-field hash for same-second edits. Without the stream's arrival time,
    // a hosted trigger needs the same current-text check as an Actions trigger.
    const occurrence = /^[0-9a-f]{40}$/.test(delivery) ? receivedAt && `${delivery}:${receivedAt}` : delivery;
    // Every edit has a revision, but only a full comment can replace an unseen edit by the same writer.
    // A title change omits the description, and a review may only have the PR's timestamp.
    const scope = hash(JSON.stringify([event, id])), editor = comment?.updated_at && body.sender?.login ? hash(body.sender.login) : "";
    return `edit:${scope}:${Date.parse(updated) || 0}:${editor}:${revision}` + (occurrence ? ":" + hash(occurrence) : "");
  }

  // Some brokers reuse the same delivery hash on every return to a head. Replay preserves the original arrival time.
  if ((event === "push" || (event === "pull_request" && action === "synchronize")) && Number.isSafeInteger(receivedAt)
      && delivery === hash([event, action, id, sha, ""].join(":"))) return `${delivery}:${receivedAt}`;
  if ((subject && action !== "opened") || (event === "push" && delivery)) return delivery;
  // Preserve the five-field receipts already stored for immutable activity.
  const version = comment?.updated_at ?? review?.submitted_at ?? body.check_suite?.updated_at ?? (run?.run_attempt > 1 ? run.run_attempt : "");
  return hash([event, action, id, sha, version].join(":"));
}

// A queued workflow has no webhook GUID. If an identical edit preceded a different one, the latest text
// distinguishes a stale workflow from a return to that text after the live subscription ended.
function replaced(body) {
  const target = body.comment ?? body.review ?? body.pull_request ?? body.issue;
  if (!target?.node_id) return false;
  const query = "query($id: ID!) { node(id: $id) { ... on Comment { body } ... on Issue { title } ... on PullRequest { title baseRefName } } }";
  try {
    const result = Bun.spawnSync(["gh", "api", "graphql", "-f", `id=${target.node_id}`, "-f", `query=${query}`], { stdin: "ignore", timeout: 5000 });
    if (result.exitCode !== 0) return false;
    const node = JSON.parse(result.stdout).data?.node;
    if (typeof node?.body !== "string") return false;
    return node.body !== (target.body ?? "") || (typeof node.title === "string" && node.title !== target.title) || (typeof node.baseRefName === "string" && node.baseRefName !== target.base?.ref);
  } catch { return false; } // An inconclusive read must leave the workflow runnable.
}

// A replay must not move an old edit past later edits when the receipt format changes.
export function recorded(receipts, id) {
  if (receipts.has(id)) return true;
  if (!id.startsWith("edit:")) return false;
  const [, scope, , editor, revision, occurrence] = id.split(":");
  if (editor || !occurrence) return false;
  for (const receipt of receipts) {
    if (receipt.startsWith(`edit:${scope}:`) && receipt.endsWith(`:${revision}:${occurrence}`)) return true;
  }
  return false;
}

export function consumed(receipts, id, body) {
  if (!id.startsWith("edit:")) return receipts.has(id);
  const [, scope, time, editor, revision, occurrence] = id.split(":");
  if (occurrence && recorded(receipts, id)) return true;
  let last, matched = false;
  for (const receipt of receipts) {
    if (!receipt.startsWith(`edit:${scope}:`)) continue;
    const [, , when, author, previous] = receipt.split(":");
    // Only the same editor can supersede a queued edit, but anyone can change the text in between.
    if (editor && author === editor && Number(time) && Number(when) > Number(time)) return true;
    // Older snapshots put all non-comment edits in one bucket. Their revision still includes the timestamp.
    if (when !== time && when !== "0") continue;
    if (previous === revision) matched = true;
    last = previous;
  }
  // A new delivery of A → B after B → A matters even if the first A → B is already in the session.
  return last === revision || (!occurrence && matched && !!body && replaced(body));
}

if (import.meta.main) {
  const env = process.env;
  const event = webhook(env.GITHUB_EVENT_NAME);
  const body = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const id = activityId(event, body, env.REVIEW_HOSTED === "true" ? env.ACTIVITY_ID : undefined) ?? `trigger:${env.GITHUB_RUN_ID}`;
  // The stream needs its seed before the session (and its delivery receipts) exists.
  if (process.argv[2] === "--identify") {
    console.log(`EVENT_NAME=${event}\nACTIVITY_ID=${id}`);
    process.exit(0);
  }
  const read = (file, empty) => {
    const path = join(env.CODEX_HOME, "sessions", file);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : empty;
  };
  const published = read(".github-published-head", "");
  const sameHead = !!published && published === env.HEAD_SHA;
  // Open reviews still owe a verdict on the live head. Closed discussions and issue sessions have no such verdict.
  const ready = env.AGENT === "true" ? !!published : sameHead || (!!env.PR_NUMBER && env.PR_STATE === "closed");
  const synchronized = event === "pull_request" && body.action === "synchronize" && sameHead;
  const skip = env.TASK_RUN !== "true" && (synchronized || (ready && consumed(new Set(JSON.parse(read(".github-deliveries.json", "[]"))), id, body)));
  process.stdout.write(`${event} ${id} ${skip}\n`);
}
