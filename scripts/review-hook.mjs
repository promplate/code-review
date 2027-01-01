import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { activityId, consumed, recorded, unversionedTrigger } from "./activity.mjs";

const [event, size] = process.argv.slice(2);
const dir = process.env.RUNNER_TEMP;
const receipts = join(dir, "injected-deliveries.log");
const stop = event === "Stop", ready = join(dir, "sse-replay.ready"), gap = join(dir, "sse-replay.gap");
const replaying = () => existsSync(join(dir, "sse-replay.cursor"));
function readReady() {
  try { return readFileSync(ready, "utf8"); } catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}
function refuseStop() {
  if (!existsSync(gap)) writeFileSync(gap, "Replay continuity changed during the final event scan.\n");
  // Do not send a transport notice into the conversation. The publication guard reports the failure.
  process.exit(0);
}
// Bun already ships SQLite on every runner. Its OS lock survives neither normal
// exit nor SIGKILL; keep the file so contenders always lock the same inode.
const lock = new Database(join(dir, "injected-deliveries.sqlite"));
try {
  lock.exec("PRAGMA busy_timeout = 5000");
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (error.code === "SQLITE_BUSY") throw new Error("Timed out waiting for the review hook delivery lock");
    throw error;
  }
  // Read readiness under the delivery lock: the transport can disconnect while Stop is queued for the lock.
  const caughtUp = stop ? readReady() : "";
  if (stop && (existsSync(gap) || (replaying() && !caughtUp))) refuseStop();
  const seen = new Set(existsSync(receipts) ? readFileSync(receipts, "utf8").split("\n").filter(Boolean) : []);
  if (process.env.ACTIVITY_ID) seen.add(process.env.ACTIVITY_ID);
  // A child may outlive a killed owner, so it only computes into a captured pipe:
  // only this process can publish context or record its receipt while holding the lock.
  // jq -Rs can replace a UTF-8 character split across input buffers.
  const child = Bun.spawn(["jq", "-n", "--arg", "pr", process.env.PR_NUMBER || "",
    "--rawfile", "stream", join(dir, "sse.jsonl"), "-L", import.meta.dir, "-f", join(import.meta.dir, "review-hook.jq")], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const candidates = await new Response(child.stdout).json();
  if (await child.exited !== 0) throw new Error("Could not read review activity");
  // For triggers without a shared version, compare only the first event of this type
  // before filtering receipts, or a rescan could swallow a later return to the same state.
  const first = unversionedTrigger(process.env.ACTIVITY_ID) && candidates.find(({ context }) => context.event === (process.env.EVENT_NAME || process.env.GITHUB_EVENT_NAME));
  if (first && !seen.has(first.delivery)) {
    const payload = ({ installation, ...data }) => data; // The App webhook can also include its installation.
    first.echo = Bun.deepEquals(payload(JSON.parse(first.body)), payload(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))));
  }
  const issue = process.env.AGENT === "true" && process.env.ISSUE_NUMBER;
  const subject = issue ? `issue #${issue}` : process.env.PR_NUMBER ? `PR #${process.env.PR_NUMBER}` : `branch ${process.env.HEAD_BRANCH}`;
  const header = `New GitHub activity on ${subject}:\n`;
  const instruction = issue ? "Continue working on the issue and reply there when useful."
    : "Take it into account, answer each message where it was posted when useful, and output the JSON review covering what this run saw.";
  // Stop reasons always spill past 2,500 approximate tokens (10,000 UTF-8 bytes), even with additionalContextLimit.
  // Page on whole events so only activity delivered on this hook gets a receipt.
  let remaining = (stop ? 10_000 : 64 * 1024) - Buffer.byteLength(header + instruction), pending = false;
  // A synchronize can announce a move away from the checkout before the first push arrives.
  let moved = false, pushed = false;
  // A fresh reconnect covers earlier disconnects. Exclude them before sizing the page so they can't hide a later outage.
  const restored = candidates.findLastIndex(({ context, delivery }) => context.reason === "connection_restored" && !seen.has(delivery));
  const fresh = [], delivered = [], batch = [];
  for (const [i, { context, workflow, body, delivery, receivedAt, echo, queued }] of candidates.entries()) {
    const push = context.event === "push", synchronize = context.event === "pull_request" && context.action === "synchronize";
    const head = push ? context.after : synchronize ? context.pull_request.head.sha : null;
    const trigger = delivery === process.env.ACTIVITY_ID;
    if (trigger && !head) continue;
    const checkout = push && !pushed && head === process.env.HEAD_SHA;
    const duplicate = head ? !moved && (echo || trigger || checkout) : echo || (i < restored && context.reason === "connection_failed");
    if (push) pushed = true;
    if (head && head !== process.env.HEAD_SHA) moved = true;
    const id = activityId(context.event, JSON.parse(body), delivery, receivedAt);
    const known = recorded(seen, id);
    if (!known && !duplicate && !consumed(seen, id)) {
      const line = JSON.stringify(context);
      const bytes = Buffer.byteLength(line) + 1;
      if (bytes > remaining && delivered.length) {
        pending = true;
        break;
      }
      remaining -= bytes;
      delivered.push({ context, workflow, line });
    }
    // Read-only reviews can see a user's push, but only its own job can authorize the first fix on that head.
    const needsFixPass = synchronize && context.sender?.type === "User" && ["report", "verify"].includes(process.env.REVIEW_FIX_MODE);
    if (queued && !needsFixPass) batch.push({ delivery, id });
    if (known) continue;
    // Remember even a second delivery of the current revision, so rescanning it after the next change cannot undo that change.
    seen.add(id);
    fresh.push(id);
  }
  if (stop && (existsSync(gap) || readReady() !== caughtUp || (replaying() && !caughtUp))) refuseStop();
  const lines = values => values.length ? values.join("\n") + "\n" : "";
  // The live log is best effort and is not a delivery receipt.
  const log = join(dir, "injected.log");
  if (existsSync(log)) {
    try { appendFileSync(log, lines(delivered.map(({ context, workflow }) => JSON.stringify({ ...context, workflow: workflow ?? undefined })))); } catch {}
  }
  if (delivered.length) {
    let activity = lines(delivered.map(({ line }) => line));
    if (remaining < 0) {
      // Like an oversized trigger, a single long thread must be readable in full, including after later hooks.
      const path = join(dir, `activity-${crypto.randomUUID()}.jsonl`);
      writeFileSync(path, activity, { flag: "wx", mode: 0o600 });
      activity = `Read the full GitHub activity at ${path} before continuing.\n`;
    }
    const message = header + activity + instruction;
    const output = Buffer.from(JSON.stringify(event === "Stop" ? { decision: "block", reason: message }
      : { hookSpecificOutput: { hookEventName: event, additionalContext: message } }, null, 2) + "\n");
    // Complete stdout before acknowledging delivery, including partial writes.
    for (let offset = 0; offset < output.length;) offset += writeSync(1, output, offset, output.length - offset);
  }
  // A crash after output may repeat an event, but cannot suppress an undelivered one.
  appendFileSync(receipts, lines(fresh));
  if (batch.length) writeFileSync(join(dir, "queued-receipts.json"), JSON.stringify(batch));
  writeFileSync(join(dir, "injected.size"), pending ? "" : size + "\n");
  // Only a quiet Stop can authorize publication; a Stop with new context asks for another turn.
  if (stop && caughtUp && !delivered.length) writeFileSync(join(dir, "sse-replay.scanned"), caughtUp);
} finally {
  lock.close();
}
