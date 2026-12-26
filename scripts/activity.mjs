import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const hash = text => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 40);
const webhook = event => event === "pull_request_target" ? "pull_request" : event;

// Actions has no X-GitHub-Delivery. Derive the same identity from both payloads before the hook clips or omits fields.
export function activityId(name, body, fallback) {
  const event = webhook(name);
  const { action = "", comment, review, pull_request: pr, issue, workflow_run: run } = body;
  const subject = event === "pull_request" ? pr : event === "issues" ? issue : null;
  const resource = comment ?? review ?? run ?? body.check_suite ?? body.deployment_status ?? (event === "status" ? body : null);
  const id = resource?.id ?? subject?.number ?? (event === "push" && body.after ? "" : null);
  const sha = body.after ?? resource?.head_sha ?? body.sha ?? pr?.head?.sha ?? "";
  // Repeated thread and check transitions can be identical. Only the delivery GUID (or the triggering run) distinguishes them.
  if (id == null) return fallback;

  const object = resource ?? subject;
  if (action === "edited" && object) {
    // GitHub timestamps have second precision. Hash the full text and the changed fields, including edits that restore earlier text.
    const updated = object.updated_at ?? pr?.updated_at ?? review?.submitted_at;
    const { title, body: text, base } = body.changes ?? {};
    const revision = hash(JSON.stringify([event, action, id, sha, updated, body.sender?.login, object.title, object.body, object.base?.ref, title?.from, text?.from, base?.ref?.from]));
    const time = Date.parse(comment?.updated_at);
    if (!comment || !Number.isFinite(time)) return revision;
    return `edit:${hash(JSON.stringify([event, id, body.sender?.login]))}:${time}:${revision}`;
  }

  // Metadata transitions can repeat on one head. Only match a versioned change to the same target.
  if (subject && action !== "opened" && action !== "synchronize") {
    if (!subject.updated_at) return fallback;
    return hash(JSON.stringify([event, action, id, sha, subject.updated_at, body.sender?.login, body.label?.name, body.assignee?.login, body.requested_reviewer?.login, body.requested_team?.slug, body.milestone?.number]));
  }
  // Preserve the five-field receipts already stored for immutable activity.
  const version = comment?.updated_at ?? review?.submitted_at ?? body.check_suite?.updated_at ?? (run?.run_attempt > 1 ? run.run_attempt : "");
  return hash([event, action, id, sha, version].join(":"));
}

export function consumed(receipts, id) {
  if (receipts.has(id)) return true;
  // A later version of the same comment can arrive live before the queued workflow for an earlier edit starts.
  if (id.startsWith("edit:")) {
    const [, scope, time] = id.split(":");
    for (const receipt of receipts) if (receipt.startsWith(`edit:${scope}:`) && Number(receipt.split(":")[2]) > Number(time)) return true;
  }
  return false;
}

if (import.meta.main) {
  const env = process.env;
  const event = webhook(env.GITHUB_EVENT_NAME);
  const body = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const id = activityId(event, body, env.REVIEW_HOSTED === "true" ? env.ACTIVITY_ID : `trigger:${env.GITHUB_RUN_ID}`);
  const read = (file, empty) => {
    const path = join(env.CODEX_HOME, "sessions", file);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : empty;
  };
  const published = read(".github-published-head", "");
  const sameHead = !!published && published === env.HEAD_SHA;
  // Open reviews still owe a verdict on the live head. Closed discussions and issue sessions have no such verdict.
  const ready = env.AGENT === "true" ? !!published : sameHead || (!!env.PR_NUMBER && env.PR_STATE === "closed");
  const synchronized = event === "pull_request" && body.action === "synchronize" && sameHead;
  const skip = env.TASK_RUN !== "true" && (synchronized || (ready && consumed(new Set(JSON.parse(read(".github-deliveries.json", "[]"))), id)));
  process.stdout.write(`${event} ${id} ${skip}\n`);
}
