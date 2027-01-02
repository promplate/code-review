import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { activityId, consumed } from "./activity.mjs";

const root = resolve(import.meta.dir, "..");
const scripts = process.env.REVIEW_SCRIPTS_PATH || import.meta.dir;
const realJq = Bun.which("jq")!;
const realTail = Bun.which("tail")!;
const realSleep = Bun.which("sleep")!;
const realCurl = Bun.which("curl")!;
const homes: string[] = [];
const human = { login: "collaborator", type: "User" };
const bot = { login: "ci[bot]", type: "Bot" };
const check = (overrides = {}) => ({ id: 100, name: "test", status: "completed", conclusion: "success", head_sha: "head", app: { slug: "github-actions" }, ...overrides });
const workflowJob = (overrides = {}) => ({ id: 200, run_id: 90, run_attempt: 1, head_sha: "head", name: "test", workflow_name: "CI", check_run_url: "https://api.github.com/repos/owner/repo/check-runs/100", ...overrides });
const frame = (event: string, body: object, delivery = event, writer = true) => `id: ${delivery}\ndata: ${JSON.stringify({ event, delivery, writer, body: JSON.stringify({ sender: human, ...body }) })}\n\n`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "review-events-"));
  homes.push(dir);
  writeFileSync(join(dir, "sse.jsonl"), "");
  writeFileSync(join(dir, "injected.log"), "");
  writeFileSync(join(dir, "event.json"), "{}");
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, CODEX_HOME: dir, GITHUB_ACTION_PATH: root, GITHUB_ENV: join(dir, "github-env"),
    GITHUB_REPOSITORY: "owner/repo", EVENT_NAME: "", PR_NUMBER: "7", HEAD_SHA: "head", HEAD_BRANCH: "feature", GITHUB_REF: "refs/heads/main", BOT_LOGIN: "reviewer[bot]",
    CHECK_ID: "10", JOB_CHECK_RUN_ID: "11", REVIEW_HOSTED: "", REVIEW_FIX_MODE: "", SERVICE_TIER: "", GITHUB_RUN_ID: "12", GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/agent.yml@refs/heads/main",
    GITHUB_STEP_SUMMARY: join(dir, "summary.md"), DEFAULT_BRANCH: "main" };
  Object.assign(env, { GITHUB_EVENT_PATH: join(dir, "event.json") });
  return { dir, env };
}

function executable(dir: string, name: string, content: string) {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function runHook(log: string, overrides = {}) {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sse.jsonl"), log);
  const run = () => Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: { ...setup.env, ...overrides }, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000 });
  const result = run();
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  return { ...setup, run, result, output: result.stdout.toString() };
}

function runLoggedHook(log: string, overrides = {}) {
  const hook = runHook(log, overrides);
  const injected = readFileSync(join(hook.dir, "injected.log"), "utf8");
  const formatted = Bun.spawnSync(["jq", "-Rr", "-L", scripts, "-f", join(scripts, "injected-log.jq")], { env: { ...hook.env, ...overrides }, stdin: Buffer.from(injected) });
  expect(formatted.exitCode).toBe(0);
  expect(formatted.stderr.toString()).toBe("");
  const activities = injected.split("\n").filter(Boolean).map(line => JSON.parse(line));
  const contexts = JSON.parse(hook.output).reason.split("\n").slice(1, -1).map((line: string) => JSON.parse(line));
  expect(contexts).toEqual(activities.map(({ workflow, ...context }) => context));
  // Each activity is a group whose body is the delivered record; assertions read the headers.
  const text = formatted.stdout.toString().split("\n").filter(line => line.startsWith("::group::")).map(line => line.slice("::group::".length)).join("\n").replace(/\u001b\[[0-9;]*m/g, "");
  return { ...hook, contexts, activities, text, formatted: formatted.stdout };
}

type CIResponse = { pages?: object[]; error?: string };

function runCI(responses: CIResponse[], events = "", args: string[] = [], extraEnv: Record<string, string> = {}, workflowResponses: CIResponse[] = [], sha = "head") {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sse.jsonl"), events);
  writeFileSync(join(setup.dir, "responses.json"), JSON.stringify(responses));
  writeFileSync(join(setup.dir, "workflow-responses.json"), JSON.stringify(workflowResponses));
  executable(setup.dir, "gh", `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.RUNNER_TEMP;
const argv = process.argv.slice(2);
appendFileSync(dir + "/gh-args", JSON.stringify(argv) + "\\n");
if (!argv.includes("--paginate")) { console.error("missing pagination"); process.exit(1); }
if (argv.includes("--slurp")) { console.error("unknown flag: --slurp"); process.exit(1); }
if (argv[1].includes("/actions/workflows/")) {
  if (process.env.WORKFLOW_LOOKUP_FAIL === "1") { console.error("HTTP 404"); process.exit(1); }
  console.log(JSON.stringify({ id: process.env.WORKFLOW_LOOKUP_BAD_ID === "1" ? "42" : 42, path: process.env.WORKFLOW_LOOKUP_PATH || ".github/workflows/agent.yml" }));
  process.exit(0);
}
const actions = argv[1].includes("/actions/runs");
const countFile = dir + (actions ? "/workflow-calls" : "/calls");
const count = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0;
writeFileSync(countFile, String(count + 1));
// A fast check response can let the waiter reap tail before the wrapper records its PID.
while (!actions && !Bun.file(dir + "/tail-pid").size) {
  if (Date.now() >= Number(process.env.MOCK_DEADLINE)) throw new Error("Timed out waiting for tail-pid");
  Bun.sleepSync(5);
}
const response = JSON.parse(readFileSync(dir + (actions ? "/workflow-responses.json" : "/responses.json"), "utf8"))[count]
  ?? (actions ? { pages: [argv[1].includes("?") ? { workflow_runs: [] } : { workflow_id: 42 }] } : undefined);
if (!response) { console.error("unexpected API call"); process.exit(1); }
if (response.pages) for (const page of response.pages) console.log(JSON.stringify(page));
if (response.error) { console.error(response.error); process.exit(1); }
`);
  // Keep the actual jq evaluator: mocking its JSON output would hide broken filters.
  executable(setup.dir, "jq", `#!/usr/bin/env bash\nprintf 'called\\n' >> "$RUNNER_TEMP/jq-calls"\nexec '${realJq}' "$@"\n`);
  executable(setup.dir, "tail", `#!/usr/bin/env bash\nprintf '%s' "$$" > "$RUNNER_TEMP/tail-pid"\nexec '${realTail}' "$@"\n`);
  const timeout = Math.max(3000, (Number(extraEnv.WAIT_CI_TIMEOUT) || 0) * 1000 + 2000);
  const env = { ...setup.env, GH_CONFIG_DIR: join(setup.dir, "gh-config"), GH_TOKEN: "", GITHUB_TOKEN: "", ACTIONS_TOKEN: "", ...extraEnv, MOCK_DEADLINE: String(Date.now() + timeout) };
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), sha, ...args], { env, timeout });
  return { ...setup, result, calls: existsSync(join(setup.dir, "calls")) ? Number(readFileSync(join(setup.dir, "calls"), "utf8")) : 0 };
}

function expectTailReleased(dir: string) {
  const pid = Number(readFileSync(join(dir, "tail-pid"), "utf8"));
  // A killed child can outlive its parent's exit for a few milliseconds, while a leaked one never leaves.
  for (const deadline = performance.now() + 2000; ; Bun.sleepSync(5)) {
    try { process.kill(pid, 0); } catch { return; }
    if (performance.now() > deadline) throw new Error(`tail ${pid} outlived the wait`);
  }
}

afterEach(() => {
  for (const dir of homes.splice(0)) {
    const pidFile = join(dir, "tail-pid");
    if (Bun.file(pidFile).size) {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch (error: any) { if (error.code !== "ESRCH") throw error; }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stop consumes terminal CI for its head, including events from CI bots", () => {
  const { output } = runHook(frame("check_run", { action: "completed", sender: bot, check_run: check({ conclusion: "failure" }) })
    + frame("workflow_run", { action: "completed", sender: bot, workflow_run: { id: 90, head_sha: "head", name: "build", conclusion: "success" } })
    + frame("status", { sha: "head", state: "error", context: "external", sender: bot }));
  expect(JSON.parse(output).decision).toBe("block");
  for (const name of ["check_run", "workflow_run", "status", "failure", "external"]) expect(output).toContain(name);
});

test("an interrupted subscription requests GitHub reconciliation once without trusting recovered instructions", () => {
  const recovery = `event: subscription_recovery\ndata: ${JSON.stringify({ event: "subscription_recovery", delivery: "subscription:12:1:3:connection_failed", writer: false, body: JSON.stringify({ reason: "connection_failed", status: "0" }) })}\n\n`;
  const { output, run } = runHook(recovery);
  expect(JSON.parse(output).decision).toBe("block");
  expect(output).toContain("subscription_recovery");
  expect(output).toContain("GitHub");
  expect(output).toContain("write access");
  expect(run().stdout.toString()).toBe("");
  expect(parseFrames(recovery)).toBe(recovery);
});

test("a reconnect in the same hook batch covers the preceding disconnect", () => {
  const failed = "subscription:12:1:3:connection_failed", restored = "subscription:12:1:5:connection_restored", later = "subscription:12:1:6:connection_failed";
  const { contexts, dir, run } = runLoggedHook(frame("subscription_recovery", { reason: "connection_failed", status: "0" }, failed, false)
    + frame("subscription_recovery", { reason: "connection_restored", status: "" }, restored, false)
    + frame("status", { sha: "head", state: "success" })
    + frame("subscription_recovery", { reason: "connection_failed", status: "28" }, later, false));
  expect(contexts.map(({ event, reason, status }: { event: string; reason?: string; status?: string }) => [event, reason, status])).toEqual([
    ["subscription_recovery", "connection_restored", ""], ["status", undefined, undefined], ["subscription_recovery", "connection_failed", "28"],
  ]);
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe([failed, restored, "status", later, ""].join("\n"));
  expect(run().stdout.toString()).toBe("");
});

test("a stopped subscriber cannot silently leave the review on a stale snapshot", () => {
  const { env, output } = runHook(frame("subscription_recovery", { reason: "subscription_failed", status: "1" }, "stopped"));
  expect(output).toContain("subscription_failed");
  // The stop travels on the stream, so it is delivered once: a later run has already been told.
  const retry = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: { ...env, GITHUB_RUN_ID: "13" }, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
  expect(retry.exitCode).toBe(0);
  expect(retry.stdout.toString()).toBe("");
});

test("subscription control frames do not break CI waiting or publishing newer heads", () => {
  const recovery = `event: subscription_recovery\ndata: ${JSON.stringify({ event: "subscription_recovery", delivery: "subscription:head", writer: false, body: JSON.stringify({ reason: "connection_failed" }) })}\n\n`;
  const ci = runCI([{ pages: [{ check_runs: [check({ status: "in_progress" })] }] }, { pages: [{ check_runs: [check()] }] }], recovery + frame("status", { sha: "head", state: "success" }));
  expect(ci.result.exitCode).toBe(0); expect(ci.calls).toBe(2); expectTailReleased(ci.dir);
  const { dir, env } = fixture();
  writeFileSync(join(dir, "sse.jsonl"), recovery + frame("pull_request", { action: "synchronize", number: 7, after: "newer" }));
  // Only the event parser is under test. Publication also reads HEAD from the checkout.
  const publish = step("Publish check run").run.match(/^ *PUSHED=[\s\S]*?sse\.jsonl"\)$/m)![0] + '\nprintf "%s" "$PUSHED"';
  const result = Bun.spawnSync(["bash", "-ec", publish], { cwd: dir, env });
  expect(result.exitCode).toBe(0); expect(result.stdout.toString()).toBe("newer");
});

test("consumption receipts cover delivered activity, never filtered events or later arrivals", () => {
  const one = frame("issue_comment", { issue: { number: 7 }, comment: { body: "first" } }, "first", true);
  const two = frame("issue_comment", { issue: { number: 8 }, comment: { body: "other PR" } }, "second", true);
  const { dir, output } = runHook(one + two);
  expect(output).toContain("first");
  expect(output).not.toContain("other PR");
  writeFileSync(join(dir, "sse.jsonl"), one + two + frame("status", { sha: "head", state: "failure" }, "later", false));
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe("first\n");
});

test("check runs whose suite belongs to a sibling run of this workflow stay out of the context", () => {
  const own = ".github/workflows/agent.yml";
  const { output } = runHook([
    // The sibling run announces its check suite before its jobs finish.
    frame("workflow_run", { action: "requested", workflow_run: { id: 90, name: "agent invoke", path: own, head_sha: "head", check_suite_id: 500 } }, "sibling-run"),
    frame("check_run", { action: "completed", check_run: check({ id: 91, name: "agent / agent", conclusion: "skipped", check_suite: { id: 500 } }) }, "sibling"),
    // Another workflow may name its job the same way; its suite is its own.
    frame("check_run", { action: "completed", check_run: check({ id: 92, name: "agent / tests", conclusion: "failure", check_suite: { id: 501 } }) }, "other-workflow"),
    // A suite no workflow run announced stays: unknown provenance must never hide failed CI.
    frame("check_run", { action: "completed", check_run: check({ id: 93, name: "test", check_suite: { id: 502 } }) }, "ci"),
  ].join(""));
  expect(output).not.toContain("agent / agent");
  expect(output).toContain("agent / tests");
  expect(output).toContain("test");
});

test("workflow runs are identified by their path, not their display name", () => {
  const workflow = (path?: string) => ({ id: 90, head_sha: "head", name: "agent invoke", path, conclusion: "failure" });
  const env = { GITHUB_WORKFLOW: "agent invoke" };
  expect(runHook(frame("workflow_run", { action: "completed", workflow_run: workflow(".github/workflows/agent.yml") }), env).output).toBe("");
  for (const path of [".github/workflows/ci.yml", undefined]) {
    const { output } = runHook(frame("workflow_run", { action: "completed", workflow_run: workflow(path) }), env);
    expect(output).toContain("failure");
  }
});

test("check runs without a details URL do not prevent activity delivery", () => {
  const { output } = runHook([
    frame("check_run", { action: "completed", check_run: check({ conclusion: "failure" }) }),
    frame("issue_comment", { issue: { number: 7 }, comment: { body: "Please check this regression" } }),
  ].join(""));
  expect(output).toContain("failure");
  expect(output).toContain("Please check this regression");
});

test("Stop excludes other heads, nonterminal CI, suites, its App and this workflow run", () => {
  const log = [
    frame("check_run", { action: "completed", check_run: check({ head_sha: "other" }) }, "other"),
    frame("check_run", { action: "created", check_run: check() }, "created"),
    frame("check_run", { action: "completed", check_run: check({ name: "code-review" }) }, "review"),
    frame("check_run", { action: "completed", check_run: check({ id: 11 }) }, "job"),
    frame("check_run", { action: "completed", check_run: check({ id: 10 }) }, "check"),
    frame("check_run", { action: "completed", check_run: check({ details_url: "https://github.com/owner/repo/actions/runs/12/job/99" }) }, "run-check"),
    frame("check_run", { action: "completed", check_run: check(), sender: { login: "reviewer[bot]", type: "Bot" } }, "bot"),
    frame("workflow_run", { action: "completed", workflow_run: { id: 12, head_sha: "head" } }, "run"),
    frame("workflow_run", { action: "in_progress", workflow_run: { id: 90, head_sha: "head" } }, "running"),
    frame("workflow_run", { action: "completed", workflow_run: { id: 90, head_sha: "other" } }, "other-run"),
    frame("status", { sha: "head", state: "pending" }, "pending"),
    frame("status", { sha: "other", state: "success" }, "other-status"),
    frame("status", { sha: "head", state: "success", target_url: "https://github.com/owner/repo/actions/runs/12" }, "run-status"),
    frame("check_suite", { action: "completed", check_suite: { head_sha: "head" } }),
  ].join("");
  const { output, dir } = runHook(log);
  expect(output).toBe("");
  expect(existsSync(join(dir, "injected-deliveries.log")) ? readFileSync(join(dir, "injected-deliveries.log"), "utf8") : "").toBe("");
});

test("discussion needs write access, and only review activity admits Bot senders", () => {
  for (const event of ["issue_comment", "pull_request_review", "pull_request_review_comment", "pull_request_review_thread"]) {
    const body = { action: "resolved", pull_request: { number: 7 }, thread: { resolved: true, comments: [{ path: "file.ts", line: 8 }] } };
    expect(runHook(frame(event, body, "no-write", false)).output).toBe("");
    expect(runHook(frame(event, { ...body, sender: bot }, "bot", false)).output.includes(event)).toBe(event !== "issue_comment");
    expect(runHook(frame(event, { ...body, sender: bot }, "bot", false), { REVIEW_EXCLUDE_BOTS: "true" }).output).toBe("");
    expect(runHook(frame(event, body)).output).toContain(event);
    expect(runHook(frame(event, { ...body, pull_request: { number: 8 } })).output).toBe("");
  }
});

test("branch comments match HEAD_SHA, and pushes match HEAD_BRANCH for branches and PRs", () => {
  const comments = frame("commit_comment", { comment: { commit_id: "other", body: "ignore" } }, "old")
    + frame("commit_comment", { comment: { commit_id: "head", body: "keep" } }, "current")
    + frame("commit_comment", { comment: { commit_id: "head", body: "untrusted" } }, "untrusted", false)
    + frame("commit_comment", { sender: bot, comment: { commit_id: "head", body: "automation" } }, "automated");
  const { output } = runHook(comments, { PR_NUMBER: "" });
  expect(output).toContain("keep");
  for (const text of ["ignore", "untrusted", "automation"]) expect(output).not.toContain(text);
  for (const PR_NUMBER of ["", "7"]) {
    const { output } = runHook(frame("push", { ref: "refs/heads/main", after: "wrong" }, "main") + frame("push", { ref: "refs/heads/feature", after: "next" }, "feature"), { PR_NUMBER });
    expect(output).toContain("next");
    expect(output).not.toContain("wrong");
  }
});

test("head changes and draft transitions reach the review, while the events that start one are not replayed", () => {
  const pull = (action: string) => frame("pull_request", { action, number: 7, pull_request: { number: 7, head: { sha: "next" } } });
  for (const action of ["ready_for_review", "synchronize"]) expect(runHook(pull(action)).output).toContain(action);
  expect(runHook(pull("synchronize")).output).toContain("next");
  for (const action of ["opened", "reopened"]) expect(runHook(pull(action)).output).toBe("");
});

test.each(["push", "pull_request"])("%s delivers a return to an earlier head once", event => {
  const change = (sha: string, id: number) => frame(event, event === "push" ? { ref: "refs/heads/feature", after: sha }
    : { action: "synchronize", after: sha, pull_request: { number: 7, head: { sha } } }, `webhook:${id}`);
  const initial = event === "push" ? change("head", 0) : "";
  const { contexts, run } = runLoggedHook(initial + change("a", 1) + change("b", 2) + change("a", 3) + change("a", 3) + change("head", 4));
  expect(contexts.map(c => c.after ?? c.pull_request.head.sha)).toEqual(["a", "b", "a", "head"]);
  expect(run().stdout.toString()).toBe("");
});

test.each(["push", "pull_request"])("%s distinguishes live returns from replays with SHA-based deliveries", event => {
  const delivery = (sha: string) => new Bun.CryptoHasher("sha256")
    .update(event === "push" ? `push:::${sha}:` : `pull_request:synchronize:7:${sha}:`).digest("hex").slice(0, 40);
  const change = (sha: string, receivedAt: number) => {
    const body = event === "push" ? { ref: "refs/heads/feature", after: sha }
      : { action: "synchronize", after: sha, pull_request: { number: 7, head: { sha } } };
    return "data: " + JSON.stringify({ event, delivery: delivery(sha), receivedAt, body: JSON.stringify({ sender: human, ...body }) }) + "\n\n";
  };
  // The seed and its live copy share their hash with every later return to the checkout.
  const seed = change("head", 1) + change("head", 2), first = change("a", 3);
  const { contexts, run } = runLoggedHook(seed + first + change("b", 4) + first + change("a", 5) + change("head", 6) + change("head", 6),
    { ACTIVITY_ID: delivery("head"), EVENT_NAME: event, PR_NUMBER: event === "push" ? "" : "7" });
  expect(contexts.map(c => c.after ?? c.pull_request.head.sha)).toEqual(["a", "b", "a", "head"]);
  expect(run().stdout.toString()).toBe("");
});

test("a synchronize can move the branch away from the checkout before the first push arrives", () => {
  const change = frame("pull_request", { action: "synchronize", after: "next", pull_request: { number: 7, head: { sha: "next" } } }, "webhook:1");
  const back = frame("push", { ref: "refs/heads/feature", before: "next", after: "head" }, "webhook:2");
  const { dir, output, run } = runHook(change);
  expect(output).toContain("next");
  writeFileSync(join(dir, "sse.jsonl"), change + back);
  expect(run().stdout.toString()).toContain("refs/heads/feature");
  expect(run().stdout.toString()).toBe("");
});

test("duplicate live deliveries are deduplicated within one Stop and across Stops", () => {
  const event = frame("issue_comment", { issue: { number: 7 }, comment: { body: "once-only" } }, "same-delivery");
  const { output, run, dir } = runHook(event + event);
  expect(output.match(/once-only/g)).toHaveLength(1);
  expect(run().stdout.toString()).toBe("");
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe("same-delivery\n");
});

test("failed hook output leaves activity replayable", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment",
    { action: "created", issue: { number: 7 }, comment: { body: "replayed" } }, "retry-delivery"));
  const hook = join(scripts, "review-hook.sh");
  const failed = Bun.spawnSync(["bash", "-c", 'bash "$HOOK" >/dev/full'], {
    env: { ...setup.env, HOOK: hook }, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000,
  });
  expect(failed.exitCode).not.toBe(0);
  expect(existsSync(join(setup.dir, "injected-deliveries.log"))).toBe(false);
  const retried = Bun.spawnSync(["bash", hook], {
    env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000,
  });
  expect(retried.exitCode).toBe(0);
  expect(retried.stdout.toString()).toContain("replayed");
  expect(readFileSync(join(setup.dir, "injected-deliveries.log"), "utf8")).toBe("retry-delivery\n");
});

test("a tool round carries new activity before the verdict and leaves nothing for Stop", () => {
  const setup = fixture();
  executable(setup.dir, "gh", '#!/bin/sh\ntouch "$RUNNER_TEMP/legacy-progress-call"\n');
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "mid-turn" } }, "mid-turn"));
  const pre = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: { ...setup.env, CHECK_ID: "10" }, stdin: Buffer.from('{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls"}}'), timeout: 3000 });
  expect(pre.exitCode).toBe(0);
  expect(pre.stdout.toString()).toBe("");
  expect(existsSync(join(setup.dir, "legacy-progress-call"))).toBe(false);
  const round = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"ls"}}'), timeout: 3000 });
  expect(round.exitCode).toBe(0);
  const payload = JSON.parse(round.stdout.toString());
  expect(payload.hookSpecificOutput.hookEventName).toBe("PostToolUse");
  expect(payload.hookSpecificOutput.additionalContext).toContain("mid-turn");
  const stop = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000 });
  expect(stop.exitCode).toBe(0);
  expect(stop.stdout.toString()).toBe("");
});

test.each(["UserPromptSubmit", "Stop"])("%s defers whole events and their receipts across hook calls on an unchanged stream", event => {
  const { dir, env } = fixture(), stop = event === "Stop";
  const long = "界".repeat(stop ? 2000 : 12000);
  const stream = [long, "middle", long].map((body, i) => frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body } }, "webhook:" + i)).join("");
  writeFileSync(join(dir, "sse.jsonl"), stream);
  const run = (hook_event_name: string) => {
    const result = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name })) });
    expect(result.exitCode).toBe(0);
    if (!result.stdout.length) return [];
    const payload = JSON.parse(result.stdout.toString()), message = payload.reason ?? payload.hookSpecificOutput.additionalContext;
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(stop ? 10000 : 65536);
    return message.split("\n").slice(1, -1).map((line: string) => JSON.parse(line).comment.body);
  };
  const receipts = () => readFileSync(join(dir, "injected-deliveries.log"), "utf8").trim().split("\n");
  expect(run(event)).toEqual([long, "middle"]);
  expect(receipts()).toEqual(["webhook:0", "webhook:1"]);
  expect(run(stop ? "Stop" : "PostToolUse")).toEqual([long]);
  expect(receipts()).toEqual(["webhook:0", "webhook:1", "webhook:2"]);
  expect(run("Stop")).toEqual([]);
});

test("the activity that started the run is not injected a second time", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "codex.jsonl"), "");
  // The prompt already names this delivery; the hook must leave it alone and hand over only what is new.
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "the trigger comment" } }, "trigger")
    + frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "newer comment" } }, "later"));
  const hook = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: { ...setup.env, ACTIVITY_ID: "trigger" },
    stdin: Buffer.from('{"hook_event_name":"UserPromptSubmit","prompt":"Continue reviewing PR #7"}'), timeout: 3000 });
  expect(hook.exitCode).toBe(0);
  const payload = JSON.parse(hook.stdout.toString());
  expect(payload.hookSpecificOutput.additionalContext).toContain("newer comment");
  expect(payload.hookSpecificOutput.additionalContext).not.toContain("the trigger comment");
});

test.each([
  ["pull_request_target", "ready_for_review", "converted_to_draft", "f".repeat(40)],
  ["pull_request_review_thread", "resolved", "unresolved", "webhook:first"],
])("the first live copy of a %s trigger is already in the prompt", (event, action, reverse, delivery) => {
  const { dir, env } = fixture();
  executable(dir, "gh", "#!/bin/sh\necho write\n");
  const payload = { action, sender: human, pull_request: { number: 7, updated_at: "2026-12-10T00:00:01Z" }, ...(event.endsWith("thread") && { thread: { node_id: "T", comments: [] } }) };
  writeFileSync(join(dir, "event.json"), JSON.stringify(payload));
  const gate = runGate(dir, { ...env, GITHUB_EVENT_NAME: event });
  const name = /EVENT_NAME=(.*)/.exec(gate)![1], id = /ACTIVITY_ID=(.*)/.exec(gate)![1];
  const seed = frame(name, payload, id), copy = frame(name, { installation: { id: 1 }, ...payload }, delivery);
  const vars = { EVENT_NAME: name, ACTIVITY_ID: id, GITHUB_EVENT_PATH: join(dir, "event.json") };
  const { output, run, dir: temp } = runHook(seed + copy, vars);
  expect(output).toBe("");
  expect(readFileSync(join(temp, "injected-deliveries.log"), "utf8").trim()).toBe(activityId(name, payload, delivery));
  const repeat = frame(name, { ...payload, action: reverse }, "webhook:reverse") + frame(name, payload, "webhook:again");
  writeFileSync(join(temp, "sse.jsonl"), seed + copy + repeat);
  const actions = (output: string) => JSON.parse(output).reason.split("\n").slice(1, -1).map((s: string) => JSON.parse(s).action);
  expect(actions(run().stdout.toString())).toEqual([reverse, action]);
  expect(run().stdout.toString()).toBe("");
  expect(actions(runHook(seed + repeat, vars).output)).toEqual([reverse, action]);
  const incomplete = frame(name, { ...payload, pull_request: { number: 7 }, action: reverse }, "webhook:missing");
  expect(actions(runHook(seed + incomplete + copy, vars).output)).toEqual([reverse, action]);
  expect(actions(runHook(seed + copy + frame(name, payload, "webhook:distinct"), vars).output)).toEqual([action]);
  expect(actions(runHook(seed + copy.replace("00:00:01", "00:00:02"), vars).output)).toEqual([action]);
  const undated = { ...payload, pull_request: { number: 7 } };
  writeFileSync(vars.GITHUB_EVENT_PATH, JSON.stringify(undated));
  const trigger = /ACTIVITY_ID=(.*)/.exec(runGate(dir, { ...env, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: vars.GITHUB_EVENT_PATH }))![1];
  expect(runHook(frame(name, undated, trigger) + frame(name, undated, delivery), { ...vars, ACTIVITY_ID: trigger }).output).toBe("");
});

test("a hosted trigger with a reused delivery hash skips only its first live copy", () => {
  const { dir, env } = fixture(), event = "pull_request", delivery = "f".repeat(40);
  const body = { action: "ready_for_review", sender: human, pull_request: { number: 7, updated_at: "2026-12-10T00:00:01Z" } };
  const vars = { ...env, REVIEW_HOSTED: "true", GITHUB_EVENT_NAME: event, ACTIVITY_ID: delivery, GITHUB_EVENT_PATH: join(dir, "event.json") };
  writeFileSync(vars.GITHUB_EVENT_PATH, JSON.stringify(body));
  const id = /ACTIVITY_ID=(.*)/.exec(runGate(dir, vars))![1];
  const copy = (receivedAt: number) => "data: " + JSON.stringify({ event, delivery, receivedAt, body: JSON.stringify(body) }) + "\n\n";
  const { output, run, dir: temp } = runHook(frame(event, body, id) + copy(1), { GITHUB_EVENT_NAME: event, ACTIVITY_ID: id, GITHUB_EVENT_PATH: vars.GITHUB_EVENT_PATH });
  expect(output).toBe("");
  writeFileSync(join(temp, "sse.jsonl"), copy(1) + copy(2) + copy(1), { flag: "a" });
  expect(run().stdout.toString().match(/ready_for_review/g)).toHaveLength(1);
  writeFileSync(join(dir, "sessions/.github-published-head"), "head\n");
  const queued = (frames: string) => {
    const live = runHook(frames);
    const receipts = readFileSync(join(live.dir, "injected-deliveries.log"), "utf8").trim().split("\n");
    writeFileSync(join(dir, "sessions/.github-deliveries.json"), JSON.stringify(receipts));
    return runGate(dir, vars);
  };
  expect(queued(copy(1))).toContain("SKIP=true");
  expect(queued(copy(1) + copy(2))).not.toContain("SKIP=true");
});

test("the prompt carries queued activity before the first model call", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "the trigger comment" } }, "trigger"));
  const submitted = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: setup.env,
    stdin: Buffer.from('{"hook_event_name":"UserPromptSubmit","prompt":"Continue reviewing PR #7"}'), timeout: 3000 });
  expect(submitted.exitCode).toBe(0);
  const payload = JSON.parse(submitted.stdout.toString());
  // The event that started the run reaches the model with the prompt, not only after its first tool call.
  expect(payload.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
  expect(payload.hookSpecificOutput.additionalContext).toContain("the trigger comment");
});

test.each(["PostToolUse", "UserPromptSubmit", "Stop"])("a subagent %s leaves shared activity for the main review", hook_event_name => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "parent-only" } }, "parent-only"));
  const sub = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: setup.env, stdin: Buffer.from(JSON.stringify({ hook_event_name, agent_id: "child", tool_name: "Bash", tool_input: { command: "ls" } })), timeout: 3000 });
  expect(sub.exitCode).toBe(0);
  expect(sub.stdout.toString()).toBe("");
  expect(existsSync(join(setup.dir, "injected-deliveries.log"))).toBe(false);
  const stop = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000 });
  expect(stop.stdout.toString()).toContain("parent-only");
});

test.each([false, true])("parallel tool rounds serialize delivery with a legacy lock directory: %j", async legacy => {
  const setup = fixture();
  if (legacy) mkdirSync(join(setup.dir, "injected-deliveries.lock"));
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "concurrent" } }, "concurrent", true));
  const rounds = Array.from({ length: 4 }, () => Bun.spawn(["bash", join(scripts, "review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"ls"}}'), stdout: "pipe", stderr: "pipe", timeout: 3000 }));
  const outputs = await Promise.all(rounds.map(async child => {
    const [output, error, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    return output;
  }));
  expect(outputs.filter(output => output.includes("concurrent"))).toHaveLength(1);
  expect(readFileSync(join(setup.dir, "injected-deliveries.log"), "utf8")).toBe("concurrent\n");
  const stop = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000 });
  expect(stop.stdout.toString()).toBe("");
});

async function waitForHookFile(path: string) {
  for (const deadline = performance.now() + 3000; !existsSync(path) && performance.now() < deadline;) await Bun.sleep(5);
  expect(existsSync(path)).toBe(true);
}

function holdHook() {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("issue_comment", { issue: { number: 7 }, comment: { body: "pending" } }, "pending"));
  executable(setup.dir, "jq", `#!/usr/bin/env bash
if [[ "$*" == *review-hook.jq* ]]; then
  printf '%s\\n' "\${HOLD_HOOK:-waiter}" >> "$RUNNER_TEMP/hook-entries"
  if [ "\${HOLD_HOOK:-}" = owner ]; then
    printf '%s\\n' "$$" > "$RUNNER_TEMP/hook-jq-pid"
    : > "$RUNNER_TEMP/hook-ready"
    while [ ! -f "$RUNNER_TEMP/hook-release" ]; do
      [ "$SECONDS" -lt 12 ] || exit 1
      sleep 0.01
    done
    '${realJq}' "$@"
    code=$?
    : > "$RUNNER_TEMP/hook-jq-finished"
    exit "$code"
  fi
fi
exec '${realJq}' "$@"
`);
  const owner = Bun.spawn(["bash", join(scripts, "review-hook.sh")], {
    env: { ...setup.env, HOLD_HOOK: "owner" }, stdin: Buffer.from('{"hook_event_name":"Stop"}'), stdout: "pipe", stderr: "pipe", timeout: 10000,
  });
  const output = new Response(owner.stdout).text(), error = new Response(owner.stderr).text();
  const release = () => writeFileSync(join(setup.dir, "hook-release"), "");
  return { ...setup, owner, output, error, release, async cleanup() {
    release();
    if (owner.exitCode === null) owner.kill("SIGKILL");
    await Promise.all([owner.exited, output, error]);
  } };
}

test.each(["SIGTERM", "SIGKILL"] as const)("a %s owner releases delivery while its read-only child is still alive", async signal => {
  const hook = holdHook();
  try {
    await waitForHookFile(join(hook.dir, "hook-ready"));
    hook.owner.kill(signal);
    expect(await hook.owner.exited).not.toBe(0);
    const orphan = readFileSync(join(hook.dir, "hook-jq-pid"), "utf8").trim();
    expect(Bun.spawnSync(["bash", "-c", 'kill -0 "$1"', "_", orphan]).exitCode).toBe(0);
    expect(existsSync(join(hook.dir, "injected-deliveries.log"))).toBe(false);
    const rounds = Array.from({ length: 4 }, () => Bun.spawn(["bash", join(scripts, "review-hook.sh")], {
      env: hook.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), stdout: "pipe", stderr: "pipe", timeout: 3000,
    }));
    const outputs = await Promise.all(rounds.map(async child => {
      const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code).toBe(0); expect(error).toBe(""); return output;
    }));
    expect(outputs.filter(output => output.includes("pending"))).toHaveLength(1);
    const receipts = readFileSync(join(hook.dir, "injected-deliveries.log"), "utf8");
    const log = readFileSync(join(hook.dir, "injected.log"), "utf8");
    expect(receipts).toBe("pending\n");
    hook.release();
    await waitForHookFile(join(hook.dir, "hook-jq-finished"));
    expect(await hook.output).toBe("");
    expect(readFileSync(join(hook.dir, "injected-deliveries.log"), "utf8")).toBe(receipts);
    expect(readFileSync(join(hook.dir, "injected.log"), "utf8")).toBe(log);
  } finally { await hook.cleanup(); }
});

test("a live owner makes waiters time out without entering or consuming pending activity", async () => {
  const hook = holdHook();
  try {
    await waitForHookFile(join(hook.dir, "hook-ready"));
    const started = performance.now();
    const waiter = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], {
      env: hook.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 7000,
    });
    expect(waiter.exitCode).toBe(1);
    expect(waiter.stderr.toString()).toContain("Timed out waiting for the review hook delivery lock");
    expect(performance.now() - started).toBeGreaterThanOrEqual(4500);
    expect(waiter.stdout.toString()).toBe("");
    expect(readFileSync(join(hook.dir, "hook-entries"), "utf8")).toBe("owner\n");
    expect(existsSync(join(hook.dir, "injected-deliveries.log"))).toBe(false);
    expect(existsSync(join(hook.dir, "injected.size"))).toBe(false);
    hook.owner.kill("SIGKILL");
    await hook.owner.exited;
    const retried = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], {
      env: hook.env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), timeout: 3000,
    });
    expect(retried.exitCode).toBe(0);
    expect(retried.stdout.toString()).toContain("pending");
    expect(readFileSync(join(hook.dir, "injected-deliveries.log"), "utf8")).toBe("pending\n");
  } finally { await hook.cleanup(); }
}, 10000);

test("activity links drop this repository's prefix and keep external ones", () => {
  const log = [
    frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "inside", html_url: "https://github.com/owner/repo/pull/7#issuecomment-1" } }, "inside"),
    frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "other repo", html_url: "https://github.com/owner/repo2/pull/7#issuecomment-2" } }, "other"),
    frame("check_run", { action: "completed", check_run: check({ details_url: "https://ci.example.test/run/1" }) }, "external"),
  ].join("");
  const { output } = runHook(log);
  expect(output).toContain('\\"html_url\\":\\"/pull/7#issuecomment-1\\"');
  expect(output).toContain('\\"html_url\\":\\"https://github.com/owner/repo2/pull/7#issuecomment-2\\"');
  expect(output).toContain('\\"details_url\\":\\"https://ci.example.test/run/1\\"');
});

test("an edited pull request title and body reach the review", () => {
  const { output } = runHook(frame("pull_request", { action: "edited", pull_request: { number: 7, title: "New title", body: "New description", head: { sha: "head" } },
    changes: { title: { from: "Old title" }, body: { from: "Old body" } } }, "edit"));
  expect(output).toContain('\\"title\\":\\"New title\\"');
  expect(output).toContain('\\"body\\":\\"New description\\"');
});

test.each([null, ""])("clearing a PR description preserves an explicit empty body (%j)", (body) => {
  const { output } = runHook(frame("pull_request", { action: "edited", pull_request: { number: 7, title: "Unchanged title", body, head: { sha: "head" } },
    changes: { body: { from: "Old description" } } }, "clear-description"));
  const activity = JSON.parse(JSON.parse(output).reason.split("\n")[1]);
  expect(activity.pull_request.body).toBe("");
  expect(activity.pull_request).not.toHaveProperty("title");
});

test("a title edit delivers only the title under the editor’s name", () => {
  const pull_request = { number: 7, title: "Updated title", body: "Contributor’s description", head: { sha: "head" } };
  const { contexts } = runLoggedHook(frame("pull_request", { action: "edited", pull_request, changes: { title: { from: "Old title" } } }));
  expect(contexts[0].pull_request).toEqual({ number: 7, title: "Updated title", head: { sha: "head" } });
});

test("a truncated edit says so instead of hiding the change", () => {
  const body = "x".repeat(2000) + "TAIL";
  const { output } = runHook(frame("pull_request", { action: "edited", pull_request: { number: 7, title: "t".repeat(201), body, head: { sha: "head" } },
    changes: { title: { from: "Short title" }, body: { from: "Short body" } } }, "long-edit"));
  expect(output).toContain("truncated at 2000 of 2004 characters");
  expect(output).not.toContain("TAIL");
  expect(output).toContain("truncated at 200 of 201 characters");
});

test("another app's review activity reaches the review, while its issue comments do not", () => {
  const other = { login: "coderabbitai[bot]", type: "Bot" };
  const review = (sender: object, text: string) => frame("pull_request_review_comment", { action: "created", pull_request: { number: 7 }, comment: { path: "a.ts", line: 3, body: text }, sender }, "bot-review", false);
  const included = runHook(review(other, "bot finding")).output;
  expect(included).toContain("bot finding");
  expect(included).toContain('\\"type\\":\\"Bot\\"');
  expect(runHook(review({ login: "reviewer[bot]", type: "Bot" }, "own finding")).output).toBe("");
  expect(runHook(review(human, "stranger finding")).output).toBe("");
  expect(runHook(frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "bot chatter" }, sender: other }, "bot-chatter", false)).output).toBe("");
});

test("a failed context write leaves the event available for the next Stop", async () => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "sse.jsonl"), frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "pending-event" } }, "pending-event", true));
  const child = Bun.spawn(["bash", join(scripts, "review-hook.sh")], { env, stdin: Buffer.from('{"hook_event_name":"Stop"}'), stdout: "pipe", stderr: "pipe" });
  await child.stdout.cancel();
  expect(await child.exited).not.toBe(0);
  const retry = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
  expect(retry.exitCode).toBe(0);
  expect(retry.stdout.toString()).toContain("pending-event");
});

test("CI wait paginates, excludes both owned IDs and only its own App review check", () => {
  const { result, dir, calls } = runCI([{ pages: [
    { check_runs: [check({ id: 10, status: "in_progress" }), check({ id: 11, status: "in_progress" }), check({ id: 12, name: "code-review", app: { slug: "reviewer" }, status: "in_progress" })] },
    { check_runs: [check({ name: "code-review", app: { slug: "other-reviewer" }, conclusion: "failure" }), check()] },
  ] }]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("code-review: failure\ntest: success\n");
  expect(calls).toBe(1);
  expect(existsSync(join(dir, "jq-calls"))).toBe(true);
  expectTailReleased(dir);
});

const selfRun = { id: 12, workflow_id: 42, head_sha: "head", repository: { full_name: "owner/repo" } };

test("a review can stop following a newer head only when that PR has its own live successor", () => {
  const { dir } = fixture();
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", ...args], { cwd: dir });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString().trim();
  };
  git("init", "-q");
  const tree = git("write-tree"), original = git("commit-tree", tree, "-m", "original"), next = git("commit-tree", tree, "-p", original, "-m", "next");
  const env = { GIT_DIR: join(dir, ".git"), HEAD_SHA: original, BASE: "main", PR_STATE: "open", GITHUB_REPOSITORY_ID: "1",
    AGENT: "false", OVERRIDE_INSTRUCTIONS: "", WAIT_CI_TIMEOUT: "2" };
  const repo = { id: 1 }, pr = { number: 7, head: { repo, ref: "feature", sha: next }, base: { repo, ref: "main" } };
  const run = { ...selfRun, id: 13, head_sha: next, head_branch: "feature", head_repository: selfRun.repository, event: "pull_request_target", status: "pending", conclusion: null, pull_requests: [pr] };
  const page = (runs: object[], count = runs.length) => ({ pages: [{ total_count: count, workflow_runs: runs }] });
  const lookup = { pages: [{ workflow_id: 42 }] }, done = { pages: [{ check_runs: [check()] }] };
  const wait = (listing: CIResponse, values = {}, args: string[] = []) => runCI([done], "", args, { ...env, ...values }, [listing, lookup], next);
  const yielded = wait(page([run]));
  expect(yielded.result.exitCode).toBe(2);
  expect(yielded.result.stderr.toString()).toContain("successor");
  expect(yielded.calls).toBe(0);
  expect(existsSync(yielded.env.GITHUB_ENV)).toBe(false);
  const others = [{ workflow_id: 43 }, { event: "schedule" }, { status: "completed" }, { pull_requests: [] }, { pull_requests: [pr, pr] },
    { pull_requests: [{ ...pr, number: 8 }] }, { pull_requests: [{ ...pr, head: { ...pr.head, sha: original } }] }, { head_repository: { full_name: "fork/repo" } }];
  const unrelated = page(others.map((change, i) => ({ ...run, id: i + 20, ...change })));
  const late = runCI([{ pages: [{ check_runs: [check({ status: "in_progress" })] }] }], frame("status", { sha: next }), [], env, [unrelated, lookup, page([run])], next);
  expect(late.result.exitCode).toBe(2);
  expect(late.calls).toBe(1);
  expectTailReleased(late.dir);
  for (const listing of [page([]), page([{ ...run, id: 11 }]), page([run], 2), page([run, run])]) {
    expect(wait(listing).result.stdout.toString()).toBe("test: success\n");
  }
  for (const values of [{ HEAD_SHA: next }, { HEAD_SHA: git("commit-tree", tree, "-m", "unrelated") }, { AGENT: "true" }, { OVERRIDE_INSTRUCTIONS: "custom" }]) {
    expect(wait(page([run]), values).result.stdout.toString()).toBe("test: success\n");
  }
  expect(wait(page([run]), {}, [".", "pass"]).result.stdout.toString()).toBe("test: success\n");
  expect(runCI([done], "", [], { ...env, REVIEW_HOSTED: "true" }, [page([run])], next).result.stdout.toString()).toBe("test: success\n");
}, 15000);

test("CI wait resolves its workflow on a later page and refreshes queued runs on wake", () => {
  const queued = { id: 1, workflow_id: 42, check_suite_id: 7 };
  const { result, dir } = runCI([
    { pages: [{ check_runs: [check({ status: "in_progress" })] }] },
    { pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] },
  ], frame("status", { sha: "head" }), [".", "pass"], { WAIT_CI_TIMEOUT: "3" }, [
    { pages: [{ total_count: 2, workflow_runs: [{ id: 3 }] }, { total_count: 2, workflow_runs: [selfRun] }] },
    { pages: [{ total_count: 2, workflow_runs: [selfRun, queued] }] },
  ]);
  expect(result.exitCode).toBe(0);
  const calls = readFileSync(join(dir, "gh-args"), "utf8");
  expect(calls).not.toContain("actions/runs/12");
  expect(calls.match(/runs\?head_sha=/g)).toHaveLength(2);
});

test.each([
  [selfRun, selfRun], [{ ...selfRun, head_sha: "older" }], [{ ...selfRun, repository: { full_name: "other/repo" } }], [{ ...selfRun, workflow_id: "42" }],
].map(runs => ({ runs })))("CI wait falls back on uncertain run identity %j", ({ runs }) => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check()] }] }], "", [], {}, [{ pages: [{ total_count: runs.length, workflow_runs: runs }] }]);
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(dir, "gh-args"), "utf8")).toContain("actions/runs/12");
});

test("another run of this workflow is excluded without a separate Actions token", () => {
  const { result, dir, calls } = runCI([
    { pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] },
  ], "", [".", "pass"], { WAIT_CI_TIMEOUT: "1" }, [
    { pages: [{ workflow_runs: [{ id: 1, workflow_id: 42, check_suite_id: 7 }] }] },
    { pages: [{ workflow_id: 42 }] },
  ]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("test: success\n");
  expect(calls).toBe(1);
});

test("a queued check from another workflow still blocks the wait", () => {
  const { result, dir } = runCI([
    { pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 9 } })] }] },
  ], "", [".", "pass"], { WAIT_CI_TIMEOUT: "1" }, [
    { pages: [{ workflow_runs: [{ id: 1, workflow_id: 42, check_suite_id: 7 }] }] },
    { pages: [{ workflow_id: 42 }] },
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("No CI checks matching");
  expectTailReleased(dir);
});

test("this run's own other jobs are still CI", () => {
  const { result, dir } = runCI([
    { pages: [{ check_runs: [check({ conclusion: "failure", check_suite: { id: 7 } }), check({ id: 101, status: "queued", check_suite: { id: 8 } })] }] },
  ], "", [".", "pass"], { WAIT_CI_TIMEOUT: "1" }, [
    { pages: [{ total_count: 2, workflow_runs: [{ ...selfRun, check_suite_id: 7 }, { id: 1, workflow_id: 42, check_suite_id: 8 }] }] },
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("test: failure\n");
  expectTailReleased(dir);
});

test.each(["workflow", "runs"])("unreadable %s keeps queued checks in the wait", (lookup) => {
  const workflowResponses = lookup === "workflow"
    ? [{ pages: [{ workflow_runs: [] }] }, { error: "HTTP 403: Actions unavailable" }]
    : [{ pages: [{ workflow_runs: [{ id: 1, workflow_id: 42, check_suite_id: 7 }] }], error: "HTTP 502: later page failed" }];
  const { result, dir } = runCI([
    { pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] },
  ], "", [".", "pass"], { WAIT_CI_TIMEOUT: "1" }, workflowResponses);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("No CI checks matching");
  if (lookup === "workflow") expect(result.stdout.toString()).toContain("other runs are not readable");
  expectTailReleased(dir);
});

test("unavailable Actions access still allows completed CI to pass", () => {
  const denied = { error: "HTTP 403: Actions unavailable" };
  const { result } = runCI([{ pages: [{ check_runs: [check()] }] }], "", [".", "pass"], {}, [denied, denied]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("other runs are not readable");
  expect(result.stdout.toString()).toContain("test: success");
});

test("zero matching checks waits for an SSE event instead of succeeding vacuously", () => {
  const { result, calls, dir } = runCI([{ pages: [{ check_runs: [check({ name: "unrelated" })] }] }, { pages: [{ check_runs: [check()] }] }],
    frame("check_run", { action: "completed", check_run: check() }), ["^test$"]);
  expect(result.exitCode).toBe(0);
  expect(calls).toBe(2);
  expect(result.stdout.toString()).toBe("test: success\n");
  expectTailReleased(dir);
});

test("a pending check on a later page waits, and unrelated events do not trigger requests", () => {
  const { result, calls, dir } = runCI([
    { pages: [{ check_runs: [check()] }, { check_runs: [check({ id: 101, status: "in_progress" })] }] },
    { pages: [{ check_runs: [check(), check({ id: 101 })] }] },
  ], frame("check_run", { check_run: check({ head_sha: "other" }) }, "wrong-head")
    + frame("check_suite", { check_suite: { head_sha: "head" } }, "suite")
    + frame("check_run", { action: "completed", check_run: check({ id: 101 }) }, "complete"));
  expect(result.exitCode).toBe(0);
  expect(calls).toBe(2);
  expectTailReleased(dir);
});

test("buffered CI notifications share a refresh without hiding replay gaps", () => {
  const pending = { pages: [{ check_runs: [check({ status: "in_progress" })] }] };
  const events = frame("status", { sha: "head" }).repeat(5) + frame("workflow_run", { workflow_run: { head_sha: "other" } });
  // Older Bash still handles each notification individually. A busy buffer must still yield to a fresh API read.
  const modern = Bun.spawnSync(["bash", "-c", "(( BASH_VERSINFO[0] >= 5 ))"]).success;
  for (const extra of ["", ": ping\n".repeat(65)]) {
    const { result, calls, dir } = runCI(Array(6).fill(pending), events + extra + ": review-replay-gap\n", [], { WAIT_CI_TIMEOUT: "5" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("lost replay continuity");
    expect(calls).toBe(modern ? (extra ? 2 : 1) : 6);
    expectTailReleased(dir);
  }
});

test("a partial line at the end of a burst survives the next API read", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", `#!/usr/bin/env bash
case "$2" in
  */actions/runs\\?*) echo '{"workflow_runs":[]}' ;;
  */actions/runs/*) echo '{"workflow_id":42}' ;;
  *) if [ -e "$RUNNER_TEMP/first" ]; then touch "$RUNNER_TEMP/refreshed"; fi
     touch "$RUNNER_TEMP/first"; echo '{"check_runs":[]}' ;;
esac`);
  executable(dir, "tail", `#!/usr/bin/env bash
echo "$$" > "$RUNNER_TEMP/tail-pid"
printf '%s' '${frame("status", { sha: "head" })}: review-replay'
while [ ! -e "$RUNNER_TEMP/refreshed" ]; do sleep 0.02; done
echo '-gap'`);
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), "head"], { env: { ...env, WAIT_CI_TIMEOUT: "4" }, timeout: 6000 });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("lost replay continuity");
  expectTailReleased(dir);
});

test("API errors, including failure after a partial page, fail visibly and release tail", () => {
  for (const pages of [undefined, [{ check_runs: [check()] }]]) {
    const { result, calls, dir } = runCI([{ pages, error: "HTTP 502: later page failed" }]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("HTTP 502");
    expect(result.stderr.toString()).toContain("Could not read CI checks");
    expect(calls).toBe(1);
    expectTailReleased(dir);
  }
});

test("pass mode rejects failed checks while the default waits only for completion", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "success", "neutral", "skipped"]) {
    const { result, dir } = runCI([{ pages: [{ check_runs: [check({ conclusion })] }] }], "", [".", "pass"]);
    expect(result.exitCode).toBe(["success", "neutral", "skipped"].includes(conclusion) ? 0 : 1);
    expectTailReleased(dir);
  }
  expect(runCI([{ pages: [{ check_runs: [check({ conclusion: "failure" })] }] }]).result.exitCode).toBe(0);
});

test("an empty check list proceeds when the caller allows it", () => {
  const r = runCI([{ pages: [{ check_runs: [] }] }], "", [".", "pass"], { WAIT_CI_ALLOW_EMPTY: "1" });
  expect(r.result.exitCode).toBe(0);
  expect(r.calls).toBe(1);
});

test("TERM interrupts an event wait and reaps its tail child", async () => {
  const { dir, env } = fixture();
  executable(dir, "gh", "#!/usr/bin/env bash\nprintf '{\"check_runs\":[]}\\n'\n");
  executable(dir, "tail", `#!/usr/bin/env bash\nprintf '%s' "$$" > "$RUNNER_TEMP/tail-pid"\nprintf 'tail-ready\\n' >&2\nexec '${realTail}' "$@"\n`);
  executable(dir, "jq", `#!/usr/bin/env bash\n'${realJq}' "$@"\nstatus=$?\nif [[ "$*" == *'length > 0'* ]]; then printf 'waiting\\n' >&2; fi\nexit "$status"\n`);
  const child = Bun.spawn(["bash", join(scripts, "wait-ci.sh"), "head"], { env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
  try {
    const reader = child.stderr.getReader();
    let stderr = "";
    while (!stderr.includes("tail-ready") || !stderr.includes("waiting")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`wait exited before readiness: ${stderr}`);
      stderr += new TextDecoder().decode(chunk.value);
    }
    reader.releaseLock();
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    expectTailReleased(dir);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
  }
});

test("an ended tail fails instead of spinning on EOF", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", "#!/usr/bin/env bash\nprintf '{\"check_runs\":[]}\\n'\n");
  executable(dir, "tail", '#!/usr/bin/env bash\nprintf "%s" "$$" > "$RUNNER_TEMP/tail-pid"\n');
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), "head"], { env, timeout: 3000 });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("CI event stream closed before checks completed");
  expectTailReleased(dir);
});

test.each(["heartbeat", "silence"])("CI deadline remains bounded during %s", (mode) => {
  const { dir, env } = fixture();
  executable(dir, "gh", '#!/usr/bin/env bash\nprintf \'{"check_runs":[]}\\n\'\n');
  executable(dir, "tail", `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RUNNER_TEMP + "/tail-pid", String(process.pid));\nsetInterval(() => { ${mode === "heartbeat" ? 'console.log(": ping")' : ''} }, 50);\n`);
  // Bash's whole-second clock can exhaust a 1s budget before the child even writes its PID near a clock boundary.
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), "head"], { env: { ...env, WAIT_CI_TIMEOUT: "2" }, timeout: 4000 });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("within 2s");
  expectTailReleased(dir);
});

test("heartbeats do not re-read the API, while a recovery frame does", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", `#!${process.execPath}\nimport { appendFileSync, existsSync, writeFileSync } from "node:fs";\nif (process.argv[3].includes("/actions/runs")) { console.log(JSON.stringify(process.argv[3].includes("?") ? { workflow_runs: [] } : { workflow_id: 42 })); process.exit(0); }\nconst dir = process.env.RUNNER_TEMP;\nconst marker = dir + "/checked";\nif (existsSync(marker) && !existsSync(dir + "/recovery")) { console.error("API read before recovery"); process.exit(1); }\nappendFileSync(dir + "/gh-calls", "call\\n");\nconsole.log(JSON.stringify({ check_runs: existsSync(marker) ? [${JSON.stringify(check())}] : [] }));\nwriteFileSync(marker, "yes");\n`);
  executable(dir, "tail", `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.RUNNER_TEMP + "/tail-pid", String(process.pid));\nlet pings = 0;\nsetInterval(() => { if (++pings === 3) { writeFileSync(process.env.RUNNER_TEMP + "/recovery", "yes"); console.log("event: subscription_recovery"); } else console.log(": ping"); }, 50);\n`);
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), "head"], { env: { ...env, WAIT_CI_TIMEOUT: "2" }, timeout: 4000 });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("test: success");
  // Only the opening read and the one the recovery frame asks for reach the API.
  expect(readFileSync(join(dir, "gh-calls"), "utf8").trim().split("\n")).toHaveLength(2);
  expectTailReleased(dir);
});

test("a dead subscription still reconciles with the API before the deadline", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", `#!${process.execPath}\nimport { existsSync, writeFileSync } from "node:fs";\nif (process.argv[3].includes("/actions/runs")) { console.log(JSON.stringify(process.argv[3].includes("?") ? { workflow_runs: [] } : { workflow_id: 42 })); process.exit(0); }\nconst dir = process.env.RUNNER_TEMP;\nconst marker = dir + "/checked";\nconsole.log(JSON.stringify({ check_runs: existsSync(marker) ? [${JSON.stringify(check())}] : [] }));\nwriteFileSync(marker, "yes");\n`);
  // The subscriber gave up and said so on the stream; nothing will announce the checks it never delivered.
  writeFileSync(join(dir, "sse.jsonl"), frame("subscription_recovery", { reason: "subscription_failed", status: "1" }, "stopped"));
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), "head"], { env: { ...env, WAIT_CI_TIMEOUT: "4" }, timeout: 6000 });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("test: success");
});

test("a dead subscription and closed tail delay API retries", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[3].includes("/actions/runs")) { console.log(JSON.stringify(process.argv[3].includes("?") ? { workflow_runs: [] } : { workflow_id: 42 })); process.exit(0); }
const path = process.env.RUNNER_TEMP + "/calls";
const calls = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
calls.push(Date.now()); writeFileSync(path, JSON.stringify(calls));
console.log(JSON.stringify({ check_runs: calls.length >= 4 ? [${JSON.stringify(check())}] : [] }));
`);
  executable(dir, "tail", `#!/usr/bin/env bash\nprintf '%s' "$$" > "$RUNNER_TEMP/tail-pid"\ncat "$RUNNER_TEMP/sse.jsonl"\n`);
  writeFileSync(join(dir, "sse.jsonl"), `event: subscription_recovery\n` + frame("subscription_recovery", { reason: "subscription_failed", status: "1" }, "stopped"));
  const result = Bun.spawnSync(["bash", join(scripts, "wait-ci.sh"), "head"], { env: { ...env, WAIT_CI_TIMEOUT: "6" }, timeout: 8000 });
  expect(result.exitCode).toBe(0);
  const calls = JSON.parse(readFileSync(join(dir, "calls"), "utf8"));
  expect(calls).toHaveLength(4);
  expect(calls[3] - calls[2]).toBeGreaterThanOrEqual(1000);
  expectTailReleased(dir);
});

function parseFrames(input: string) {
  const result = Bun.spawnSync(["awk", "-f", join(scripts, "sse-frames.awk")], { stdin: Buffer.from(input) });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

test("SSE only commits blank-line-terminated frames and discards reconnect fragments", () => {
  const first = frame("status", { sha: "head", state: "success" }, "first");
  const next = frame("status", { sha: "head", state: "failure" }, "next");
  for (const fragment of ["id: next", "id: next\n", "id: next\ndata: {", next.slice(0, -1)]) {
    const committed = parseFrames(first + fragment);
    expect(committed).toBe(first);
    expect([...committed.matchAll(/^id: (.*)$/gm)].at(-1)?.[1]).toBe("first");
    expect(committed + parseFrames(next)).toBe(first + next);
  }
  expect(parseFrames(first.replaceAll("\n", "\r\n"))).toBe(first);
});

test("a failed SSE write fails the parser", async () => {
  const { env } = fixture();
  const child = Bun.spawn(["bash", join(scripts, "sse-frames.sh")], {
    env, stdin: Buffer.from(frame("status", { sha: "head", state: "success" }, "unwritten")), stdout: "pipe", stderr: "pipe",
  });
  await child.stdout.cancel();
  expect(await child.exited).not.toBe(0);
});

test("SSE frames reach readers while the connection remains open", async () => {
  const { dir, env } = fixture(), response = join(dir, "response");
  const event = frame("status", { sha: "head", state: "success" }, "live");
  const child = Bun.spawn(["bash", join(scripts, "sse-frames.sh"), response], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write("HTTP/2 200\r\ncontent-type: text/event-stream\r\n\r\n" + event);
  child.stdin.flush();
  try {
    const reader = child.stdout.getReader();
    const output = (async () => { let text = ""; while (!text.includes(event)) { const chunk = await reader.read(); if (chunk.done) break; text += new TextDecoder().decode(chunk.value); } return text; })();
    expect(await Promise.race([output, Bun.sleep(3000).then(() => "timeout")])).toBe(event);
    expect(readFileSync(response, "utf8")).toBe("200 text/event-stream\n");
  } finally {
    child.stdin.end();
    child.kill();
    await child.exited;
  }
});

test("HTTP framing skips informational headers before accepting an HTTP/2 event stream", () => {
  const { dir, env } = fixture(), response = join(dir, "response");
  const event = frame("status", { sha: "head", state: "success" }, "accepted");
  const headers = "HTTP/1.1 103 Early Hints\r\nLink: </asset>\r\n\r\nHTTP/2 200\r\ncOnTeNt-TyPe: Text/Event-Stream ; charset=utf-8\r\n\r\n";
  const result = Bun.spawnSync(["bash", join(scripts, "sse-frames.sh"), response], { env, stdin: Buffer.from(headers + event) });
  expect(result.exitCode).toBe(0); expect(result.stdout.toString()).toBe(event);
  expect(readFileSync(response, "utf8")).toBe("200 text/event-stream\n");
});

test("HTTP framing accepts a broker error without whitespace after the colon", () => {
  const { dir, env } = fixture(), response = join(dir, "response");
  const headers = "HTTP/1.1 500 Internal Server Error\r\nx-review-error:do_read_limit\r\n\r\n";
  const result = Bun.spawnSync(["bash", join(scripts, "sse-frames.sh"), response], { env, stdin: Buffer.from(headers) });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(response, "utf8")).toBe("500 do_read_limit\n");
});

test("the subscription survives 360 HTTP failures and stops all its own children", async () => {
  const { dir, env } = fixture();
  executable(dir, "sleep", "#!/usr/bin/env bash\nexit 0\n");
  let requests = 0, lastRequest = performance.now();
  const cursors: (string | null)[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    lastRequest = performance.now();
    requests++; cursors.push(request.headers.get("last-event-id"));
    if (requests <= 360) return new Response("UNAVAILABLE BODY MUST NOT BECOME AN EVENT", { status: 503 });
    return new Response(requests === 361 ? frame("status", { sha: "head", state: "success" }, "restored") : new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": ping\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const child = Bun.spawn(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: `${server.url}?fixture=1` }, stdout: "pipe", stderr: "pipe" });
  try {
    // Each retry starts curl and a parser. Catch stalls promptly even on slow hosts and leave time for cleanup.
    const deadline = performance.now() + 90_000;
    while (requests < 362 && child.exitCode === null && performance.now() < Math.min(deadline, lastRequest + 5_000)) await Bun.sleep(10);
    expect(requests).toBeGreaterThanOrEqual(362);
    expect(cursors.every(cursor => cursor === null)).toBe(true);
    const log = readFileSync(join(dir, "sse.jsonl"), "utf8");
    expect(log).toContain("connection_failed"); expect(log).toContain("restored"); expect(log).not.toContain("UNAVAILABLE BODY");
    expect(readFileSync(join(dir, "sse.err"), "utf8")).toContain("503");
    const rows = Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString().trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
    const owned = new Set([child.pid]);
    for (let count = 0; count !== owned.size;) { count = owned.size; for (const [pid, parent] of rows) if (owned.has(parent!)) owned.add(pid!); }
    expect(owned.size).toBeGreaterThanOrEqual(4); // subscriber, curl, parser wrapper, awk
    const pipes = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith("sse.")).map(entry => entry.name);
    child.kill("SIGTERM"); expect(await child.exited).toBe(143);
    for (const pid of owned) {
      let alive = true;
      for (const end = performance.now() + 2000; alive && performance.now() < end; await Bun.sleep(5)) {
        try { process.kill(pid, 0); } catch (error: any) { if (error.code !== "ESRCH") throw error; alive = false; }
      }
      expect(alive).toBe(false);
    }
    for (const pipe of pipes) expect(existsSync(join(dir, pipe))).toBe(false);
    expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).not.toContain("subscription_failed");
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; server.stop(true); }
}, 100_000);

test.each([false, true])("a failed stream writer records a visible terminal failure with curl still running: %j", running => {
  const { dir, env } = fixture();
  executable(dir, "curl", `#!/usr/bin/env bash\n${running ? `exec '${realSleep}' 60` : "exit 0"}\n`);
  executable(dir, "awk", "#!/usr/bin/env bash\nexit 1\n");
  const child = Bun.spawnSync(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: "https://example.test/?fixture=1" }, timeout: 3000 });
  expect(child.exitCode).toBe(1);
  expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).toContain("subscription_failed");
});

test("a live reconnect reconciles the whole outage and a later disconnect is fresh activity", async () => {
  const { dir, env } = fixture();
  executable(dir, "sleep", `#!/usr/bin/env bash\nexec '${realSleep}' 0.02\n`);
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let requests = 0, reconnect!: (response: Response) => void;
  const response = () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    streams.push(controller);
    controller.enqueue(new TextEncoder().encode(": ping\n\n"));
  } }), { headers: { "content-type": "text/event-stream" } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    if (requests === 1) return response();
    return new Promise<Response>(resolve => { reconnect = resolve; });
  } });
  const child = Bun.spawn(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: `${server.url}?fixture=1` }, stdout: "pipe", stderr: "pipe" });
  const log = () => readFileSync(join(dir, "sse.jsonl"), "utf8");
  const sseResponse = () => readFileSync(join(dir, "sse-response"), "utf8").trim();
  const until = async (condition: () => boolean) => {
    for (const deadline = performance.now() + 2000; !condition() && performance.now() < deadline;) await Bun.sleep(5);
    expect(condition()).toBe(true);
  };
  const hook = () => {
    const result = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  try {
    await until(() => log().includes(": ping"));
    expect(sseResponse()).toBe("200 text/event-stream");
    expect(log()).not.toContain("subscription_recovery");
    streams[0]!.close();
    await until(() => requests === 2 && log().includes("connection_failed"));
    expect(sseResponse()).toBe("");
    expect(hook()).toContain("connection_failed");
    expect(hook()).toBe("");
    // The first recovery read happened before the new connection was established.
    reconnect(response());
    await until(() => log().includes("connection_restored"));
    expect(sseResponse()).toBe("200 text/event-stream");
    expect(child.exitCode).toBeNull();
    expect(hook()).toContain("connection_restored");
    expect(hook()).toBe("");
    streams[1]!.close();
    await until(() => log().split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(JSON.parse(line.slice(6)).body)).filter(body => body.reason === "connection_failed").length === 2);
    expect(hook()).toContain("connection_failed");
    expect(hook()).toBe("");
  } finally { child.kill("SIGTERM"); await child.exited; server.stop(true); }
});

test("a cached outage receipt cannot hide a new run failing to connect", () => {
  const { dir, env } = fixture();
  executable(dir, "curl", "#!/usr/bin/env bash\nexit 22\n");
  executable(dir, "sleep", '#!/usr/bin/env bash\nkill -TERM "$PPID"\n');
  for (const [GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT] of [["12", "1"], ["13", "1"], ["13", "2"]]) {
    writeFileSync(join(dir, "sse.jsonl"), "");
    const current = { ...env, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, EVENTS_URL: "https://example.test/?fixture=1" };
    const subscription = Bun.spawnSync(["bash", join(scripts, "subscribe.sh")], { env: current, timeout: 3000 });
    expect(subscription.exitCode).toBe(143);
    const run = () => Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { env: current, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
    const result = run(); expect(result.exitCode).toBe(0); expect(result.stdout.toString()).toContain("connection_failed");
    expect(run().stdout.toString()).toBe("");
  }
});

test.each(["html", "streaming html", "wrong type with SSE bytes", "no headers", "empty SSE", "SSE timeout"])("the subscriber distinguishes %s from a failed response", async mode => {
  const { dir, env } = fixture();
  executable(dir, "curl", `#!/usr/bin/env bash\nexec '${realCurl}' "$@" ${mode === "streaming html" ? "" : "--max-time 0.1"}\n`);
  executable(dir, "sleep", '#!/usr/bin/env bash\nprintf "%s\\n" "$1" >> "$RUNNER_TEMP/delays"\n[ "$(wc -l < "$RUNNER_TEMP/delays")" -lt 2 ] || kill -TERM "$PPID"\n');
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    if (mode === "no headers") return new Promise<Response>(() => {});
    if (mode === "html") return new Response("<html>Service unavailable</html>", { headers: { "content-type": "text/html" } });
    if (mode === "streaming html") return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("<html>Service unavailable")); } }), { headers: { "content-type": "text/html" } });
    if (mode === "wrong type with SSE bytes") return new Response(frame("status", { sha: "head", state: "success" }, "invalid-event"), { headers: { "content-type": "text/plain" } });
    const body = mode === "empty SSE" ? "" : new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": ping\n\n")); } });
    return new Response(body, { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } });
  } });
  const child = Bun.spawn(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: `${server.url}?fixture=1` }, stdout: "pipe", stderr: "pipe", timeout: 3000 });
  try {
    expect(await child.exited).toBe(143);
    expect(readFileSync(join(dir, "delays"), "utf8").trim().split("\n").map(Number)).toEqual([1, 2]);
    const log = readFileSync(join(dir, "sse.jsonl"), "utf8");
    expect(log).toContain("connection_failed");
    expect(log.includes("connection_restored")).toBe(mode === "empty SSE" || mode === "SSE timeout");
    if (mode === "empty SSE") {
      const warning = Bun.spawnSync(["bash", "-ec", 'kill() { :; }\n' + step("Stop the SSE subscription").run], { env: { ...env, SSE_PID: "subscriber" } });
      expect(warning.stdout.toString()).toContain("::warning::SSE subscription encountered an error (repeated early EOF)");
    }
    expect(log).not.toContain("invalid-event"); expect(log).not.toContain("<html>"); expect(log).not.toContain("content-type:");
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; server.stop(true); }
});

test.each([
  ["outage and recovery", [22, 22, 22, 22, 22, 22, 22, 22, 28, 7, 0, 22, 22], [[1, 1], [2, 2], [3, 4], [6, 8], [12, 16], [23, 30], [23, 30], [23, 30], [23, 30], [23, 30], [23, 30], [23, 30], [23, 30]]],
  ["timeouts and EOF", [28, 28, 0], [[1, 1], [2, 2], [3, 4]]],
  ["a single clean EOF", [0], [[1, 1]]],
] as const)("subscription retry delays stay bounded through %s", (_, statuses, bounds) => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "statuses"), statuses.join("\n") + "\n");
  writeFileSync(join(dir, "delays"), "");
  executable(dir, "curl", '#!/usr/bin/env bash\nprintf "HTTP/1.1 200 OK\\r\\nContent-Type: text/event-stream\\r\\n\\r\\n"\ncount=$(wc -l < "$RUNNER_TEMP/delays" 2>/dev/null || echo 0)\nexit "$(sed -n "$((count + 1))p" "$RUNNER_TEMP/statuses")"\n');
  executable(dir, "sleep", `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "$RUNNER_TEMP/delays"\n[ "$(wc -l < "$RUNNER_TEMP/delays")" -lt ${statuses.length} ] || kill -TERM "$PPID"\n`);
  const child = Bun.spawnSync(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: "https://example.test/?fixture=1" }, timeout: 3000 });
  expect(child.exitCode).toBe(143);
  expect(readFileSync(join(dir, "sse.err"), "utf8")).toBe("");
  const delays = readFileSync(join(dir, "delays"), "utf8").trim().split("\n").map(Number);
  expect(delays).toHaveLength(bounds.length);
  for (const [i, [min, max]] of bounds.entries()) { expect(delays[i]!).toBeGreaterThanOrEqual(min); expect(delays[i]!).toBeLessThanOrEqual(max); }
  const log = readFileSync(join(dir, "sse.jsonl"), "utf8");
  const failures = log.split("\n").filter(line => line.startsWith("data: ") && JSON.parse(JSON.parse(line.slice(6)).body).reason === "connection_failed");
  expect(failures).toHaveLength(statuses.length);
  const { output, run } = runHook(log);
  expect(output.match(/connection_failed/g)).toHaveLength(1);
  expect(run().stdout.toString()).toBe("");
});

test("branch subscriptions do not require a PR number", () => {
  const { dir, env } = fixture(), { PR_NUMBER: _, ...branchEnv } = env;
  executable(dir, "curl", '#!/usr/bin/env bash\nprintf "HTTP/1.1 200 OK\\r\\nContent-Type: text/event-stream\\r\\n\\r\\n"\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/curl-args"\nexit 28\n');
  executable(dir, "sleep", '#!/usr/bin/env bash\nkill -TERM "$PPID"\n');
  const child = Bun.spawnSync(["bash", join(scripts, "subscribe.sh")], { env: { ...branchEnv, EVENTS_URL: "https://example.test/?fixture=1" }, timeout: 3000 });
  expect(child.exitCode).toBe(143);
  expect(readFileSync(join(dir, "curl-args"), "utf8")).toContain("&pr=&sha=head&run=12");
});

test("TERM interrupts a long retry delay after the failure becomes visible", async () => {
  const { dir, env } = fixture();
  executable(dir, "curl", "#!/usr/bin/env bash\nexit 22\n");
  executable(dir, "sleep", `#!/usr/bin/env bash\n[ "$1" -ge 20 ] || exit 0\nprintf '%s' "$$" > "$RUNNER_TEMP/sleep-pid"\nexec '${realSleep}' "$1"\n`);
  const child = Bun.spawn(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: "https://example.test/?fixture=1" }, stdout: "pipe", stderr: "pipe" });
  try {
    const marker = join(dir, "sleep-pid");
    for (const deadline = performance.now() + 3000; !existsSync(marker) && performance.now() < deadline;) await Bun.sleep(5);
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).toContain("connection_failed");
    const sleeper = Number(readFileSync(marker, "utf8"));
    child.kill("SIGTERM");
    expect(await Promise.race([child.exited, Bun.sleep(2000).then(() => "timed out")])).toBe(143);
    expect(() => process.kill(sleeper, 0)).toThrow();
    expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).not.toContain("subscription_failed");
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
});

test.each(["", ": ping\n\n", "id: lost", "id: lost\ndata: {}\n"])("subscriptions keep complete frames and ignore legacy cursors after %j", initialResponse => {
  const { dir, env } = fixture();
  const first = frame("status", { sha: "head", state: "success" }, "first");
  const second = frame("status", { sha: "head", state: "failure" }, "second");
  writeFileSync(join(dir, "response-0"), initialResponse!);
  writeFileSync(join(dir, "response-1"), first + second.slice(0, -1));
  writeFileSync(join(dir, "response-2"), second);
  writeFileSync(join(dir, "response-3"), "");
  executable(dir, "curl", `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.RUNNER_TEMP;
const log = dir + "/curl-calls";
const count = existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").length : 0;
appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write("HTTP/1.1 200 OK\\r\\nContent-Type: text/event-stream\\r\\n\\r\\n");
process.stdout.write(readFileSync(dir + "/response-" + count));
process.exit(28);
`);
  executable(dir, "sleep", '#!/usr/bin/env bash\n[ "$(wc -l < "$RUNNER_TEMP/curl-calls")" -lt 4 ] || kill -TERM "$PPID"\n');
  const subscription = step("Subscribe PR updates via SSE").run;
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions/.github-deliveries.json"), JSON.stringify(["old-delivery"]));
  writeFileSync(join(dir, "sessions/.github-cursor"), "legacy-checkpoint");
  writeFileSync(join(dir, "event.json"), JSON.stringify({ action: "created", sender: { login: "collaborator", type: "User" } }));
  const result = Bun.spawnSync(["bash", "-c", subscription + '\nwait "$!" || [ "$?" -eq 143 ]'], { env: { ...env, EVENTS_URL: "https://example.test/events?token=fixture", GITHUB_ENV: join(dir, "github-env"), GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: join(dir, "event.json"), ACTIVITY_ID: "seed", ACTIVITY_WRITER: "true" }, timeout: 3000 });
  expect(result.exitCode).toBe(0);
  const log = readFileSync(join(dir, "sse.jsonl"), "utf8");
  expect(log.startsWith("id: seed\nevent: issue_comment\ndata: {")).toBe(true);
  expect(log).toContain(first); expect(log).toContain(second);
  expect(log.match(/id: second/g)).toHaveLength(1);
  expect(existsSync(join(dir, "sse.cursor"))).toBe(false);
  const calls = readFileSync(join(dir, "curl-calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls).toHaveLength(4);
  for (const args of calls) {
    expect(args.some((arg: string) => arg.startsWith("Last-Event-ID:"))).toBe(false);
    expect(args).not.toContain("--max-time");
    // A stream that stops sending pings is dead even if its socket stays open.
    expect(args).toContain("--speed-time");
    expect(args).toContain("https://example.test/events?token=fixture&pr=7&sha=head&run=12&review_replay=1");
  }
});

test("the trigger webhook is seeded in the same shape the broker relays", () => {
  const { dir, env } = fixture();
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "event.json"), JSON.stringify({ action: "created", sender: human, issue: { number: 7, pull_request: {} }, comment: { id: 1, body: "hi" } }));
  const body = Bun.spawnSync(["jq", "-c", ".", join(dir, "event.json")]).stdout.toString().trim();
  const delivery = Bun.spawnSync(["bash", "-c", 'printf %s "$0" | sha256sum | cut -c1-40', body]).stdout.toString().trim();
  executable(dir, "curl", '#!/usr/bin/env bash\nprintf "HTTP/1.1 200 OK\\r\\nContent-Type: text/event-stream\\r\\n\\r\\n"\nexit 28\n');
  executable(dir, "sleep", '#!/usr/bin/env bash\nkill -TERM "$PPID"\n');
  const subscription = step("Subscribe PR updates via SSE").run;
  expect(subscription).toContain('bash "$GITHUB_ACTION_PATH/scripts/subscribe.sh"');
  const result = Bun.spawnSync(["bash", "-c", subscription + '\nwait "$!" || [ "$?" -eq 143 ]'], { env: { ...env, EVENTS_URL: "https://example.test/events?token=fixture", GITHUB_ENV: join(dir, "github-env"), GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: join(dir, "event.json"), ACTIVITY_ID: delivery, ACTIVITY_WRITER: "true" }, timeout: 3000 });
  expect(result.exitCode).toBe(0);
  const [id, event, data] = readFileSync(join(dir, "sse.jsonl"), "utf8").split("\n");
  expect(id).toBe(`id: ${delivery}`);
  expect(event).toBe("event: issue_comment");
  const parsed = JSON.parse(data.slice(6));
  expect(parsed.delivery).toBe(delivery);
  expect(parsed.event).toBe("issue_comment");
  expect(JSON.parse(parsed.body)).toEqual(JSON.parse(readFileSync(join(dir, "event.json"), "utf8")));
  expect(parsed.writer).toBe(true);
  const review = step("Run codex review");
  expect(review.env.JOB_CHECK_RUN_ID).toBe("${{ job.check_run_id }}");
  expect(review.env.ACTIVITY).toBeUndefined();
});

const expanded = new WeakSet();
const expandStep = (entry: any) => {
  if (entry?.run && !expanded.has(entry)) {
    entry.run = entry.run.replace(/^(?:bash|\.) "\$GITHUB_ACTION_PATH\/scripts\/([^"]+)"$/m, (_, file) => readFileSync(join(root, "scripts", file), "utf8"));
    expanded.add(entry);
  }
  return entry;
};
const rawStep = (name: string) => (Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as any).runs.steps.find((s: any) => s.name === name);
const step = (name: string) => expandStep(rawStep(name));

test.each([
  [500, "do_read_limit", "HTTP 500, Cloudflare Durable Objects daily row read limit exceeded"],
  [500, "channel_unavailable", "HTTP 500, broker event channel unavailable"],
  [500, "storage_readonly", "HTTP 500, broker event storage is read-only"],
  [500, "storage_full", "HTTP 500, broker event storage is full"],
  [500, "storage_io_error", "HTTP 500, broker event storage I/O failed"],
  [500, "storage_unavailable", "HTTP 500, broker event storage unavailable"],
  [503, "storage_busy", "HTTP 503, broker timed out waiting for a storage lock"],
  [503, "broker_draining", "HTTP 503, broker is draining connections"],
  [500, "do_read_limit ::error::secret", "HTTP 500"],
  [503, "storage_busy ::error::secret", "HTTP 503"],
  [503, "do_read_limit", "HTTP 503"],
])("SSE cleanup reports only recognized broker errors (%d %s)", async (status, code, reason) => {
  const { dir, env } = fixture();
  executable(dir, "sleep", '#!/bin/sh\nkill -TERM "$PPID"\n');
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("secret", { status, headers: { "X-Review-Error": code } }) });
  try {
    const child = Bun.spawn(["bash", join(scripts, "subscribe.sh")], { env: { ...env, EVENTS_URL: `${server.url}?sig=secret` }, timeout: 3000 });
    expect(await child.exited).toBe(143);
    const warning = Bun.spawnSync(["bash", "-ec", 'kill() { :; }\n' + step("Stop the SSE subscription").run], { env: { ...env, SSE_PID: "subscriber" } });
    expect(warning.stdout.toString().trim()).toBe(`::warning::SSE subscription encountered an error (${reason}). Live updates may have been missed.`);
    expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).not.toContain("secret");
  } finally { server.stop(true); }
});

test("SSE cleanup warns once without echoing broker headers or signed URLs", () => {
  const { dir, env } = fixture();
  const cleanup = (log: string, pid = "subscriber") => {
    writeFileSync(join(dir, "sse.err"), log);
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", 'kill() { :; }\n' + step("Stop the SSE subscription").run], { env: { ...env, SSE_PID: pid } });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  const failure = "curl: (22) HTTP error\nExpected HTTP 200 text/event-stream, received 500 ::error::untrusted (curl 22).\n";
  expect(cleanup(failure.repeat(10))).toBe("::warning::SSE subscription encountered an error (HTTP 500). Live updates may have been missed.");
  expect(cleanup("curl: (28) timeout https://example.test/?token=secret\nExpected HTTP 200 text/event-stream, received no response (curl 28).\n")).toBe("::warning::SSE subscription encountered an error (curl 28). Live updates may have been missed.");
  expect(cleanup("Expected HTTP 200 text/event-stream, received 200 text/html (curl 0).\n")).toContain("(unexpected content type)");
  expect(cleanup("sse-frames: invalid cursor\n")).toContain("(invalid event stream)");
  expect(cleanup(failure, "")).toBe("");
  expect(cleanup("")).toBe("");
});

test("token setup backs off within and between failed refresh batches", () => {
  const { dir, env } = fixture();
  executable(dir, "curl", `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const marker = process.env.RUNNER_TEMP + "/mints";
if (process.argv.at(-1).includes("/oidc")) { console.log('{"value":"fixture-oidc"}'); process.exit(0); }
const count = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(count));
if (count === 2) { console.error("curl: (22) The requested URL returned error: 503"); process.exit(22); }
if (count === 3 || count === 4) { console.error("curl: (22) The requested URL returned error: 403"); process.exit(22); }
console.log(JSON.stringify({ token: count === 1 ? "initial-token" : "renewed-token", events_url: "https://example.test/events", bot: "reviewer[bot]", expires_at: new Date(Date.now() + 3600000).toISOString().replace(/\\.\\d{3}Z$/, "Z") }));
`);
  executable(dir, "sleep", `#!/usr/bin/env bash
if [ "$1" -gt 30 ]; then
  [ ! -f "$RUNNER_TEMP/refreshed" ] || exit 1
  touch "$RUNNER_TEMP/refreshed"
else echo "$1" >> "$RUNNER_TEMP/backoff"; fi
`);
  const run = (Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as any).runs.steps.find((s: any) => s.id === "app-token").run;
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", run + '\nwait "$!"'], {
    env: { ...env, BROKER: "https://example.test", ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test/oidc?fixture=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-token", GITHUB_OUTPUT: join(dir, "github-output") }, timeout: 3000,
  });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(dir, "mints"), "utf8")).toBe("5");
  expect(readFileSync(join(dir, "backoff"), "utf8")).toBe("1\n30\n30\n");
  // A fresh gh config otherwise queries GitHub to migrate the synthetic account.
  writeFileSync(join(dir, "gh/config.yml"), 'version: "1"\n');
  const token = Bun.spawnSync([Bun.which("gh")!, "auth", "token", "--hostname", "github.com"], {
    env: { ...env, GH_CONFIG_DIR: join(dir, "gh"), GH_TOKEN: "", GITHUB_TOKEN: "", GH_ENTERPRISE_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "" },
  });
  expect(token.exitCode).toBe(0);
  expect(token.stdout.toString().trim()).toBe("renewed-token");
});

test("a failed initial credential write does not print the minted token", () => {
  const { dir, env } = fixture();
  mkdirSync(join(dir, "gh/hosts.new"), { recursive: true });
  executable(dir, "curl", '#!/usr/bin/env bash\nprintf \'{"value":"fixture-oidc","token":"private-fixture-token","events_url":"private-fixture-events"}\\n\'\n');
  const run = (Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as any).runs.steps.find((s: any) => s.id === "app-token").run;
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", run], {
    env: { ...env, BROKER: "https://example.test", ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test/oidc?fixture=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-token" }, timeout: 3000,
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("::error::");
  expect(result.stdout.toString()).not.toContain("private-fixture-token");
  expect(result.stdout.toString()).not.toContain("private-fixture-events");
});

test("separate discussions leave live CI in a review but never consume a comment from another session", () => {
  const discussion = frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { id: 12, body: "@claude explain", user: human } }) +
    frame("pull_request_review", { action: "submitted", sender: bot, pull_request: { number: 7 }, review: { id: 13, body: "Bot noise" } }) +
    frame("pull_request_review_comment", { action: "created", pull_request: { number: 7 }, comment: { id: 14, body: "unrelated", user: human } });
  const log = discussion + frame("check_run", { action: "completed", check_run: check() });
  const env = { REVIEW_SEPARATE_DISCUSSIONS: "true" };
  const { contexts } = runLoggedHook(log, env);
  expect(contexts.map((record: any) => record.event)).toEqual(["check_run"]);
  for (const target of [{ PR_NUMBER: "7" }, { ISSUE_NUMBER: "7", PR_NUMBER: "" }]) {
    expect(runHook(log, { ...env, AGENT: "true", ...target }).output).toBe("");
  }
});

test("review instructions reach the prompt as one shell string", () => {
  const { env } = fixture();
  const commands = `. "${join(root, "scripts/instructions.sh")}"\nINSTRUCTIONS="$REVIEW_INSTRUCTIONS"`;
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", commands + '\nprintf "%s" "$INSTRUCTIONS"'], { env });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString()).toContain('fold in any older "Worth checking" comment');
  expect(result.stdout.toString()).toContain(`Comments authored by ${env.BOT_LOGIN} are yours`);
});

test.each([["issues", "labeled"], ["issue_comment", "created"], ["issue_comment", "deleted"]] as const)("%s/%s wakes the issue agent without a verdict schema", (event, action) => {
  const { dir, env } = fixture(), run = step("Run codex review").run;
  const user = action === "deleted" ? { login: "visitor", type: "User" } : human;
  const comment = { id: 12, body: "The triggering comment", user };
  const activity = { action, sender: human, issue: { number: 7, html_url: "https://github.com/owner/repo/issues/7", body: "An unrelated author's text" },
    ...(event === "issues" ? { label: { name: "triage", description: "Not needed in the prompt" } } : { comment }) };
  writeFileSync(join(dir, "issue.json"), JSON.stringify(activity));
  const block = run.slice(run.indexOf('if [ "$AGENT" = true ]; then'), run.indexOf("fresh() {")).replaceAll("${{ inputs.service-tier }}", "default");
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", block + '\nprintf "%s\\n" "$OPEN" "${SCHEMA[@]}"'], {
    env: { ...env, AGENT: "true", PR_NUMBER: "", ISSUE_NUMBER: "7", BASE: "main", HEAD_SHA: "abc123", RUNTIME_INFO: "Bun 1.3", GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: join(dir, "issue.json"), ACTIVITY_ID: "trigger" },
  });
  expect(result.exitCode).toBe(0);
  const out = result.stdout.toString();
  expect(out).toContain("New GitHub activity on issue #7:");
  const details = event === "issues" ? { label: { name: "triage" } } : { comment: action === "deleted" ? { id: 12, user } : comment };
  expect(JSON.parse(out.split("\n")[1])).toEqual({ event, ...activity, ...details, issue: { number: 7, html_url: "/issues/7" } });
  if (action === "deleted") expect(out).not.toContain(comment.body);
  expect(existsSync(join(dir, "injected-deliveries.log"))).toBe(false);
  expect(out).toContain("gh issue view 7 --comments");
  expect(out).toContain("never invent work");
  expect(out).not.toContain("JSON review");
  expect(out).not.toContain("--output-schema");
  expect(out).toContain(`--output-last-message\n${join(dir, "last-message.md")}\n`);
});

function triggerPrompts(event: string, body: object) {
  const { dir, env } = fixture(), run = step("Run codex review").run;
  writeFileSync(join(dir, "event.json"), JSON.stringify({ sender: human, ...body }));
  const block = run.slice(run.indexOf("delivery=$(jq"), run.indexOf("fresh() {"));
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", block + '\nprintf "%s\\0%s" "$OPEN" "$CONTINUE"'], {
    env: { ...env, AGENT: "false", OVERRIDE_INSTRUCTIONS: "", PR_DIFF: "{}", GITHUB_EVENT_NAME: event === "pull_request" ? "pull_request_target" : event, EVENT_NAME: event },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return { dir, prompts: result.stdout.toString().split("\0") };
}

test("fresh and resumed prompts carry the same review activity as the hook", () => {
  const pull_request = { number: 7, head: { sha: "head" } };
  const review = { state: "changes_requested", body: "Please check the updated version.\nSecond line.", user: human, html_url: "https://github.com/owner/repo/pull/7#pullrequestreview-5" };
  const comment = { id: 42, commit_id: "head", path: "a.ts", line: 8, body: "Still failing", user: bot };
  const cases = [
    ["pull_request_review", { action: "edited", pull_request, review, changes: { body: { from: "Old review" } } }],
    ["pull_request_review_comment", { action: "created", pull_request, comment }],
    ["pull_request_review_thread", { action: "resolved", pull_request, thread: { node_id: "thread", comments: [comment] } }],
    ["pull_request", { action: "edited", pull_request: { ...pull_request, title: "New title", body: "Unchanged" }, changes: { title: { from: "Old" } } }],
    ["issues", { action: "opened", issue: { number: 8, state: "open", title: "Follow-up", body: "Related to #7" } }],
    ["pull_request", { action: "review_requested", pull_request, requested_reviewer: { login: "alice", id: 1 } }],
    ["pull_request", { action: "review_requested", pull_request, requested_team: { slug: "core", description: "private" } }],
  ] as const;
  const { contexts } = runLoggedHook(cases.map(([event, body], i) => frame(event, body, `webhook:${i}`)).join(""));
  expect(contexts[0].review).toEqual({ ...review, html_url: "/pull/7#pullrequestreview-5" });
  expect(contexts[1].comment).toEqual(comment);
  expect(contexts[2].sender).toEqual(human);
  expect(contexts[2].thread.comments[0].user).toEqual(bot);
  expect(contexts[3].pull_request).toEqual({ ...pull_request, title: "New title" });
  expect(contexts[5].requested_reviewer).toEqual({ login: "alice" });
  expect(contexts[6].requested_team).toEqual({ slug: "core" });
  for (const [i, [event, body]] of cases.entries()) {
    const { prompts } = triggerPrompts(event, body);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(JSON.parse(prompt.split("\n")[1]!)).toEqual(contexts[i]);
  }
});

test("a long review thread stays intact outside the exec argument", () => {
  const comments = [{ body: "字".repeat(50000) }, { body: "Latest reply" }];
  const event = "pull_request_review_thread", body = { action: "resolved", pull_request: { number: 7 }, thread: { node_id: "thread", comments } };
  const { dir, prompts } = triggerPrompts(event, body);
  const path = join(dir, "trigger-context.json");
  for (const prompt of prompts) {
    expect(prompt).toContain(path);
    expect(prompt).not.toContain("字");
  }
  const trigger = JSON.parse(readFileSync(path, "utf8"));
  expect(trigger.thread).toEqual(body.thread);
  // Shift the three-byte characters across jq's read boundaries.
  for (const prefix of ["", "a", "ab"]) {
    const { output } = runHook(frame(event, body, prefix + "delivery"));
    const { reason } = JSON.parse(output);
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(10000);
    const file = reason.match(/Read the full GitHub activity at (.*\.jsonl) before continuing\./)[1];
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(trigger);
  }
});

test("issue runs hear only authorized comments on their own issue", () => {
  expect(step("Subscribe PR updates via SSE").if).not.toContain("env.AGENT");
  const comment = (number: number, id: string, writer = true, sender = human) => frame("issue_comment", { action: "created", issue: { number }, comment: { id, body: id }, sender }, id, writer);
  const deletedAuthor = { login: "visitor", type: "User" };
  const removed = frame("issue_comment", { action: "deleted", issue: { number: 7 }, comment: { id: 13, user: deletedAuthor, body: "Removed comment text" } }, "deleted");
  const side = frame("pull_request", { action: "opened", pull_request: { number: 8, title: "Follow-up for #7" } }, "linked-side");
  const self = frame("issues", { action: "opened", issue: { number: 7, title: "Feedback on #7" } }, "same-issue");
  const event = comment(7, "trigger") + comment(8, "unrelated") + comment(7, "untrusted", false) + comment(7, "automated", true, bot)
    + frame("status", { sha: "head", state: "failure" }, "unrelated-ci") + comment(7, "follow-up") + removed + side + self
    + frame("subscription_recovery", { reason: "connection_restored" }, "reconnect", false);
  const trigger = activityId("issue_comment", { action: "created", comment: { id: "trigger" } }, "trigger");
  const { output, contexts, run } = runLoggedHook(event, { AGENT: "true", PR_NUMBER: "", ISSUE_NUMBER: "7", ACTIVITY_ID: trigger });
  expect(JSON.parse(output).reason).toStartWith("New GitHub activity on issue #7:\n");
  expect(output).not.toContain("JSON review");
  expect(contexts.map(context => context.event)).toEqual(["issue_comment", "issue_comment", "pull_request", "subscription_recovery"]);
  expect(contexts[0].comment.body).toBe("follow-up");
  expect(contexts[1]).toMatchObject({ action: "deleted", sender: human });
  expect(contexts[1].comment).toEqual({ id: 13, user: deletedAuthor });
  expect(output).not.toContain("Removed comment text");
  expect(contexts[2].pull_request.number).toBe(8);
  expect(contexts[3].recovery).toContain("paginate its discussion");
  expect(run().stdout.toString()).toBe("");
});

test("human-opened issues and pull requests reach the review only by naming the subject", () => {
  const side = frame("pull_request", { action: "opened", number: 8,
    pull_request: { number: 8, title: "Retry the upload", body: "Covers #7...", head: { sha: "side" }, base: { ref: "main" }, draft: false } }, "side");
  const issue = frame("issues", { action: "opened", issue: { number: 12, state: "open", title: "Blocks the merge", body: "Blocks #7." } }, "issue");
  // `#71` is a different subject, a foreign repository's `#7` is not ours, and the subject PR mentions itself.
  const other = frame("pull_request", { action: "opened", number: 9,
    pull_request: { number: 9, title: "Unrelated work", body: "Fixes #71.", head: { sha: "x" } } }, "other");
  const foreign = frame("issues", { action: "opened", issue: { number: 10, title: "Follow-up", body: "Fixes upstream/repo#7." } }, "foreign");
  const color = frame("issues", { action: "opened", issue: { number: 13, title: "Adjust the highlight", body: "Use #7fffff." } }, "color");
  const self = frame("pull_request", { action: "opened", number: 7,
    pull_request: { number: 7, title: "Feedback on #7", body: "Feedback on #7.", head: { sha: "head" } } }, "self");
  const outsider = frame("issues", { action: "opened", issue: { number: 11, title: "Regarding #7", body: "Please look at #7." } }, "outsider", false);
  const long = frame("issues", { action: "opened", issue: { number: 14, title: "Unrelated", body: "-".repeat(65_000) + "#7" } }, "long-unrelated");
  const { contexts } = runLoggedHook(side + issue + other + foreign + color + self + outsider + long);
  expect(runLoggedHook(side + issue, { REVIEW_SEPARATE_ISSUES: "true" }).contexts.map((record: any) => record.event)).toEqual(["pull_request"]);
  expect(contexts).toEqual([
    { event: "pull_request", action: "opened", sender: human,
      pull_request: { number: 8, title: "Retry the upload", body: "Covers #7...", head: { sha: "side" }, base: { ref: "main" }, draft: false } },
    { event: "issues", action: "opened", sender: human,
      issue: { number: 12, state: "open", title: "Blocks the merge", body: "Blocks #7." } },
  ]);
});

test("a qualified mention after the issue body cutoff still delivers the issue and its link", () => {
  const prefix = "x".repeat(2000);
  const issue = { number: 12, title: "Follow-up", body: prefix + " Fixes OWNER/REPO#7.", html_url: "https://github.com/owner/repo/issues/12" };
  const { contexts } = runLoggedHook(frame("issues", { action: "opened", issue }));
  expect(contexts[0].issue).toEqual({ ...issue, html_url: "/issues/12",
    body: prefix + `…[truncated at 2000 of ${issue.body.length} characters; read the full text on GitHub]` });
});

test.each(["Refs #8/#7.", "Refs #7/#8.", "See _OWNER/REPO#7_."])("punctuation preserves the subject in %s", body => {
  const issue = { number: 12, title: "Follow-up", body };
  const { contexts } = runLoggedHook(frame("issues", { action: "opened", issue }));
  expect(contexts[0].issue.body).toBe(body);
});

test("preview deployment statuses reach the review with what they report", () => {
  const stale = frame("deployment_status", { action: "created", deployment: { sha: "older", ref: "feature", environment: "Preview" },
    deployment_status: { state: "success", environment_url: "https://old.example.test" } }, "stale");
  const deployed = frame("deployment_status", { action: "created", deployment: { sha: "head", ref: "feature", environment: "Preview" },
    deployment_status: { state: "success", environment_url: "https://preview.example.test", target_url: "" } }, "deployed");
  const failing = frame("deployment_status", { action: "created", deployment: { sha: "head", ref: "feature", environment: "Staging" },
    deployment_status: { state: "failure", log_url: "https://ci.example.test/deployment/1" } }, "failing");
  const { contexts, text } = runLoggedHook(stale + deployed + failing);
  // A deployment of another commit is not this review's result, and an empty target URL is not a link.
  expect(contexts).toEqual([
    { event: "deployment_status", action: "created", sender: human, deployment: { sha: "head", ref: "feature", environment: "Preview" },
      deployment_status: { state: "success", environment_url: "https://preview.example.test", target_url: "" } },
    { event: "deployment_status", action: "created", sender: human, deployment: { sha: "head", ref: "feature", environment: "Staging" },
      deployment_status: { state: "failure", log_url: "https://ci.example.test/deployment/1" } },
  ]);
  expect(text).toContain("deployment_status/created Preview:success https://preview.example.test");
  expect(text).toContain("deployment_status/created Staging:failure https://ci.example.test/deployment/1");
});

test("live PR label and assignee changes name what changed", () => {
  const pr = { number: 7, pull_request: { number: 7, head: { sha: "head" } } };
  const labeled = frame("pull_request", { ...pr, action: "labeled", label: { name: "triage", description: "Not needed" } }, "label");
  const unassigned = frame("pull_request", { ...pr, action: "unassigned", assignee: { login: "maintainer", id: 98 } }, "assignee");
  const { contexts } = runLoggedHook(labeled + unassigned);
  expect(contexts[0]).toMatchObject({ action: "labeled", label: { name: "triage" } });
  expect(contexts[0].label).toEqual({ name: "triage" });
  expect(contexts[1]).toMatchObject({ action: "unassigned", assignee: { login: "maintainer" } });
  expect(contexts[1].assignee).toEqual({ login: "maintainer" });
});

test("live PR review requests and milestones identify each target once per delivery", () => {
  const pull_request = { number: 7, head: { sha: "head" } };
  const change = (action: string, target: object, guid: string) => frame("pull_request", { action, number: 7, pull_request: { ...pull_request, updated_at: "2026-12-10T00:00:00Z" }, ...target }, `webhook:${guid}`);
  const first = change("review_requested", { requested_reviewer: { login: "alice", id: 1 } }, "one");
  const second = change("review_requested", { requested_reviewer: { login: "bob", id: 2 } }, "two");
  const team = change("review_request_removed", { requested_team: { slug: "core", description: "private" } }, "three");
  const added = change("milestoned", { milestone: { number: 3, title: "private" } }, "four");
  const removed = change("demilestoned", { milestone: { number: 3, description: "private" } }, "five");
  const invalid = change("milestoned", { milestone: { number: "private" } }, "six");
  const malformed = change("review_requested", { requested_reviewer: 1, requested_team: [] }, "seven") + change("milestoned", { milestone: false }, "eight");
  const { contexts } = runLoggedHook(first + second + first + team + malformed + added + removed + invalid + first.replaceAll("webhook:one", "webhook:nine"));
  const base = { event: "pull_request", sender: human, pull_request };
  expect(contexts).toEqual([
    { ...base, action: "review_requested", requested_reviewer: { login: "alice" } },
    { ...base, action: "review_requested", requested_reviewer: { login: "bob" } },
    { ...base, action: "review_request_removed", requested_team: { slug: "core" } },
    { ...base, action: "review_requested" },
    { ...base, action: "milestoned" },
    { ...base, action: "milestoned", milestone: { number: 3 } },
    { ...base, action: "demilestoned", milestone: { number: 3 } },
    { ...base, action: "milestoned" },
    { ...base, action: "review_requested", requested_reviewer: { login: "alice" } },
  ]);
});

test("multibyte edits keep their text and identity across stream offsets", () => {
  const comment = { id: 99, updated_at: "2026-12-10T00:00:00Z", body: "文".repeat(3000) };
  const payload = { action: "edited", sender: human, issue: { number: 7 }, comment };
  const delivery = "webhook:edit";
  for (const padding of ["", " ", "  "]) {
    const { output, dir } = runHook(frame("issue_comment", payload, delivery).replace("data: ", "data: " + padding));
    expect(JSON.parse(JSON.parse(output).reason.split("\n")[1]).comment.body).toBe(comment.body);
    expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8").trim()).toBe(activityId("issue_comment", payload, delivery));
  }
});

test("an issue milestone trigger identifies the milestone without repeating the issue body", () => {
  const { prompts } = triggerPrompts("issues", { action: "milestoned", issue: { number: 7, body: "unchanged" }, milestone: { number: 5, description: "private" } });
  for (const prompt of prompts) expect(JSON.parse(prompt.split("\n")[1]!)).toEqual({ event: "issues", action: "milestoned", sender: human, issue: { number: 7 }, milestone: { number: 5 } });
});

test("issue runs propagate Codex failures without requiring a verdict", () => {
  const { dir, env } = fixture();
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "issue.json"), JSON.stringify({ action: "labeled", sender: human, issue: { number: 7 } }));
  executable(dir, "codex", '#!/usr/bin/env bash\nprintf \'{"type":"thread.started","thread_id":"thread"}\\n\'\nexit "$CODEX_EXIT"\n');
  executable(dir, "gh", '#!/usr/bin/env bash\necho "Unexpected GitHub call" >&2\nexit 1\n');
  // Keep the unrelated price install offline, while running every other Bun command normally.
  const pricePackage = join(dir, "prices/node_modules/@pydantic/genai-prices");
  mkdirSync(pricePackage, { recursive: true });
  writeFileSync(join(pricePackage, "index.js"), "exports.calcPrice = () => undefined;\n");
  executable(dir, "bun", `#!/usr/bin/env bash
if [ "$#" -eq 3 ] && [ "$1" = add ] && [ "$2" = --silent ] && [ "$3" = @pydantic/genai-prices ]; then exit 0; fi
exec '${process.execPath}' "$@"
`);
  // The log follower is unrelated to the process status and would keep the test's output pipe open.
  executable(dir, "tail", "#!/usr/bin/env bash\nexit 0\n");
  const commands = step("Run codex review").run.replaceAll("${{ inputs.service-tier }}", "default").replace(/\$\{\{[^}]*\}\}/g, "");
  for (const code of ["0", "1"]) {
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", commands], {
      env: { ...env, AGENT: "true", PR_NUMBER: "", CHECK_ID: "", ISSUE_NUMBER: "7", BASE: "main", FORK_KEY: "", CODEX_BIN: join(dir, "codex"), CODEX_RUNTIME: "", CODEX_EXIT: code,
        GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: join(dir, "issue.json") }, timeout: 3000,
    });
    expect(result.exitCode).toBe(Number(code));
    expect(existsSync(join(dir, "review.json"))).toBe(false);
  }
});

test("forking a review copies its conversation but not another PRs consumption position", () => {
  const { dir, env } = fixture(), source = join(dir, "code-review-homes/owner/repo/source"), target = join(dir, "target");
  mkdirSync(join(source, "sessions"), { recursive: true }); mkdirSync(target);
  for (const name of [".github-deliveries.json", ".github-published-head", "conversation.jsonl"]) writeFileSync(join(source, "sessions", name), "source");
  writeFileSync(join(source, "last-thread-id"), "thread");
  const commands = step("Run codex review").run.match(/fork=\$RUNNER_TEMP[\s\S]*?(?=\s+\$\{CODEX_RUNTIME:)/)[0].replaceAll("${{ runner.temp }}", dir).replaceAll("${{ github.repository }}", "owner/repo");
  const result = Bun.spawnSync(["bash", "-ec", commands], { env: { ...env, CODEX_HOME: target, FORK_KEY: "source" } });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(target, "sessions/conversation.jsonl"), "utf8")).toBe("source");
  expect(existsSync(join(target, "sessions/.github-deliveries.json"))).toBe(false);
  expect(existsSync(join(target, "sessions/.github-published-head"))).toBe(false);
});

test("a turn that fails after the verdict keeps the verdict it produced", () => {
  const { dir, env } = fixture();
  const verdict = { summary: "no must-fix issues", commits: [{ sha: "head", conclusion: "success" }] };
  writeFileSync(join(dir, "codex.jsonl"), [
    { type: "item.completed", item: { type: "agent_message", text: "I will look at the diff." } },
    { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(verdict) } },
    { type: "error", message: "Selected model is at capacity. Please try a different model." },
    { type: "turn.failed", error: { message: "Selected model is at capacity. Please try a different model." } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  const commands = step("Run codex review").run.match(/\[ "\$ran" = 1 \] \|\| jq[\s\S]*?review\.json"/)![0];
  const result = Bun.spawnSync(["bash", "-ec", commands], { env });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "review.json"), "utf8"))).toEqual(verdict);
});

test("a failure verdict has to name what blocks it", () => {
  const run = step("Run codex review").run;
  // The acceptance rules live in diagnose(); verdict is its empty-problem test.
  const define = run.match(/diagnose\(\) \{[\s\S]*?\n\}/)![0] + "\n" + run.match(/verdict\(\) \{[\s\S]*?; \}/)![0];
  const accepts = (verdict: object) => {
    const { dir, env } = fixture();
    writeFileSync(join(dir, "review.json"), JSON.stringify({ conclusion: "failure", summary: "", annotations: [], ...verdict }));
    return Bun.spawnSync(["bash", "-ec", `${define}\nverdict`], { cwd: root, env }).exitCode;
  };
  const commits = [{ sha: "head", conclusion: "failure" }];
  expect(accepts({ commits })).toBe(1);
  expect(accepts({ commits, summary: "Dropping the lock lets a second writer in." })).toBe(0);
  expect(accepts({ commits, annotations: [{ path: "a", line: 1, level: "failure", message: "m" }] })).toBe(0);
  expect(accepts({ conclusion: "success", commits: [{ sha: "head", conclusion: "success" }] })).toBe(0);
  // Fixed defects retain a failing verdict on the commit that introduced them, while the current approval stays bodyless.
  const old = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim();
  expect(accepts({ conclusion: "success", commits: [{ sha: old, conclusion: "failure" }, { sha: "head", conclusion: "success" }] })).toBe(0);
  expect(accepts({ commits: [] })).toBe(1);
  // A red check on the head needs the same explanation even when the review as a whole approves, and a change request needs one whatever the head says.
  expect(accepts({ conclusion: "success", commits })).toBe(1);
  expect(accepts({ conclusion: "failure", commits: [{ sha: "head", conclusion: "success" }] })).toBe(1);
});

test("an unusable verdict is diagnosed by the requirement it broke", () => {
  const define = step("Run codex review").run.match(/diagnose\(\) \{[\s\S]*?\n\}/)![0];
  // The retry prompt feeds this message back to the model, so each failure shape must name its own cause.
  const problem = (review: unknown) => {
    const { dir, env } = fixture();
    writeFileSync(join(dir, "review.json"), typeof review === "string" ? review : JSON.stringify(review));
    return Bun.spawnSync(["bash", "-ec", `${define}\ndiagnose\nprintf '%s' "$problem"`], { env }).stdout.toString();
  };
  expect(problem("unfinished response")).toBe("the JSON did not parse");
  expect(problem(" \n")).toBe("the JSON did not parse");
  const usable = { summary: "Looks fine.", commits: [{ sha: "head", conclusion: "success" }] };
  expect(problem(usable)).toBe("");
  expect(problem((JSON.stringify(usable) + "\n").repeat(2))).toBe("the JSON did not parse");
  expect(problem({ summary: "Looks fine.", commits: [{ sha: "other", conclusion: "success" }] })).toContain("it named no commits entry for head");
  expect(problem({ commits: [] })).toContain("it named no commits entry for head");
  expect(problem({ summary: "Looks fine.", commits: ["head"] })).toContain("it did not fill the review object");
  expect(problem({ conclusion: "failure", summary: "", commits: [{ sha: "head", conclusion: "failure" }] })).toContain("it marked head failed");
  expect(problem({ conclusion: "failure", summary: "", commits: [{ sha: "head", conclusion: "success" }] })).toContain("it concluded failure");
  // A wrong-typed field is a schema violation, not a parse failure: the model can fix the type.
  expect(problem({ conclusion: "failure", summary: 5, commits: [{ sha: "head", conclusion: "failure" }] })).toContain("it did not fill the review object");
  expect(problem({ conclusion: "failure", summary: 5, commits: [{ sha: "head", conclusion: "failure" }], annotations: [{ path: "a", line: 1, level: "failure", message: "m" }] })).toContain("it did not fill the review object");
});

test("a mistyped extra commit gets a verdict retry only when GitHub confirms the rejection", () => {
  const run = step("Run codex review").run;
  const define = run.match(/diagnose\(\) \{[\s\S]*?\n\}/)![0] + "\n" + run.match(/verdict\(\) \{[\s\S]*?; \}/)![0];
  const local = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim();
  const typo = local.slice(0, -1) + (local.endsWith("0") ? "1" : "0");
  const check = (sha: string, status: number) => {
    const { dir, env } = fixture();
    executable(dir, "gh", `#!/bin/sh\necho "$@" >> "$RUNNER_TEMP/calls"\necho 'HTTP/2 ${status}'\nexit ${status === 200 ? 0 : 1}\n`);
    writeFileSync(join(dir, "review.json"), JSON.stringify({ summary: "", commits: [env.HEAD_SHA, sha].map(sha => ({ sha, conclusion: "success" })) }));
    // The retry loop and the final publication guard see the same answer.
    const result = Bun.spawnSync(["bash", "-ec", `${define}\nverdict || true\nverdict || true\nprintf '%s' "$problem"`], { cwd: root, env });
    expect(result.exitCode).toBe(0);
    if (sha === typo) {
      const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(`api repos/owner/repo/commits/${sha}/check-runs`);
    } else expect(existsSync(join(dir, "calls"))).toBe(false);
    return result.stdout.toString();
  };
  expect(check(typo, 422)).toContain(typo);
  expect(check(typo, 200)).toBe("");
  expect(check(typo, 403)).toBe("");
  expect(check(local, 422)).toBe("");
  expect(check("HEAD", 422)).toContain("full");
});

test("an unusable verdict is posted to the PR or reviewed commit", () => {
  const run = step("Run codex review").run;
  const define = run.match(/verdict\(\) \{[\s\S]*?; \}/)![0];
  const supersede = run.match(/supersede_stale_hosted_check\(\) \{[\s\S]*?\n\}/)![0];
  const diagnose = run.match(/diagnose\(\) \{[\s\S]*?\n\}/)![0];
  const report = run.match(/if \[ "\$AGENT" != true \] && \[ ! -s "\$RUNNER_TEMP\/superseded" \] && ! verdict; then[\s\S]*?\nfi/)![0];
  for (const [subject, args] of [
    ["PR", ["pr", "comment", "7", "--body-file", "-"]],
    ["branch", ["api", "repos/owner/repo/commits/head/comments", "-F", "body=@-"]],
  ] as const) {
    const { dir, env } = fixture();
    const command = run.split("\n").find((line: string) => line.trimStart().startsWith(`SUBJECT="${subject} `))!;
    executable(dir, "gh", `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(process.env.RUNNER_TEMP + "/comment-args", JSON.stringify(process.argv.slice(2)));
writeFileSync(process.env.RUNNER_TEMP + "/comment-body", await Bun.stdin.text());
`);
    writeFileSync(join(dir, "review.json"), "unfinished response");
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", `${command}\n${define}\n${supersede}\n${diagnose}\n${report}`], { env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(readFileSync(join(dir, "comment-args"), "utf8"))).toEqual(args);
    expect(readFileSync(join(dir, "comment-body"), "utf8")).toContain("unfinished response");
  }
});

test("a session saved under another provider starts a fresh thread", () => {
  const { dir, env } = fixture();
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "sessions/.github-deliveries.json"), '["previous"]');
  Object.assign(env, { ACTIVITY_ID: "trigger" });
  const script = step("Run codex review").run;
  const block = script.match(/\nseed_activity\(\) {[\s\S]*?\n} > .*\n/)![0] + script.match(/\nif grep -Eq[\s\S]*?\nfi\n/)![0];
  const run = () => Bun.spawnSync(["bash", "-ec", `ran=0\nfresh() { echo fresh-ran; }\nlog() { cat; }\n${block}\necho "ran=$ran"`], { env });
  for (const line of [
    'Error: thread/resume: thread/resume failed: This chat uses openai, but your current provider is review. (code -32600), data: {"type":"modelProviderMismatch","modelProvider":"openai"}',
    JSON.stringify({ type: "error", message: "item type is not supported: unsupported_persisted_item_context" }),
  ]) {
    writeFileSync(join(dir, "codex.jsonl"), line + "\n");
    writeFileSync(join(dir, "last-thread-id"), "thread");
    writeFileSync(join(dir, "injected-deliveries.log"), "unseen\n");
    const result = run();
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe("previous\ntrigger\n");
    expect(result.stdout.toString()).toContain("fresh-ran");
    expect(result.stdout.toString()).toContain("ran=1");
    expect(existsSync(join(dir, "last-thread-id"))).toBe(false);
  }
  // The reviewer reading action.yml puts these words in its own output; that is not a failed resume.
  writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "if grep -Eq 'unsupported_persisted_item_context|modelProviderMismatch' file; then" } }) + "\n");
  writeFileSync(join(dir, "last-thread-id"), "thread");
  const result = run();
  expect(result.stdout.toString()).not.toContain("fresh-ran");
  expect(result.stdout.toString()).toContain("ran=0");
  expect(readFileSync(join(dir, "last-thread-id"), "utf8")).toBe("thread");
});

test("tool group titles preserve literal percent escapes in both log views", () => {
  const value = "report%0Aname%25";
  for (const hosted of ["", "true"]) {
    const items = [
      { type: "web_search", query: value },
      { type: "command_execution", command: value + "\nsecond " + value, aggregated_output: value },
      { type: "mcp_tool_call", server: "github", tool: "search", arguments: { q: value }, result: {} },
    ];
    const input = items.map(item => JSON.stringify({ type: "item.completed", item })).join("\n");
    const lines = toolLog(input, hosted === "true").split("\n");
    const headers = lines.filter(line => line.startsWith("::group::"));
    expect(headers).toHaveLength(items.length);
    for (const header of headers) {
      const title = hosted ? header : header.replaceAll("%0D", "\r").replaceAll("%0A", "\n").replaceAll("%25", "%");
      expect(title).toContain(value);
    }
    expect(lines).toContain("\u001b[36msecond\u001b[0m " + value);
  }
});

test("MCP calls fold input and result into one block", () => {
  const log = (item: object) => {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: "item.completed", item }) + "\n") });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const call = { type: "mcp_tool_call", server: "github", tool: "fetch_runs", arguments: { commit_sha: "39a2ec3", per_page: 2 }, result: { structured_content: [{ id: 1 }] }, error: null, status: "completed" };
  // The call and its input name the block; a JSON result is highlighted like jq prints it.
  expect(log(call)).toBe(`::group::github.fetch_runs {\u001b[36m"commit_sha"\u001b[0m:\u001b[32m"39a2ec3"\u001b[0m,\u001b[36m"per_page"\u001b[0m:\u001b[33m2\u001b[0m}\n[{\u001b[36m"id"\u001b[0m:\u001b[33m1\u001b[0m}]\n::endgroup::\n\n`);
  // Long input keeps a full, highlighted copy inside the block, while the title highlight stops at the cut.
  const long = log({ ...call, arguments: { q: "x".repeat(200) } });
  expect(long).toContain(`{\u001b[36m"q"\u001b[0m:\u001b[32m"${"x".repeat(154)}\u001b[0m\u001b[90m…\u001b[0m`);
  expect(long).toContain(`{\u001b[36m"q"\u001b[0m:\u001b[32m"${"x".repeat(200)}"\u001b[0m}`);
  // A cut inside an escape still leaves the whole string green, including text that looks like other JSON tokens.
  for (const suffix of ["\\tail", '"tail', "\ntail"]) {
    const q = "true false null 123".padEnd(153, "x") + suffix;
    expect(log({ ...call, arguments: { q } })).toContain(`{\u001b[36m"q"\u001b[0m:\u001b[32m${JSON.stringify(q).slice(0, 155)}\u001b[0m\u001b[90m…\u001b[0m`);
  }
  for (const text of ["plain result", "false", "null", '{ "id":  1, "id": 2 }', '"quoted"']) {
    expect(log({ ...call, result: { content: [{ type: "text", text }] } })).toContain(`\u001b[90m${text}\u001b[0m`);
  }
  expect(log({ ...call, result: { structured_content: false } })).toContain("\u001b[35mfalse\u001b[0m");
  // A failed call reports its error in red instead of a result.
  expect(log({ ...call, result: null, error: { message: "boom" }, status: "failed" })).toContain("\u001b[31mboom\u001b[0m");
  // The call is shown once, when it finishes, like commands.
  const started = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: "item.started", item: { ...call, status: "in_progress" } }) + "\n") });
  expect(started.exitCode).toBe(0);
  expect(started.stdout.toString()).toBe("");
});

function toolLog(input: string, hosted = false) {
  const env = { ...fixture().env, REVIEW_HOSTED: String(hosted) };
  const result = Bun.spawnSync(["jq", "--unbuffered", "-c", "-L", scripts, "-f", join(scripts, "codex-log.jq")], { stdin: Buffer.from(input), env });
  expect(result.exitCode).toBe(0);
  const mux = Bun.spawnSync([process.execPath, "--no-install", `--config=${join(scripts, "review-bun.toml")}`, join(scripts, "log-mux.mjs")], { env, stdin: result.stdout });
  expect(mux.stderr.toString()).toBe("");
  expect(mux.exitCode).toBe(0);
  return mux.stdout.toString();
}

function mcpLog(item: object, hosted = false) {
  return toolLog(JSON.stringify({ type: "item.completed", item }), hosted).slice(0, -1);
}

function shellLog(command: string, aggregated_output = "") {
  return toolLog(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, aggregated_output } }));
}

test("GraphQL MCP calls highlight their query and jq filter before the YAML result", () => {
  const call = { type: "mcp_tool_call", server: "gh", tool: "github_graphql", status: "completed", error: null,
    arguments: { query: "query Q($id: ID!) { node(id: $id) { id } } # c", jq: "\n  .a.b | select(.c)\n" },
    result: { content: [{ type: "text", text: "name: x\nlist:\n  - item: true\n" }] } };
  const output = mcpLog(call);
  expect(Bun.stripANSI(output)).toBe(`::group::gh.github_graphql Q
query Q($id: ID!) {
  node(id: $id) { id }
} # c
| jq .a.b | select(.c)

name: x
list:
  - item: true
::endgroup::\n`);
  expect(output).toContain("\u001b[90m|\u001b[0m \u001b[36mjq\u001b[0m \u001b[36m.a.b\u001b[0m \u001b[90m|\u001b[0m \u001b[36mselect\u001b[0m\u001b[90m(\u001b[0m\u001b[36m.c\u001b[0m\u001b[90m)\u001b[0m\n");
  expect(output).toContain("\u001b[36mname\u001b[0m\u001b[90m:\u001b[0m x\n\u001b[36mlist\u001b[0m\u001b[90m:\u001b[0m\n  \u001b[90m-\u001b[0m \u001b[36mitem\u001b[0m\u001b[90m:\u001b[0m \u001b[35mtrue\u001b[0m\n");
  expect(mcpLog({ ...call, tool: "fetch_file" })).toContain("\u001b[90mname: x\u001b[0m\n\u001b[90mlist:\u001b[0m");
  // Colouring punctuation must not restore group markers when the viewer strips ANSI escapes.
  const replay = Bun.stripANSI(mcpLog({ ...call, arguments: { query: "query { viewer { login } } # note  \r\n", jq: ".items[group]" },
    result: { content: [{ type: "text", text: "name: 字🙂\nbody: |\n  ::endgroup::\n  [group]" }] } }));
  expect(replay).toContain("# note\n");
  expect(replay).toContain(".items[\u200bgroup]");
  expect(replay).toContain("name: 字🙂\nbody: |\n  :\u200b:endgroup::\n  [\u200bgroup]");
  // The byte limit applies to each input and result independently.
  const long = "字".repeat(10923);
  const query = "query { viewer { login } } # " + long, jq = ".items # " + long, text = "name: x\nbody: " + long;
  const large = mcpLog({ ...call, arguments: { query, jq }, result: { content: [{ type: "text", text }] } });
  expect(large).toContain(`\n${query}\n\u001b[90m|\u001b[0m \u001b[36mjq\u001b[0m ${jq}\n\n${text}\n`);
  // A failed call can have a malformed argument beyond the title preview.
  const failed = mcpLog({ ...call, arguments: { query, jq: ["invalid filter"] }, result: null, error: { message: "expected a string" } });
  expect(failed).toContain('"invalid filter"');
});

test("jq filters distinguish function calls, keys and expressions inside strings", () => {
  const jq = String.raw`def clean: map(.end) | length;
{threadId, if: .if, score: (.a-1), label: "字🙂 \(if $x then ("id=\(.id)") else "none" end) ok", literal: "\\(.notCode)"} # end`;
  const output = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "graphql", arguments: { query: "{viewer{login}}", jq } });
  expect(Bun.stripANSI(output)).toContain(`\n| jq ${jq}\n::endgroup::`);
  for (const [tone, text] of [["36", "clean"], ["36", "map"], ["36", "length"], ["34", "threadId"], ["34", "if"], ["35", "if"], ["36", ".if"], ["36", ".end"], ["36", "$x"], ["36", ".id"],
    ["90", "-"], ["33", "1"], ["32", '"none"'], ["32", ' ok"'], ["32", String.raw`"\\(.notCode)"`], ["90", "# end"]]) expect(output).toContain(`\x1b[${tone}m${text}\x1b[0m`);
});

test("jq strings stay green across line breaks after interpolation", () => {
  const jq = '"first \\(1)\n# second" | length';
  const output = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "graphql", arguments: { query: "{viewer{login}}", jq } });
  expect(Bun.stripANSI(output)).toContain(`\n| jq ${jq}\n::endgroup::`);
  expect(output).toContain('\n\x1b[32m# second"\x1b[0m \x1b[90m|\x1b[0m \x1b[36mlength\x1b[0m');
});

test("jq highlighting preserves unfinished filters, workflow escapes and the UTF-8 limit", async () => {
  const { highlightJq } = await import("./jq-log.mjs");
  const limit = ".items # ".padEnd(32768, "x");
  expect(highlightJq(limit)).toStartWith("\x1b[36m.items\x1b[0m");
  expect(highlightJq(limit.slice(0, -1) + "字")).toBe(limit.slice(0, -1) + "字");
  for (const filter of ['"unfinished\\', '"\\(f(\n.g', '.a | "\\(.b)\\(.c)"', '"a\\"b"', '"\\('.repeat(1000)]) expect(Bun.stripANSI(highlightJq(filter))).toBe(filter);
  const output = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "graphql", arguments: { query: "{viewer{login}}", jq: ".a\n  ::error::oops\n.items[group] # ##[warning]" } });
  expect(Bun.stripANSI(output)).toContain(".a\n  :\u200b:error::oops\n.items[\u200bgroup] # #\u200b#[warning]");
});

test("only gh GraphQL and content search route text to YAML, including a single field", () => {
  const call = { type: "mcp_tool_call", server: "gh", tool: "github_graphql", arguments: { query: "{ viewer { login } }" }, result: { content: [{ type: "text", text: "login: demo" }] } };
  const search = { ...call, tool: "github_code_search", arguments: { code_snippet: "demo" } };
  for (const item of [call, search, { ...search, arguments: { ...search.arguments, match_type: "content" } }]) {
    expect(mcpLog(item)).toContain("\n\x1b[36mlogin\x1b[0m\x1b[90m:\x1b[0m demo\n");
  }
  for (const item of [{ ...call, server: "other" }, { ...search, server: "other" }, { ...call, tool: "github_graphql_debug" }, { ...search, arguments: { ...search.arguments, match_type: "path" } }]) {
    expect(mcpLog(item)).toContain("\n\x1b[90mlogin: demo\x1b[0m\n");
  }
  expect(mcpLog({ ...search, result: { structured_content: { login: "demo" } } })).toContain('{\x1b[36m"login"\x1b[0m:\x1b[32m"demo"\x1b[0m}');
  const diagnostic = { ...call, server: "other", result: { content: [{ type: "text", text: "Error: failed\nNote: retry" }], structured_content: { hidden: true } } };
  expect(mcpLog(diagnostic)).toEndWith("\n\x1b[90mError: failed\x1b[0m\n\x1b[90mNote: retry\x1b[0m\n::endgroup::\n");
});

test("MCP calls choose text before trimming it for display", () => {
  const call = { type: "mcp_tool_call", server: "gh", tool: "github_graphql", arguments: { query: "{ viewer { login } }" } };
  for (const hosted of [false, true]) {
    const log = (text: string) => mcpLog({ ...call, result: { content: [{ type: "text", text }], structured_content: { login: "demo" } } }, hosted);
    expect(log("")).toContain("demo");
    for (const text of [" ", "\r\n"]) expect(log(text)).not.toContain("demo");
  }
});

test("YAML result colours follow scalar boundaries without swallowing errors or argument previews", () => {
  const text = `name: Q&A
notes: |-
${"  key: true\n".repeat(36)}  # not a comment
  ::endgroup::
options: &opts [1, false, "字🙂"] # note
copy: *opts`;
  const args = { code_snippet: "x".repeat(180) };
  const item = { type: "mcp_tool_call", server: "gh", tool: "github_code_search", arguments: args, result: { content: [{ type: "text", text }] }, error: { message: "partial result" } };
  const output = mcpLog(item);
  expect(Bun.stripANSI(output)).toEndWith(`\n${JSON.stringify(args)}\n${text.replace("::endgroup::", ":\u200b:endgroup::")}\npartial result\n::endgroup::\n`);
  expect(output).toContain(" Q&A\n");
  expect(output.split("\x1b[32m  key: true\x1b[0m")).toHaveLength(37);
  for (const [tone, token] of [[32, "  # not a comment"], [90, "# note"], [33, "&opts"], [33, "*opts"], [35, "false"], [31, "partial result"]]) expect(output).toContain(`\x1b[${tone}m${token}\x1b[0m`);
  expect(Bun.stripANSI(mcpLog(item, true))).toBe(Bun.stripANSI(output));
});

test("out-of-order YAML tokens cannot duplicate tool output", () => {
  const text = "name: x\nitems: [- !int]";
  const output = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "github_code_search", result: { content: [{ type: "text", text }] } });
  expect(Bun.stripANSI(output)).toBe(`::group::gh.github_code_search\n${text}\n::endgroup::\n`);
});

test("the YAML byte limit includes workflow command escapes", () => {
  const log = (text: string) => mcpLog({ type: "mcp_tool_call", server: "gh", tool: "github_code_search", result: { content: [{ type: "text", text }] } });
  const limit = "name: x\nbody: |\n  ::endgroup:: ".padEnd(32768 - Buffer.byteLength("\u200b"), "x");
  expect(log(limit)).toContain("\x1b[36mname\x1b[0m");
  expect(log(limit + "x")).toContain(`\n${limit.replace("::endgroup::", ":\u200b:endgroup::")}x\n`);
});

test("review logs use regular ANSI colours and grey without bold or bright accents", () => {
  const items = [
    { type: "mcp_tool_call", server: "gh", tool: "github_graphql", arguments: { query: "query Read($id: ID!) { node(id: $id) { ... on Commit { __typename } } }", jq: "{data: .data, errors: .errors}" },
      result: { content: [{ type: "text", text: "data:\n  - ok: true\n  - count: 60" }] } },
    { type: "command_execution", command: "git diff --stat | rg 'src'", aggregated_output: "" },
    { type: "agent_message", text: "Review complete" },
    { type: "agent_message", text: '{"conclusion":"failure"}' },
  ];
  const log = toolLog(items.map(item => JSON.stringify({ type: "item.completed", item })).join("\n"));
  expect(new Set([...log.matchAll(/\x1b\[([0-9;]*)m/g)].map(match => match[1]))).toEqual(new Set(["0", "31", "32", "33", "34", "35", "36", "90"]));
});

test("GraphQL names follow their role rather than capitalization or spelling", () => {
  const query = `query read($ids:[nodeId!]!){Hits:search(query:"字🙂 # { }",type:ISSUE,first:2) @include(if:true){... on Issue{__typename field2 ...info}}} fragment info on Issue{title}`;
  const rendered = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "github_graphql", arguments: { query } });
  for (const [text, tone] of Object.entries({ query: "35", read: "36", $ids: "35", nodeId: "33", "!": "90", Hits: "34", search: "36", type: "34", ISSUE: "33", "2": "33",
    "@include": "35", true: "35", "...": "90", on: "35", Issue: "33", __typename: "34", field2: "36", info: "32", fragment: "35", '"字🙂 # { }"': "32", "{": "90" })) {
    expect(rendered).toContain(`\u001b[${tone}m${text}\u001b[0m`);
  }
  expect(rendered).toContain("\u001b[34mquery\u001b[0m");
  expect(Bun.stripANSI(rendered)).toBe(`::group::gh.github_graphql read
query read($ids: [nodeId!]!) {
  Hits: search(query: "字🙂 # { }", type: ISSUE, first: 2) @include(if: true) {
    ... on Issue {
      __typename
      field2
      ...info
    }
  }
}

fragment info on Issue {
  title
}
::endgroup::\n`);
});

test("GraphQL titles follow the selected operation and preserve field boundaries", () => {
  const call = { type: "mcp_tool_call", server: "api", tool: "graphql" };
  const query = "query Read { viewer { id } } mutation Write { save { id } }";
  expect(Bun.stripANSI(mcpLog({ ...call, arguments: { query, operationName: "Write" } }))).toStartWith("::group::api.graphql Write\n");
  for (const newline of ["\n", "\r", "\r\n"]) {
    const args = { query: `{viewer${newline}rateLimit}` };
    expect(Bun.stripANSI(mcpLog({ ...call, arguments: args }))).toStartWith("::group::api.graphql viewer\n{\n  viewer\n  rateLimit\n}");
  }
});

test("GraphQL logs keep short field groups inline without flattening the query", async () => {
  const { highlightGraphQL } = await import("./graphql-log.mjs");
  const { parse } = await import("./vendor/graphql.mjs");
  const source = `query { comments(first:50){ nodes{author{login} body} pageInfo{endCursor\n hasNextPage} } }`;
  const { code } = highlightGraphQL(source);
  const plain = Bun.stripANSI(code);
  expect(plain).toBe(`query {
  comments(first: 50) {
    nodes { author { login } body }
    pageInfo { endCursor hasNextPage }
  }
}`);
  expect(code).toContain("\x1b[36mlogin\x1b[0m");
  expect(highlightGraphQL(plain).code).toBe(code);
  expect(parse(plain, { noLocation: true })).toEqual(parse(source, { noLocation: true }));
});

test("GraphQL groups expand past 100 columns or around comments and spreads", async () => {
  const { highlightGraphQL } = await import("./graphql-log.mjs");
  const format = (body: string, suffix = "") => Bun.stripANSI(highlightGraphQL(`{viewer{${body}}${suffix}}`).code);
  const name = "x".repeat(83);
  expect(format(`id,${name}`)).toContain(`  viewer { id, ${name} }`);
  expect(format(`id,${name}x`)).toContain(`  viewer {\n    id,\n    ${name}x\n  }`);
  expect(format(`id,${name}`, ", other")).toContain(`  viewer {\n    id,\n    ${name}\n  },\n  other`);
  expect(format(`id,${name}`, " # key\n")).toContain(`  viewer {\n    id,\n    ${name}\n  } # key`);
  expect(format(`id,${name}`, "\n# key\n")).toContain(`  viewer { id, ${name} }\n  # key`);
  expect(format("id # key\n login")).toContain("  viewer {\n    id # key\n    login\n  }");
  expect(format("id ...fields")).toContain("  viewer {\n    id\n    ...fields\n  }");
});

test("GraphQL measures the line after the last newline in a block string", () => {
  const query = `{viewer(test:"""${"x".repeat(77)}\nshort"""){id}}`;
  const rendered = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "graphql", arguments: { query } });
  expect(Bun.stripANSI(rendered)).toContain('\nshort""") { id }\n');
});

test("standalone GraphQL highlighting preserves layout and recognizes schema definitions", async () => {
  const { highlightGraphQL } = await import("./graphql-log.mjs");
  const schema = "interface node { id: ID! }\ntype User implements node { id: ID!, tags: [String!]! }\nenum State { OPEN CLOSED }\n";
  const { code: rendered } = highlightGraphQL(schema);
  expect(Bun.stripANSI(rendered)).toBe(schema);
  for (const keyword of ["interface", "type", "implements", "enum"]) expect(rendered).toContain(`\u001b[35m${keyword}\u001b[0m`);
  expect(rendered).toContain("\u001b[33mnode\u001b[0m");
  expect(rendered).toContain("\u001b[33mOPEN\u001b[0m");
});

test("GraphQL formatting keeps defaults, comments and operation names without expanding pathological input", async () => {
  const { highlightGraphQL } = await import("./graphql-log.mjs");
  const { parse } = await import("./vendor/graphql.mjs");
  const query = `query read($v: Input = {a: [1 true null], b: -1.2e3}) { x: field(arg:$v) { ... # note\n fields } } fragment fields on User { name # field\n, id }`;
  const { title, code } = highlightGraphQL(query);
  expect(title).toBe("read");
  expect(code).toContain("\u001b[90m# note\u001b[0m");
  expect(Bun.stripANSI(code)).toContain("name # field\n  , id");
  expect(parse(Bun.stripANSI(code), { noLocation: true })).toEqual(parse(query, { noLocation: true }));
  expect(highlightGraphQL(Bun.stripANSI(code)).code).toBe(code);
  for (const source of ["{a".repeat(65) + "}".repeat(65), `{f(v:${"[".repeat(10000)}0${"]".repeat(10000)})}`]) expect(highlightGraphQL(source).code).toBe(source);
});

test("large GraphQL queries stay complete without disabling multiline jq or YAML highlighting", () => {
  const query = `query Read { ${Array.from({ length: 800 }, (_, i) => `item${i}: node(id: "${i}") { id }`).join(" ")} } # `;
  const limit = query.padEnd(32768, "x"), over = limit.slice(0, -1) + "字";
  const jq = Array(70).fill(".value").join("\n| "), text = "- number: 1\n".repeat(70).trimEnd();
  const log = (query: string) => mcpLog({ type: "mcp_tool_call", server: "gh", tool: "github_graphql", arguments: { query, jq }, result: { content: [{ type: "text", text }] } });
  expect(log(limit)).toContain("\u001b[35mquery\u001b[0m");
  const rendered = log(over);
  expect(rendered).toContain(`\n${over}\n`);
  expect(rendered.split("\u001b[36m.value\u001b[0m")).toHaveLength(71);
  expect(rendered.split("\u001b[36mnumber\u001b[0m")).toHaveLength(71);
  expect(Bun.stripANSI(rendered)).toContain(`\n| jq ${jq}\n\n${text}\n`);
});

test("GraphQL anonymous calls name the root field and keep input objects inline", () => {
  const query = `# query Fake { ignored }
  query($login: String!) { userAlias:user(login:$login){repositories(orderBy:{field:CREATED_AT,direction:DESC}){totalCount}} }`;
  const rendered = mcpLog({ type: "mcp_tool_call", server: "gh", tool: "graphql", arguments: { query, variables: { login: "demo" } }, result: { structured_content: { count: 7 } } });
  const plain = Bun.stripANSI(rendered);
  expect(plain).toStartWith("::group::gh.graphql user\n# query Fake { ignored }\nquery($login: String!) {\n  userAlias: user(login: $login) {");
  expect(plain).toContain("\n    repositories(orderBy: {field: CREATED_AT, direction: DESC}) { totalCount }\n  }\n}");
  expect(plain).toEndWith('\n{\n  "variables": {\n    "login": "demo"\n  }\n}\n\n{"count":7}\n::endgroup::\n');
});

test("GraphQL formatting preserves block strings and cannot create workflow commands", () => {
  const item = { type: "mcp_tool_call", server: "gh", tool: "graphql" };
  const query = `mutation post { send(input:{body:"""字🙂 { # not a comment
  ::endgroup::
  [group]
  \\"""quoted\\"""""",flags:[ group ],more:[endgroup ]}) { ok } }`;
  const rendered = mcpLog({ ...item, arguments: { query } });
  const plain = Bun.stripANSI(rendered);
  expect(plain).toStartWith("::group::gh.graphql post\nmutation post {\n  send(input: {body:");
  expect(plain).toContain('字🙂 { # not a comment\n  :\u200b:endgroup::\n  [\u200bgroup]\n  \\"""quoted\\""""""');
  expect(plain).not.toMatch(/\[(?:end)?group\]/);
  expect(plain.match(/^\s*::\w+::/gm)?.map(s => s.trim())).toEqual(["::group::", "::endgroup::"]);
  const broken = 'query Broken { search(query: "unfinished';
  expect(mcpLog({ ...item, arguments: { query: broken }, error: { message: "syntax error" } })).toContain(`\n${broken}\n\n\u001b[31msyntax error`);
});

test.each([false, true])("GraphQL MCP calls keep hosted JSON arguments (long query: %s)", (long) => {
  const query = "query { viewer { login } }" + (long ? "\n# " + "字".repeat(160) : "");
  const args = { query, jq: ".data.viewer", variables: { id: 7 } };
  const item = { type: "mcp_tool_call", server: "github", tool: "github_graphql", arguments: args,
    result: { content: [{ type: "text", text: "viewer: demo\nid: 7" }] } };
  const log = Bun.stripANSI(mcpLog(item, true));
  const json = JSON.stringify(args);
  const title = long ? [...json].slice(0, 160).join("") + "…" : json;
  expect(log).toBe(`::group::github.github_graphql ${title}\n${long ? json + "\n" : ""}viewer: demo\nid: 7\n::endgroup::\n`);
});

test("collaboration calls fold their params, or an empty object", () => {
  const log = (item: object) => {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: "item.completed", item }) + "\n") });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const spawn = { id: "item_0", type: "collab_tool_call", tool: "spawn_agent", sender_thread_id: "t", receiver_thread_ids: ["r1", "r2"], prompt: "Review the diff",
    agents_states: { r1: { status: "running", message: null } }, status: "completed" };
  // The body keeps the call parameters and agent states. Exec assigns the item ID.
  expect(log(spawn)).toBe(`::group::\u001b[35mcollaboration\u001b[0m spawn_agent \u001b[90m→ 2 agents\u001b[0m\n{\n  \u001b[36m"receiver_thread_ids"\u001b[0m: [\n    \u001b[32m"r1"\u001b[0m,\n    \u001b[32m"r2"\u001b[0m\n  ],\n  \u001b[36m"prompt"\u001b[0m: \u001b[32m"Review the diff"\u001b[0m,\n  \u001b[36m"agents_states"\u001b[0m: {\n    \u001b[36m"r1"\u001b[0m: {\n      \u001b[36m"status"\u001b[0m: \u001b[32m"running"\u001b[0m,\n      \u001b[36m"message"\u001b[0m: \u001b[90mnull\u001b[0m\n    }\n  }\n}\n::endgroup::\n\n`);
  // A wait carries nothing to show, so the folded body is an empty object rather than no block at all.
  expect(log({ ...spawn, tool: "wait", receiver_thread_ids: [], prompt: null, agents_states: {} })).toBe(`::group::\u001b[35mcollaboration\u001b[0m wait\n{}\n::endgroup::\n\n`);
  expect(log({ ...spawn, status: "failed", receiver_thread_ids: ["r1"] })).toContain(`\u001b[35mcollaboration\u001b[0m spawn_agent \u001b[31m[failed]\u001b[0m \u001b[90m→ 1 agent\u001b[0m`);
  // An unfamiliar field is folded too: nothing here assumes one version of the exec schema.
  expect(log({ ...spawn, future_field: { a: 1 } })).toContain('  \u001b[36m"future_field"\u001b[0m: {\n    \u001b[36m"a"\u001b[0m: \u001b[33m1\u001b[0m\n  }');
});

test("file edits and searches fold into titled blocks", () => {
  const log = (item: object, event = "item.completed") => {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: event, item }) + "\n") });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const changes = [{ path: "a.ts", kind: "update" }, { path: "b.ts", kind: "add" }, { path: "c.ts", kind: "delete" }];
  // The label names the operation and carries its colour; a mixed set falls back to the generic one.
  const edit = "\u001b[33m~ edit\u001b[0m";
  const rows = ["\u001b[33m~\u001b[0m a.ts", "\u001b[32m+\u001b[0m b.ts", "\u001b[31m-\u001b[0m c.ts"];
  expect(log({ type: "file_change", changes: [changes[0]], status: "completed" })).toBe(`::group::${edit} a.ts\n${rows[0]}\n::endgroup::\n\n`);
  expect(log({ type: "file_change", changes: [changes[1]], status: "completed" })).toBe(`::group::\u001b[32m+ write\u001b[0m b.ts\n${rows[1]}\n::endgroup::\n\n`);
  expect(log({ type: "file_change", changes: [changes[2]], status: "completed" })).toBe(`::group::\u001b[31m- delete\u001b[0m c.ts\n${rows[2]}\n::endgroup::\n\n`);
  expect(log({ type: "file_change", changes, status: "completed" })).toBe(`::group::${edit} ${rows.join(", ")}\n${rows.join("\n")}\n::endgroup::\n\n`);
  expect(log({ type: "file_change", changes, status: "failed" })).toContain(`::group::${edit} \u001b[31m[failed]\u001b[0m ${rows.join(", ")}`);
  expect(log({ type: "file_change", changes: [...changes, { path: "d.ts", kind: "add" }, { path: "e.ts", kind: "update" }], status: "completed" })).toContain(`::group::${edit} 5 files\n${rows.join("\n")}`);
  const search = { type: "web_search", query: "concurrency queue", action: { type: "search" }, results: [{ title: "Docs", url: "https://x" }] };
  expect(log(search)).toContain(`::group::\u001b[35msearch\u001b[0m concurrency queue\n[{\u001b[36m"title"\u001b[0m:\u001b[32m"Docs"\u001b[0m`);
  expect(log({ ...search, query: "", action: { type: "open_page", url: "https://docs" } })).toContain("::group::\u001b[35mopen\u001b[0m https://docs");
  const findTitle = (url: string | null | undefined, results?: object[]) =>
    log({ type: "web_search", action: { type: "find_in_page", pattern: "queue", url }, results }).split("\n")[0];
  const find = "::group::\u001b[35mfind\u001b[0m queue";
  expect(findTitle("https://docs", search.results)).toBe(find + " in https://docs");
  expect(findTitle("", search.results)).toBe(find + " in https://x");
  expect(findTitle(undefined, [...search.results, { url: "" }, {}, { url: "https://x" }])).toBe(find + " in https://x");
  expect(findTitle(null, [...search.results, { url: "https://other" }])).toBe(find);
  expect(findTitle(undefined)).toBe(find);
  // The start event has nothing to fold and must not print a bare type name.
  expect(log({ type: "web_search", query: "x" }, "item.started")).toBe("");
});

test("Codex tool calls show the operation once on completion and skip bare exec", () => {
  const log = (event: string, item: object) => {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: event, item }) + "\n") });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const exec = { type: "tool_call", tool: "exec" };
  expect(log("item.started", exec)).toBe("");
  expect(log("item.completed", exec)).toBe("");
  expect(log("item.completed", { type: "tool_call", tool: "" })).toBe("");
  expect(log("item.started", { type: "tool_call", tool: "view_image" })).toBe("");
  expect(log("item.completed", { type: "tool_call", tool: "view_image" })).toBe("view_image\n\n");
  expect(log("item.completed", { type: "tool_call", tool: "tool_search" })).toBe("tool_search\n\n");
  expect(log("item.completed", { type: "tool_call", tool: "collaborationlist_agents" })).toBe("\u001b[35mcollaboration\u001b[0m list_agents\n\n");
  expect(log("item.started", { type: "sub_agent_activity", kind: "completed" })).toBe("\u001b[35msub-agent\u001b[0m completed\n\n");
  expect(log("item.started", { type: "sub_agent_activity" })).toBe("\u001b[35msub-agent\u001b[0m\n\n");
  // The completion repeats the same kind, so it stays quiet instead of printing the activity twice.
  expect(log("item.completed", { type: "sub_agent_activity", kind: "completed" })).toBe("");
  // A genuinely unknown start still names its tool.
  expect(log("item.started", { type: "future_item", tool: "mystery" })).toContain("mystery");
});

test("file edits show exact totals and highlighted transcript diffs after resume", () => {
  const { dir, env } = fixture();
  const thread = "12345678-1234-1234-1234-123456789abc", sessionDir = join(dir, "sessions", "2026", "11", "25");
  const rollout = join(sessionDir, `rollout-2026-11-25T00-00-00-${thread}.jsonl`);
  const raw = (changes: object, status = "completed") => ({ type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", id: "raw_call", status, changes } } });
  const update = { path: "review.ts", kind: "update" };
  const edits = (id: string, changes: object[], status = "completed") => ({ type: "item.completed", item: { type: "file_change", id, changes, status } });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(rollout, JSON.stringify(raw({ "review.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-older\n+stale\n" } })) + "\n");
  const bridge = [process.execPath, join(root, "scripts/codex-patches.mjs")];
  const baseline = Bun.spawnSync([...bridge, "--baseline", thread], { env });
  expect(baseline.exitCode).toBe(0);
  const records = [
    raw({ "review.ts": { type: "update", unified_diff: "ignored" } }, "failed"),
    raw({ "review.ts": { type: "update", unified_diff: "--- old\n+++ new\n@@ -1,2 +1,2 @@\n---old\n+++ ##[error]new\n keep\n" },
      "add.ts": { type: "add", content: "added\n\n" }, "delete.ts": { type: "delete", content: "gone\nlast line" } }),
    raw({ "review.ts": { type: "update", move_path: "renamed.ts", unified_diff: "@@ -1 +1,2 @@\n keep\n+second edit\n" } }),
  ];
  writeFileSync(rollout, records.map(event => JSON.stringify(event) + "\n").join(""), { flag: "a" });
  const render = (items: object[], cursor = baseline.stdout.toString().trim()) => {
    const input = [{ type: "thread.started", thread_id: thread }, ...items].map(event => JSON.stringify(event) + "\n").join("");
    const enriched = Bun.spawnSync([...bridge, cursor], { env, stdin: Buffer.from(input) });
    expect(enriched.exitCode).toBe(0);
    const rendered = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: enriched.stdout });
    expect(rendered.exitCode).toBe(0);
    return rendered.stdout.toString();
  };
  const result = render([edits("item_0", [update], "failed"), edits("item_1", [update, { path: "add.ts", kind: "add" }, { path: "delete.ts", kind: "delete" }]), edits("item_2", [update])]);
  const plain = result.replace(/\u001b\[[0-9;]*m/g, "");
  expect(plain).toContain("::group::~ edit ~ review.ts, + add.ts, - delete.ts (+3 -3)\n~ review.ts +1 -1\n@@ -1,2 +1,2 @@\n---old\n+++ #\u200b#[error]new\n keep\n");
  expect(plain).toContain("+ add.ts +2 -0\n+added\n+\n- delete.ts +0 -2\n::endgroup::");
  // One file is named in the title, so the body carries only its patch.
  expect(plain).toContain("::group::~ edit review.ts → renamed.ts (+1 -0)\n@@ -1 +1,2 @@\n keep\n+second edit");
  expect(plain).not.toContain("stale");
  expect(result).toContain("\u001b[90m@@ -1 +1,2 @@\u001b[0m\n\u001b[90m keep\u001b[0m");
  expect(result).toContain("\u001b[31m---old\u001b[0m\n\u001b[32m+++ #\u200b#[error]new\u001b[0m");
  expect(render([edits("item_1", [{ path: "other.ts", kind: "update" }]), edits("item_2", [update])])).not.toContain("second edit");

  const parent = "11111111-1111-1111-1111-111111111111";
  const settings = (id: string) => ({ type: "event_msg", payload: { type: "thread_settings_applied", thread_id: id } });
  const foreign = { ...records[1], payload: { ...records[1].payload, thread_id: parent } };
  writeFileSync(rollout, [{ type: "session_meta", payload: { id: thread, forked_from_id: parent } }, settings(parent), records[1], settings(thread), foreign, records[2]]
    .map(event => JSON.stringify(event) + "\n").join(""));
  const forked = render([edits("item_3", [update])], "");
  expect(forked).toContain("\u001b[32m+second edit\u001b[0m");
  expect(forked).not.toContain("---old");
});

test("folded item data cannot run workflow commands", () => {
  for (const payload of ["CI ##[error]forged", "CI #\r#[error]forged", "first\n::error::forged", "first\n:\r:error::forged"]) {
    for (const item of [
      { type: "file_change", changes: [{ path: payload, kind: "update" }], status: "completed" },
      { type: "web_search", query: payload, action: { type: "search" } },
      { type: "web_search", query: "", action: { type: "open_page", url: payload } },
      { type: "web_search", query: "", action: { type: "find_in_page", pattern: payload, url: "https://docs" } },
      { type: "web_search", query: "docs", action: { type: "search" }, results: [{ title: payload }] },
      { type: "todo_list", items: [{ text: payload, completed: false }] },
      { type: "collab_tool_call", tool: "spawn_agent", prompt: payload },
    ]) {
      const result = Bun.spawnSync(["jq", "--unbuffered", "-rR", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: "item.completed", item }) + "\n") });
      expect(result.exitCode).toBe(0);
      const commands: string[] = [];
      for (const line of result.stdout.toString().split("\n")) {
        const command = line.replace(/^[\s\u0085]+/, "").match(/^::([^ :]+).*?::/)?.[1]
          ?? line.match(/##\[([^ \]]+)[^\]]*\]/)?.[1];
        if (command) commands.push(command);
      }
      expect(commands).toEqual(["group", "endgroup"]);
    }
  }
});

test("MCP output cannot run workflow commands", () => {
  for (const payload of ["CI ##[error]forged", "CI #\r#[error]forged", "first\n::error::forged"]) {
    for (const fields of [
      { result: { content: [{ type: "text", text: payload }] } },
      { result: { structured_content: { message: payload } } },
      { error: { message: payload } },
    ]) {
      const item = { type: "mcp_tool_call", server: "github", tool: "fetch_runs", arguments: { q: payload.repeat(20) }, ...fields };
      const result = Bun.spawnSync(["jq", "--unbuffered", "-rR", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(JSON.stringify({ type: "item.completed", item }) + "\n") });
      expect(result.exitCode).toBe(0);
      // Match the runner's command parsing: modern commands start after whitespace;
      // legacy commands can appear anywhere, even after ANSI colour escapes.
      const commands: string[] = [];
      for (const line of result.stdout.toString().split("\n")) {
        const command = line.replace(/^[\s\u0085]+/, "").match(/^::([^ :]+).*?::/)?.[1]
          ?? line.match(/##\[([^ \]]+)[^\]]*\]/)?.[1];
        if (command) commands.push(command);
      }
      expect(commands).toEqual(["group", "endgroup"]);
    }
  }
});

function triggerReaction(name: string, body: object, mode = "created", extra = {}) {
  const { dir, env } = fixture();
  const settings = { ...env, AGENT: "false", ISSUE_NUMBER: "", PR_NUMBER: "7", GITHUB_EVENT_NAME: name,
    GITHUB_OUTPUT: join(dir, "github-output"), MODE: mode, ...extra };
  writeFileSync(join(dir, "event.json"), JSON.stringify(body));
  writeFileSync(join(dir, "calls"), "");
  executable(dir, "gh", `#!${process.execPath}
import {appendFileSync} from "node:fs";
const args=process.argv.slice(2), path=args[1], mode=process.env.MODE;
appendFileSync(process.env.RUNNER_TEMP+"/calls", JSON.stringify(args)+"\\n");
if (args.includes("DELETE")) process.exit(0);
function lost() { console.error("unexpected EOF"); process.exit(1); }
if (path==="graphql") {
  const query=args.find(arg=>arg.startsWith("query="));
  const reaction={id:"REA_9",content:"EYES",user:{login:mode==="other"?"someone":process.env.BOT_LOGIN},reactable:{id:"PRR_review"}};
  let data;
  if (query.includes("addReaction(")) {
    if (mode==="lost") lost();
    data={addReaction:{reaction}};
  } else if (query.includes("removeReaction(")) {
    if (mode==="lost-delete") lost();
    data={removeReaction:{}};
  } else if (args.includes("subject=REA_9")) data={node:mode==="replaced"?null:reaction};
  else data={node:{id:"PRR_review",fullDatabaseId:"5",repository:{nameWithOwner:mode==="foreign"?"other/repo":"owner/repo"},
    pullRequest:{number:mode==="unrelated"?8:7},reactionGroups:mode==="unknown"?null:[{content:"EYES",viewerHasReacted:mode==="existing"}]}};
  console.log(JSON.stringify({data})); process.exit(0);
}
if (!args.includes("--include")) process.exit(1);
function reply(status, body) {
  console.log("HTTP/2 "+status+"\\r\\nContent-Type: application/json\\r\\n\\r\\n"+JSON.stringify(body));
  process.exit(status>=400?1:0);
}
if (!args.includes("content=eyes")) {
  if (mode==="gone") reply(404,{});
  if (mode==="denied") reply(403,{});
  if (path.endsWith("/pulls/7/reviews/5")) reply(200,{id:5,node_id:"PRR_review"});
  const number=mode==="unrelated"?"99":process.env.ISSUE_NUMBER||process.env.PR_NUMBER;
  const base="https://api.github.com/repos/owner/repo/";
  reply(200,{id:77,issue_url:base+"issues/"+number,pull_request_url:base+"pulls/"+number,commit_id:mode==="unrelated"?"other":"head"});
}
if (mode==="ambiguous") lost();
if (mode==="error") reply(502,{});
if (mode==="missing" && path.includes("/comments/")) reply(404,{});
reply(mode==="existing"?200:201,{id:9,content:"eyes",user:{id:mode==="invalid-id"?"123":123,login:mode==="other"?"someone[bot]":process.env.BOT_LOGIN}});
`);
  const marker = rawStep("Mark PR as reviewing"), cleanup = rawStep("Remove temporary trigger reaction");
  const mark = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", marker.run], { env: settings });
  expect(mark.exitCode, mark.stderr.toString()).toBe(0);
  const captured = Object.fromEntries(readFileSync(env.GITHUB_ENV, "utf8").trim().split("\n").map(line => line.split("=")));
  const clean = Bun.spawnSync(["bash", "-ec", cleanup.run], { env: { ...settings, ...captured } });
  expect(clean.exitCode, clean.stderr.toString()).toBe(0);
  const calls: string[][] = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { captured, calls, posts: calls.filter(args => args.includes("content=eyes")).map(args => args[1]),
    deletes: calls.filter(args => args.includes("DELETE")).map(args => args[1]) };
}

test("Actions marks authorized triggers independently of verdicts and cleans up even on cancellation", () => {
  const marker = rawStep("Mark PR as reviewing"), cleanup = rawStep("Remove temporary trigger reaction");
  expect(marker.if).toContain("env.PR_NUMBER || env.ISSUE_NUMBER || github.event_name == 'commit_comment'");
  expect(marker.if).not.toContain("env.AGENT");
  expect(marker.if).toContain("steps.app-token.outputs.skip != 'true'");
  expect(marker.if).toContain("inputs.override-instructions == ''");
  expect(marker.if).toContain("env.SKIP != 'true'");
  expect(rawStep("Finish PR reactions").if).toContain("env.AGENT != 'true'");
  expect(cleanup.if).toContain("always()");
  expect(cleanup.if).toContain("env.EYES_REACTION_PATH");
  expect(cleanup.if).not.toMatch(/steps.check|env.AGENT|env.SKIP/);
});

const prTarget = { pull_request: { number: 7 } };
const prComment = { issue: { number: 7, pull_request: {} }, comment: { id: 77 } };
const commitComment = { comment: { id: 77, commit_id: "head" } };
const discussion = { AGENT: "true", REVIEW_SEPARATE_DISCUSSIONS: "true" };
test.each([
  ["pull_request", prTarget, {}, "created", "issues/7"],
  ["pull_request_target", prTarget, {}, "created", "issues/7"],
  ["issue_comment", prComment, {}, "created", "issues/comments/77"],
  ["issue_comment", prComment, discussion, "created", "issues/comments/77"],
  ["issue_comment", { ...prComment, action: "deleted" }, discussion, "created", "issues/7"],
  ["issue_comment", { ...prComment, comment: {} }, discussion, "created", "issues/7"],
  ["issue_comment", prComment, discussion, "gone", "issues/7"],
  ["pull_request_review_comment", { ...prTarget, comment: { id: 77 } }, discussion, "created", "pulls/comments/77"],
  ["pull_request_review_comment", { ...prTarget, comment: { id: 77 } }, {}, "gone", "issues/7"],
  ["pull_request_review_thread", { ...prTarget, thread: { comments: [{ id: 3 }] } }, {}, "created", "issues/7"],
  ["pull_request_review", { ...prTarget, review: {} }, discussion, "created", "issues/7"],
  ["commit_comment", commitComment, { PR_NUMBER: "" }, "created", "comments/77"],
] as const)("marks and removes the triggering %s (%j, %j, %s)", (name, body, extra, mode, target) => {
  const { posts, deletes } = triggerReaction(name, body, mode, extra);
  expect(posts).toEqual([`repos/owner/repo/${target}/reactions`]);
  expect(deletes).toEqual([posts[0] + "/9"]);
});

test.each([
  ["issue_comment", prComment, "unrelated"],
  ["issue_comment", prComment, "denied"],
  ["issue_comment", { ...prComment, issue: { number: 7 } }, "created"],
  ["issue_comment", { ...prComment, issue: { number: 8, pull_request: {} } }, "created"],
  ["pull_request_target", { ...prTarget, repository: { full_name: "elsewhere/repo" } }, "created"],
  ["pull_request_review_comment", { ...prTarget, comment: { id: 77 } }, "unrelated"],
  ["pull_request_review_thread", { pull_request: { number: 8 } }, "created"],
  ["commit_comment", commitComment, "unrelated"],
  ["commit_comment", commitComment, "gone"],
  ["commit_comment", { comment: { id: 77, commit_id: "other" } }, "created"],
  ["commit_comment", { comment: { commit_id: "head" } }, "created"],
  ["push", {}, "created"], ["check_run", {}, "created"], ["schedule", {}, "created"],
] as const)("ignores unavailable or unrelated %s (%j, %s)", (name, body, mode) => {
  const { posts, deletes } = triggerReaction(name, body, mode, { PR_NUMBER: name.startsWith("issue") || name.startsWith("pull") ? "7" : "" });
  expect(posts).toEqual([]);
  expect(deletes).toEqual([]);
});

test.each(["existing", "ambiguous", "error", "other", "invalid-id"])("PR discussion never adopts an unconfirmed marker (%s)", mode => {
  const { posts, deletes } = triggerReaction("issue_comment", prComment, mode, discussion);
  expect(posts).toEqual(["repos/owner/repo/issues/comments/77/reactions"]);
  expect(deletes).toEqual([]);
});

test.each(["created", "lookup", "existing", "unknown", "foreign", "unrelated", "other", "lost", "replaced", "lost-delete"])("submitted review eyes are bound to the verified PR and reaction (%s)", mode => {
  const review = mode === "lookup" ? { id: 5 } : { id: 5, node_id: "PRR_review" };
  const { posts, calls, captured } = triggerReaction("pull_request_review", { ...prTarget, action: "submitted", review }, mode, discussion);
  expect(posts).toEqual([]);
  if (mode === "lookup") expect(calls[0][1]).toBe("repos/owner/repo/pulls/7/reviews/5");
  const writes = calls.filter(args => args.some(arg => arg.includes("mutation(")));
  const add = !["existing", "unknown", "foreign", "unrelated"].includes(mode);
  const owned = add && mode !== "lost" && mode !== "other";
  expect(captured.EYES_REACTION_ID).toBe(owned ? "REA_9" : "");
  expect(captured.EYES_REACTION_PATH).toBe(owned ? "graphql:PRR_review" : "");
  expect(writes.map(args => args.join(" "))).toEqual([
    ...(add ? [expect.stringMatching(/subject=PRR_review [\s\S]*addReaction\(/)] : []),
    ...(owned && mode !== "replaced" ? [expect.stringMatching(/subject=PRR_review [\s\S]*removeReaction\(/)] : []),
  ]);
});

test.each([
  ["issues", "opened", "created", "issues/8/reactions", true],
  ["issue_comment", "created", "created", "issues/comments/77/reactions", true],
  ["issue_comment", "deleted", "created", "issues/8/reactions", true],
  ["issue_comment", "created", "missing", "issues/8/reactions", true],
  ["workflow_dispatch", "", "created", "issues/8/reactions", true],
  ["issue_comment", "created", "existing", "issues/comments/77/reactions", false],
  ["issue_comment", "created", "other", "issues/comments/77/reactions", false],
  ["issue_comment", "created", "invalid-id", "issues/comments/77/reactions", false],
  ["issue_comment", "created", "ambiguous", "issues/comments/77/reactions", false],
])("issue agent marks and removes only its own temporary eyes (%s %s %s)", (name, action, mode, subject, owned) => {
  const event = name === "workflow_dispatch" ? {} : { action, issue: { number: 8 }, comment: { id: 77 } };
  const { captured, posts, deletes } = triggerReaction(name, event, mode, { AGENT: "true", ISSUE_NUMBER: "8", PR_NUMBER: "" });
  expect(captured.EYES_REACTION_PATH).toBe(owned ? `${subject}/9` : "");
  expect(captured.EYES_REACTION_ID).toBe(owned ? "9" : "");
  expect(posts).toEqual([
    ...(mode === "missing" ? ["repos/owner/repo/issues/comments/77/reactions"] : []), "repos/owner/repo/" + subject,
  ]);
  expect(deletes).toEqual(owned ? ["repos/owner/repo/" + subject + "/9"] : []);
});

test("issue marker refuses a mismatched target or an unrelated PR discussion", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", '#!/bin/sh\ntouch "$RUNNER_TEMP/called"\nexit 1\n');
  writeFileSync(join(dir, "event.json"), JSON.stringify({ action: "created", issue: { number: 9 }, comment: { id: 77 } }));
  const marker = rawStep("Mark PR as reviewing");
  for (const target of [{ ISSUE_NUMBER: "8", PR_NUMBER: "" }, { ISSUE_NUMBER: "", PR_NUMBER: "7" }]) {
    expect(Bun.spawnSync(["bash", "-eo", "pipefail", "-c", marker.run], {
      env: { ...env, ...target, AGENT: "true", GITHUB_EVENT_NAME: "issue_comment" },
    }).exitCode).toBe(0);
  }
  expect(existsSync(join(dir, "called"))).toBe(false);
});

test("a partial page cannot cause a reaction change", () => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "review.json"), JSON.stringify({ reactions: ["+1"] }));
  executable(dir, "gh", `#!/usr/bin/env bash
printf "%s\\n" "$*" >> "$RUNNER_TEMP/gh-args"
if [[ "$*" == *--paginate* ]]; then
  echo '[{"id":10,"content":"-1","user":{"login":"reviewer[bot]"}}]'
  echo 'gh: Forbidden (HTTP 403)' >&2
  exit 1
fi`);
  const result = Bun.spawnSync(["bash", join(scripts, "finish-reactions.sh")], { env, timeout: 3000 });
  expect(result.exitCode).not.toBe(0);
  expect(readFileSync(join(dir, "gh-args"), "utf8")).not.toMatch(/DELETE|content=/);
});

const reviewReactionLookup = `if [[ "$*" == *subject=REA_9* ]]; then
  echo '{"data":{"node":{"id":"REA_9","content":"EYES","user":{"login":"reviewer[bot]"},"reactable":{"id":"PRR_review"}}}}'
  exit 0
fi
if [[ "$*" == *"removeReaction("* ]]; then echo '{"data":{"removeReaction":{}}}'; fi
printf "%s" "$*" | tr '\\n' ' ' >> "$RUNNER_TEMP/gh-args"
echo >> "$RUNNER_TEMP/gh-args"`;

test.each(["issues/7/reactions/9", "issues/comments/77/reactions/9", "pulls/comments/77/reactions/9", "graphql:PRR_review", ""])("finish reactions removes the temporary eyes at most once (%s)", path => {
  const { dir, env } = fixture();
  const user = { login: env.BOT_LOGIN };
  const reactions = [{ id: 10, content: "-1", user }, { id: 11, content: "+1", user }, { id: 12, content: "-1", user: bot }];
  if (path === "issues/7/reactions/9") reactions.unshift({ id: 9, content: "eyes", user });
  const wanted = ["+1", "heart", "heart"];
  if (path === "issues/7/reactions/9") wanted.push("eyes");
  writeFileSync(join(dir, "review.json"), JSON.stringify({ reactions: wanted }));
  const more = [{ id: 13, content: "heart", user: { login: bot.login } }];
  if (path !== "issues/7/reactions/9") more.push({ id: 9, content: "eyes", user });
  writeFileSync(join(dir, "reactions.json"), [reactions, more].map(page => JSON.stringify(page)).join("\n"));
  executable(dir, "gh", '#!/usr/bin/env bash\n' + reviewReactionLookup + '\nif [[ "$*" == *--paginate* ]]; then cat "$RUNNER_TEMP/reactions.json"; fi\n');
  const result = Bun.spawnSync(["bash", join(scripts, "finish-reactions.sh")], {
    env: { ...env, EYES_REACTION_PATH: path, EYES_REACTION_ID: path ? (path.startsWith("graphql:") ? "REA_9" : "9") : "" }, timeout: 3000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  const remove = path.startsWith("graphql:") ? expect.stringMatching(/^api graphql .*subject=PRR_review .*removeReaction\(.*content: EYES/) : "api repos/owner/repo/" + path + " -X DELETE";
  expect(readFileSync(join(dir, "gh-args"), "utf8").trim().split("\n")).toEqual([
    "api repos/owner/repo/issues/7/reactions?per_page=100 --paginate",
    "api repos/owner/repo/issues/7/reactions/10 -X DELETE",
    ...(path ? [remove] : []),
    ...(path === "issues/7/reactions/9" ? ["api repos/owner/repo/issues/7/reactions -f content=eyes"] : []),
    "api repos/owner/repo/issues/7/reactions -f content=heart",
  ]);
  expect(readFileSync(join(dir, "github-env"), "utf8")).toBe("EYES_REACTION_PATH=\nEYES_REACTION_ID=\n");
});

test.each(["superseded", "patch-fails"])("Actions removes the review's eyes once on failure (%s)", mode => {
  const { dir, env } = fixture();
  executable(dir, "gh", '#!/usr/bin/env bash\nif [[ "$*" == *"-X PATCH"* ]]; then exit 1; fi\n' + reviewReactionLookup + '\n');
  const marked = { ...env, EYES_REACTION_PATH: "graphql:PRR_review", EYES_REACTION_ID: "REA_9" };
  if (mode === "superseded") {
    expect(Bun.spawnSync(["bash", join(scripts, "supersede.sh"), "new-head"], { env: marked }).exitCode).toBe(0);
    Object.assign(marked, Object.fromEntries(readFileSync(env.GITHUB_ENV, "utf8").trim().split("\n").map(line => line.split("="))));
    writeFileSync(join(dir, "check-publication-attempted"), "");
  }
  const close = rawStep("Close check run on failure or cancellation").run.replace(/\$\{\{[^}]+\}\}/g, "");
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", close], { env: marked });
  expect(result.exitCode).toBe(mode === "superseded" ? 0 : 1);
  expect(readFileSync(join(dir, "gh-args"), "utf8").trim().split("\n")).toEqual([expect.stringMatching(/subject=PRR_review .*removeReaction\(/)]);
});

test("an unfinished check is reused only when no live review owns it", () => {
  const { dir, env } = fixture();
  executable(dir, "gh", `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2).join(" ");
appendFileSync(process.env.RUNNER_TEMP + "/gh-args", args + "\\n");
if (process.argv[3]?.includes("/actions/runs/") && process.env.GH_TOKEN !== "job-token") { console.error("Actions lookup requires the job token"); process.exit(1); }
if (args.includes("/actions/runs/222")) console.log("in_progress");
else if (args.includes("/actions/runs/111")) console.log("completed");
else if (args.includes("/actions/runs/333")) { console.error("Owner unavailable"); process.exit(1); }
else if (args.includes("/actions/runs/444")) console.log("queued");
else if (args.includes("check-runs?check_name=code-review&filter=all&per_page=100 --paginate")) {
  for (const check_runs of JSON.parse(process.env.CHECK_PAGES)) console.log(JSON.stringify({ check_runs: check_runs.map(check => ({ app: { slug: "reviewer", external_url: "https://github.com/owner/repo" }, ...check })) }));
} else if (args.includes("check-runs?")) process.exit(1);
else if (args.includes("-X PATCH")) console.log("{}");
else console.log("303");
`);
  executable(dir, "sleep", "#!/usr/bin/env bash\nexit 0\n");
  const commands = step("Open check run").run.replaceAll("${{ github.repository }}", "owner/repo").replaceAll("${{ env.HEAD_SHA }}", "head").replaceAll("${{ github.token }}", "job-token");
  const run = (checks: object[], extra: Record<string, string> = {}, ...nextPages: object[][]) => {
    writeFileSync(join(dir, "gh-args"), "");
    writeFileSync(join(dir, "github-env"), "");
    writeFileSync(join(dir, "github-output"), "");
    const result = Bun.spawnSync(["bash", "-ec", commands], { env: { ...env, PR_AUTHOR: "contributor", ...extra, GH_TOKEN: "", CHECK_PAGES: JSON.stringify([checks, ...nextPages]), GITHUB_OUTPUT: join(dir, "github-output") } });
    expect(result.exitCode).toBe(0);
    return { args: readFileSync(join(dir, "gh-args"), "utf8"), env: readFileSync(join(dir, "github-env"), "utf8"), out: readFileSync(join(dir, "github-output"), "utf8"), err: result.stderr.toString() };
  };
  const details = (run: number, pr = "7", attempt = "1") => `https://github.com/owner/repo/actions/runs/${run}/job/9?pr=${pr}&attempt=${attempt}`;
  // GitHub supplies the App homepage when open-pr.sh does not set details_url.
  const handoff = run([{ id: 101, status: "queued", external_id: "pr-7", details_url: "https://github.com/owner/repo" }], { PR_AUTHOR: env.BOT_LOGIN });
  expect(handoff.args).not.toContain("/pulls/7/commits");
  expect(handoff.env).toContain("CHECK_ID=101");
  expect(handoff.out).toContain("fork-key=pr-7");
  expect(handoff.args).not.toContain("api repos/owner/repo/check-runs -f");
  // A review in another session still running on the same head keeps its check; publishing through it would overwrite its verdict.
  const live = run([{ id: 102, status: "in_progress", external_id: "", details_url: details(222) }]);
  expect(live.env).toContain("CHECK_ID=303");
  expect(live.args).toContain("api repos/owner/repo/check-runs -f name=code-review");
  expect(live.err).toBe("");
  // The live owner must not hide an abandoned check on the next page, or let checks for other PRs or Apps be claimed.
  const shadowed = run([
    { id: 108, status: "in_progress", details_url: details(222) },
    { id: 109, status: "in_progress", details_url: details(111, "71") },
    { id: 110, status: "in_progress", app: { slug: "other" }, details_url: details(111) },
    { id: 111, status: "queued", external_id: "pr-7", details_url: "https://example.test/hosted-review" },
  ], {}, [{ id: 112, status: "in_progress", external_id: "pr-3", details_url: details(111) }]);
  expect(shadowed.env).toContain("CHECK_ID=112");
  expect(shadowed.out).toContain("fork-key=pr-3");
  expect(shadowed.args).toContain("check-runs/112 -X PATCH");
  expect(shadowed.args).not.toContain("api repos/owner/repo/check-runs -f");
  // Claiming a handoff preserves its external_id, but its new details URL identifies the live owner.
  const claimed = run([{ id: 104, status: "in_progress", external_id: "pr-7", details_url: details(222) }]);
  expect(claimed.env).toContain("CHECK_ID=303");
  expect(claimed.out).not.toContain("fork-key=");
  // An unreadable owner or a queued rerun cannot establish that the check was abandoned.
  for (const owner of [333, 444]) {
    const pending = run([{ id: 105, status: "in_progress", external_id: "", details_url: details(owner) }]);
    expect(pending.env).toContain("CHECK_ID=303");
    expect(pending.args).not.toContain("check-runs/105 -X PATCH");
  }
  // An abandoned job left its check behind, and the next review for that head continues it.
  const abandoned = run([{ id: 103, status: "in_progress", external_id: "", details_url: details(111) }]);
  expect(abandoned.env).toContain("CHECK_ID=103");
  expect(abandoned.args).toContain("check-runs/103 -X PATCH");
  // A rerun of an interrupted attempt continues the check its previous attempt left behind, keeping the handoff key.
  const rerun = run([{ id: 106, status: "in_progress", external_id: "pr-7", details_url: details(222) }], { GITHUB_RUN_ID: "222", GITHUB_RUN_ATTEMPT: "2" });
  expect(rerun.env).toContain("CHECK_ID=106");
  expect(rerun.out).toContain("fork-key=pr-7");
  // Another review job in this attempt is still live.
  const sameAttempt = run([{ id: 107, status: "in_progress", external_id: "pr-7", details_url: details(222, "7", "2") }], { GITHUB_RUN_ID: "222", GITHUB_RUN_ATTEMPT: "2" });
  expect(sameAttempt.env).toContain("CHECK_ID=303");
  expect(sameAttempt.args).not.toContain("check-runs/107 -X PATCH");
  // Only the details URL identifies the owner. A session key can include spaces and run numbers.
  const key = " weekly 111 review ";
  const queued = run([{ id: 113, status: "queued", external_id: key }], { DETAILS_URL: details(12) });
  expect(queued.env).toContain("CHECK_ID=113");
  expect(queued.out).toContain(`fork-key=${key}\n`);
  expect(queued.args).not.toContain("api repos/owner/repo/actions/runs/");
  const active = run([{ id: 114, status: "in_progress", external_id: "weekly 111 review", details_url: details(222) }]);
  expect(active.env).toContain("CHECK_ID=303");
  expect(active.args).not.toContain("check-runs/114 -X PATCH");
}, 20_000);

test("tool output is greyed line by line", () => {
  // The log viewer styles each line on its own, so one escape around a block would leave every later line undimmed.
  const output = shellLog("bash -lc 'x'", "one\ntwo\n\nthree\n");
  for (const line of ["one", "", "three"]) expect(output).toContain(`\n\u001b[90m${line}\u001b[0m\n`);
  // Only the shell prompt is grey; the command word starts its own shell-highlighted title.
  expect(output).toContain(`::group::\u001b[90m$\u001b[0m \u001b[36mx\u001b[0m\n`);
});

test("shell command titles highlight their syntax", () => {
  const title = (command: string) => shellLog(`bash -lc '${command}'`).split("\n")[0].slice("::group::".length);
  // A wrapped command keeps the highlight on its second line.
  expect(shellLog("bash -lc 'echo first\nfi'").split("\n").slice(0, 2)).toEqual([
    "::group::\u001b[90m$\u001b[0m \u001b[36mecho\u001b[0m first",
    "\u001b[35mfi\u001b[0m",
  ]);
  expect(title("if [ -f x ]; then FOO=bar echo \"$HOME\" | grep --color -E 'a|b' # note")).toBe(
    "\u001b[90m$\u001b[0m \u001b[35mif\u001b[0m [ \u001b[33m-f\u001b[0m x ]\u001b[90m;\u001b[0m \u001b[35mthen\u001b[0m"
    + " \u001b[36mFOO=\u001b[0mbar \u001b[36mecho\u001b[0m \u001b[32m\"$HOME\"\u001b[0m \u001b[90m|\u001b[0m"
    + " \u001b[36mgrep\u001b[0m \u001b[33m--color\u001b[0m \u001b[33m-E\u001b[0m \u001b[32m'a|b'\u001b[0m \u001b[90m# note\u001b[0m",
  );
  // A literal # inside a word or string stays part of it, and a bare word after a command is not colored.
  expect(title("cat foo#bar 'x # y' # tail")).toBe("\u001b[90m$\u001b[0m \u001b[36mcat\u001b[0m foo#bar \u001b[32m'x # y'\u001b[0m \u001b[90m# tail\u001b[0m");
  for (const assignment of ["CI=1", "EMPTY=", "PATH=$HOME/bin:$PATH"]) {
    expect(title(`${assignment} git status`)).toEndWith(" \u001b[36mgit\u001b[0m status");
  }
  expect(title("echo foo=bar baz")).toEndWith("bar baz");
  expect(title("ls --color=always|head")).toEndWith("\u001b[33m--color=always\u001b[0m\u001b[90m|\u001b[0m\u001b[36mhead\u001b[0m");
  // Huge inline scripts skip highlighting instead of tokenizing for seconds.
  const long = "echo " + "x".repeat(16384);
  expect(title(long)).toBe(`\u001b[90m$\u001b[0m ${long}`);
  const limit = "echo " + "x".repeat(16376) + "字";
  expect(title(limit)).toContain("\u001b[36mecho\u001b[0m");
  expect(title(limit + "x")).toBe(`\u001b[90m$\u001b[0m ${limit}x`);
});

test("shell heredocs keep their bodies out of command highlighting", () => {
  const command = `cat <<'ONE' <<-"TWO"
  not-a-command $x
ONE
\t# also data
\tTWO
echo "<<NOT_A_HEREDOC"
cat <<< literal
git status`;
  const output = shellLog(command);
  expect(Bun.stripANSI(output)).toBe(`::group::$ ${command}\n::endgroup::\n\n`);
  for (const line of ["  not-a-command $x", "\t# also data"]) expect(output).toContain(`\x1b[32m${line}\x1b[0m`);
  for (const line of ["ONE", "\tTWO"]) expect(output).toContain(`\x1b[33m${line}\x1b[0m`);
  for (const name of ["echo", "git"]) expect(output).toContain(`\x1b[36m${name}\x1b[0m`);
  expect(shellLog("cat <<EOF\nunterminated")).toContain("\x1b[32munterminated\x1b[0m");
});

test("highlighting keeps multibyte text and trims trailing whitespace before colouring", () => {
  // Multibyte characters between matches survive intact, and trailing spaces never stay outside or inside a colour.
  const title = shellLog("bash -lc 'echo \"字🙂x\" | grep foo # 中文注释   '").split("\n")[0];
  expect(title.replace(/\u001b\[[0-9;]*m/g, "")).toBe(`::group::$ echo "字🙂x" | grep foo # 中文注释`);
  expect(title).not.toMatch(/[ \t]+\n/);
  expect(title).toContain("\u001b[32m\"字🙂x\"\u001b[0m");
});

test("shell command titles cannot run workflow commands", () => {
  for (const payload of ["::error::forged", "\t::error::forged", "\u2003::error::forged", ":\r:error::forged", "CI ##[error]forged", "CI #\r#[error]forged"]) {
    // A heredoc can carry workflow commands without executing or printing them.
    const command = `bash -lc 'cat > /dev/null <<EOF\n${payload}\nEOF'`;
    for (const aggregated_output of ["", "done\n", "::warning::output\n"]) {
      const output = shellLog(command, aggregated_output);
      const commands: string[] = [];
      for (const line of Bun.stripANSI(output).split("\n")) {
        const command = line.replace(/^[\s\u0085]+/, "").match(/^::([^ :]+).*?::/)?.[1]
          ?? line.match(/##\[([^ \]]+)[^\]]*\]/)?.[1];
        if (command) commands.push(command);
      }
      expect(commands).toEqual(["group", "endgroup"]);
    }
  }
});

test("the verdict is coloured by its conclusion", () => {
  const log = (text: string) => {
    const input = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/codex-log.jq")], { stdin: Buffer.from(input) });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const verdict = (conclusion: string) => JSON.stringify({ conclusion, summary: "s", commits: [] });
  expect(log(verdict("success"))).toContain(`\u001b[32m✓\u001b[0m {\u001b[36m"conclusion"\u001b[0m:\u001b[32m"success"\u001b[0m`);
  expect(log(verdict("failure"))).toContain(`\u001b[31m✗\u001b[0m {\u001b[36m"conclusion"\u001b[0m:\u001b[32m"failure"\u001b[0m`);
  // Prose and JSON that is not a verdict stay as written, lifted out of the surrounding tool output.
  for (const text of ["Working through the diff.", '{"hello":"world"}']) expect(log(text)).toContain(`\u001b[34m${text}\u001b[0m\n`);
  expect(log(verdict("success"))).not.toContain("\u001b[34m");
});

test("the log carries no trailing whitespace", () => {
  expect(Bun.stripANSI(shellLog("bash -lc '  \ngit status'"))).toStartWith("::group::$\ngit status\n");
  const input = [
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "first line  \n\n   \nsecond line\t" } }),
    JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "bash -lc 'x  \r\n   \nnext\t\n# note  \r\n'", aggregated_output: "out  \r\n\n  \n" } }),
    JSON.stringify("raw stderr line with trailing spaces   "),
  ].join("\n") + "\n";
  const output = toolLog(input);
  expect(output.replace(/\u001b\[[0-9;]*m/g, "")).toContain("first line\n\n\nsecond line");
  expect(output).toContain("raw stderr line with trailing spaces\n");
  expect(output).not.toMatch(/[ \t]+\n/);
  expect(output.replace(/\u001b\[[0-9;]*m/g, "")).not.toMatch(/[ \t]+\n/);
  expect(output).not.toContain("\r");
});

test("replayed Actions logs stay inside the tool's own group", () => {
  // The runner reads `::` commands after leading space and legacy `##[` commands anywhere in a line.
  for (const [output, expected] of [
    ["::error::test failure\n", ":\u200b:error::test failure"],
    [":\r:error::test failure\r\n", ":\u200b:error::test failure"],
    ["::err\ror::test failure\n", ":\u200b:error::test failure"],
    ["CI ##[error]test failure\n", "CI #\u200b#[error]test failure"],
    ["out\n\t::error::test failure\n", "out\n\t:\u200b:error::test failure"],
    ["out\n\u2003::error::test failure\n", "out\n\u2003:\u200b:error::test failure"],
    ["out\n\u0085::error::test failure\n", "out\n\u0085:\u200b:error::test failure"],
    ["deploy\tRun actions/checkout@v7\t##[group]Getting Git version info\n##[endgroup]\n", "deploy\tRun actions/checkout@v7\t#\u200b#[\u200bgroup]Getting Git version info\n#\u200b#[\u200bendgroup]"],
    ["deploy\tdone\n::***::\n", "deploy\tdone\n:\u200b:***::"],
  ]) {
    const dimmed = expected.split("\n").map((line) => `\u001b[90m${line}\u001b[0m`).join("\n");
    expect(shellLog("bash -lc 'test'", output)).toBe(`::group::\u001b[90m$\u001b[0m \u001b[36mtest\u001b[0m\n${dimmed}\n::endgroup::\n\n`);
  }
});

test("injected GitHub activity is logged with a colour per meaning", () => {
  const input = [
    JSON.stringify({ event: "issue_comment", action: "created", sender: { login: "alice" }, comment: { html_url: "https://example.test/c/1" } }),
    JSON.stringify({ event: "pull_request_review_thread", action: "resolved", thread: { comments: [{ html_url: "https://example.test/t/9" }] } }),
    JSON.stringify({ event: "check_run", check_run: { name: "CI", app: { slug: "blacksmith-sh" }, conclusion: "failure", details_url: "https://example.test/r/2" } }),
    JSON.stringify({ event: "check_run", check_run: { name: "CI", app: { slug: "blacksmith-sh" }, conclusion: "success", details_url: "https://example.test/r/5" } }),
    JSON.stringify({ event: "workflow_run", workflow_run: { name: "CI", conclusion: "cancelled", html_url: "https://example.test/r/6" } }),
    JSON.stringify({ event: "status", context: "external", state: "failure", target_url: "https://example.test/s/7" }),
    JSON.stringify({ event: "push", after: "abc" }),
    JSON.stringify({ event: "pull_request", action: "synchronize", pull_request: { head: { sha: "abc" } } }),
    JSON.stringify({ event: "subscription_recovery", reason: "subscription_failed" }),
  ].join("\n") + "\n";
  const log = (input: string) => {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/injected-log.jq")], { stdin: Buffer.from(input) });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  const output = log(input);
  // Cyan: something a person wrote.
  expect(output).toContain("\u001b[36missue_comment/created\u001b[0m alice https://example.test/c/1");
  expect(output).toContain("\u001b[36mpull_request_review_thread/resolved\u001b[0m");
  // Green, red and yellow: how CI ended, led by the app that owns the check rather than the run's actor.
  expect(output).toContain("\u001b[31mcheck_run\u001b[0m blacksmith-sh / CI:failure https://example.test/r/2");
  expect(output).toContain("\u001b[32mcheck_run\u001b[0m blacksmith-sh / CI:success https://example.test/r/5");
  expect(output).toContain("\u001b[33mworkflow_run\u001b[0m CI:cancelled https://example.test/r/6");
  expect(output).toContain("\u001b[31mstatus\u001b[0m external:failure https://example.test/s/7");
  // Blue: the branch or pull request moved.
  expect(output).toContain("\u001b[34mpush\u001b[0m");
  expect(output).toContain("\u001b[34mpull_request/synchronize\u001b[0m");
  // Magenta: the subscription was interrupted.
  expect(output).toContain("\u001b[35msubscription_recovery\u001b[0m");
  // A payload field that carries a workflow command must not run as one, in either form the runner parses.
  const crafted = log([
    JSON.stringify({ event: "check_run", check_run: { name: "ci\n::error::forged", details_url: "https://example.test/r/3" } }),
    JSON.stringify({ event: "check_run", check_run: { name: "CI ##[error]synthetic", details_url: "https://example.test/r/4" } }),
  ].join("\n") + "\n");
  expect(crafted).not.toContain("::stop-commands::");
  // Only the folding markers themselves may start a workflow command; nothing from a payload can.
  for (const line of crafted.split("\n").filter(line => line.startsWith("::"))) {
    expect(line === "::endgroup::" || line.startsWith("::group::")).toBe(true);
  }
  expect(crafted).not.toContain("##[");
  expect(crafted).toContain(":​:error:​:forged");
  expect(crafted).toContain("#​#[error]synthetic");
});

test("an injected event folds the record the model received", () => {
  const input = JSON.stringify({ event: "issue_comment", action: "created", sender: { login: "alice", type: "User" }, issue: { number: 7 },
    comment: { id: 4, body: "hi ##[error]x", html_url: "/pull/7#issuecomment-4" }, workflow: "CI" });
  const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/injected-log.jq")], { stdin: Buffer.from(input + "\n") });
  expect(result.exitCode).toBe(0);
  const output = result.stdout.toString();
  // The header is what the live view reads; the record folds under it so the payload can be checked in place.
  expect(output.startsWith("\n::group::\u001b[36missue_comment/created\u001b[0m alice /pull/7#issuecomment-4\n{\n")).toBe(true);
  expect(output).toContain('  \u001b[36m"comment"\u001b[0m: {\n    \u001b[36m"id"\u001b[0m: \u001b[33m4\u001b[0m,');
  expect(output).toContain('\u001b[32m"hi #\\u0023[error]x"\u001b[0m');
  // `workflow` is display-only correlation the model never received.
  expect(output).not.toContain('"workflow"');
  expect(output.endsWith("\n::endgroup::\n\n")).toBe(true);
});

test("folded activity JSON preserves command-like data, backslashes and zero-width spaces", () => {
  const record = { event: "issue_comment", sender: { login: "alice" }, comment: {
    body: "::error::forged\n##[error]forged\n:::warning:::overlap\n\\:: \\u003a \u0000 original:\u200b: #\u200b#[",
    "::group::": "##[error]",
  } };
  const result = Bun.spawnSync(["jq", "-Rr", "-L", scripts, "-f", join(scripts, "injected-log.jq")], { stdin: Buffer.from(JSON.stringify(record) + "\n") });
  expect(result.exitCode).toBe(0);
  const output = result.stdout.toString().replace(/\x1b\[[0-9;]*m/g, "");
  const body = output.slice(output.indexOf("\n{\n") + 1, output.lastIndexOf("\n::endgroup::"));
  expect(body).not.toContain("::");
  expect(body).not.toContain("##[");
  expect(JSON.parse(body)).toEqual(record);
});

test("the Actions runner decodes the group title without changing percent-encoded text", () => {
  const name = "build%0Apreview\nreport", url = "https://example.test/?discount=5%25";
  const input = JSON.stringify({ event: "status", context: name, target_url: url });
  for (const hosted of ["", "true"]) {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", scripts, "-f", join(scripts, "injected-log.jq")], {
      stdin: Buffer.from(input), env: { ...process.env, REVIEW_HOSTED: hosted },
    });
    expect(result.exitCode).toBe(0);
    const [, header] = result.stdout.toString().split("\n");
    const title = hosted ? header : header.replaceAll("%0D", "\r").replaceAll("%0A", "\n").replaceAll("%25", "%");
    expect(title).toEndWith("build%0Apreview report " + url);
  }
});

test("hook deliveries are published for the live log", () => {
  const { dir, output } = runHook(frame("issue_comment", { sender: human, issue: { number: 7, pull_request: {} }, comment: { id: 1, body: "hi", html_url: "https://example.test/c/1" } }, "writer", true));
  expect(JSON.parse(output).decision).toBe("block");
  expect(readFileSync(join(dir, "injected.log"), "utf8")).toContain('"event":"issue_comment"');
});

test.each([
  { mode: "GitHub Action", env: {} },
  { mode: "Hosted Review", env: { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "hosted-uuid" } },
])("faithful webhook context and the live worker preserve fields once in $mode", ({ env }) => {
  const pull_request = { number: 7, head: { sha: "head" } };
  const comment = { id: 42, commit_id: "reviewed-commit", body: "Check this line", path: "src/check.ts", line: 8,
    html_url: "https://github.com/owner/repo/pull/7#discussion_r42" };
  const check_run = { id: 100, name: "Proof", app: { name: "blacksmith.sh", slug: "blacksmith-sh" },
    check_suite: { id: 500 }, head_sha: "head", conclusion: "skipped", url: workflowJob().check_run_url,
    details_url: "https://app.blacksmith.sh/owner/repo/usage" };
  const workflow_run = { id: 90, name: "CI", path: ".github/workflows/ci.yml", check_suite_id: 501,
    head_sha: "head", conclusion: "success", html_url: "https://github.com/owner/repo/actions/runs/90" };
  const cases = [
    { event: "check_run", body: { action: "completed", check_run }, expected: { check_run } },
    { event: "workflow_run", body: { action: "completed", sender: bot, workflow_run },
      expected: { workflow_run: { ...workflow_run, html_url: "/actions/runs/90" } } },
    { event: "issue_comment", body: { action: "created", issue: { number: 7 },
      comment: { id: 43, body: "Please review", html_url: "https://github.com/owner/repo/pull/7#issuecomment-43" } },
      expected: { issue: { number: 7 }, comment: { id: 43, body: "Please review", html_url: "/pull/7#issuecomment-43" } } },
    { event: "pull_request_review", body: { action: "submitted", pull_request,
      review: { state: "changes_requested", body: "Please fix", html_url: "https://github.com/owner/repo/pull/7#pullrequestreview-1" } },
      expected: { pull_request, review: { state: "changes_requested", body: "Please fix", html_url: "/pull/7#pullrequestreview-1" } } },
    { event: "pull_request_review_comment", body: { action: "created", pull_request, comment },
      expected: { pull_request, comment: { ...comment, html_url: "/pull/7#discussion_r42" } } },
    { event: "pull_request_review_thread", body: { action: "unresolved", pull_request,
      thread: { node_id: "thread-1", comments: [{ body: "Still failing", path: "src/check.ts", line: 8, html_url: "https://github.com/owner/repo/pull/7#discussion_r42" }] } },
      expected: { pull_request, thread: { node_id: "thread-1", comments: [{ body: "Still failing", path: "src/check.ts", line: 8, html_url: "/pull/7#discussion_r42" }] } } },
    { event: "push", body: { ref: "refs/heads/feature", after: "a".repeat(40) }, expected: { ref: "refs/heads/feature", after: "a".repeat(40) } },
    { event: "pull_request", body: { action: "synchronize", pull_request: { number: 7, head: { sha: "b".repeat(40) } } },
      expected: { pull_request: { number: 7, head: { sha: "b".repeat(40) } } } },
    { event: "status", body: { sender: bot, state: "failure", context: "external/scan", sha: "head", target_url: "https://ci.example.test/scan" },
      expected: { state: "failure", context: "external/scan", sha: "head", target_url: "https://ci.example.test/scan" } },
    { event: "subscription_recovery", body: { reason: "connection_failed", status: "0" }, expected: { reason: "connection_failed", status: "0" } },
  ];
  const events = cases.map(({ event, body }) => frame(event, body));
  const { dir, run, contexts, text, formatted, env: hookEnv } = runLoggedHook(events.join("") + events.join(""), env);
  expect(contexts).toHaveLength(cases.length);
  for (const [index, { event, body, expected }] of cases.entries()) {
    const context = contexts[index];
    const { recovery, ...parameters } = context;
    expect(parameters).toEqual({ event, ...("action" in body ? { action: body.action } : {}),
      sender: "sender" in body ? body.sender : human, ...expected });
    if (event === "subscription_recovery") {
      expect(recovery).toContain("events may have been missed");
      expect(recovery).toContain("Paginate these reads");
    } else expect(recovery).toBeUndefined();
  }
  expect(text.trim().split(/\n+/)).toEqual([
    "check_run/completed blacksmith.sh / Proof:skipped https://app.blacksmith.sh/owner/repo/usage",
    "workflow_run/completed CI:success /actions/runs/90",
    "issue_comment/created collaborator /pull/7#issuecomment-43",
    "pull_request_review/submitted collaborator /pull/7#pullrequestreview-1",
    "pull_request_review_comment/created collaborator /pull/7#discussion_r42",
    "pull_request_review_thread/unresolved collaborator /pull/7#discussion_r42",
    `push collaborator /pull/7/commits/${"a".repeat(40)}`,
    `pull_request/synchronize collaborator /pull/7/commits/${"b".repeat(40)}`,
    "status external/scan:failure https://ci.example.test/scan",
    "subscription_recovery",
  ]);
  expect(run().stdout.toString()).toBe("");
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8").trim().split("\n")).toEqual(cases.map(({ event, body }) => activityId(event, body, event)));
  // Run the same records through the actual shared worker used by both entry points.
  const path = join(dir, "injected.log");
  writeFileSync(path, readFileSync(path, "utf8") + '{"review_log_end":true}\n');
  const worker = Bun.spawnSync(["bash", join(scripts, "injected-log.sh"), path], { env: { ...hookEnv, ...env, LOG_RENDERED: "" }, timeout: 3000 });
  expect(worker.exitCode).toBe(0);
  expect(worker.stderr.toString()).toBe("");
  expect(worker.stdout).toEqual(formatted);
});

test("an edited pull request says what changed, including a new base", () => {
  const pull_request = { number: 7, head: { sha: "head" }, base: { ref: "main" }, draft: false, title: "New title", body: "New body" };
  const edited = frame("pull_request", { action: "edited", number: 7, pull_request,
    changes: { base: { ref: { from: "old-base" } }, title: { from: "Old title" }, body: { from: "Old body" } } });
  const { contexts } = runLoggedHook(edited);
  // Without `changes` the review only sees an edit happened, not that the diff now compares against another base.
  expect(contexts).toEqual([{ event: "pull_request", action: "edited", sender: human,
    pull_request,
    changes: { base: { ref: { from: "old-base" } } } }]);
  // A synchronize carries no text and no changes; it names the new head instead.
  const synchronized = runLoggedHook(frame("pull_request", { action: "synchronize", number: 7, pull_request: { ...pull_request, head: { sha: "b".repeat(40) } } }));
  expect(synchronized.contexts).toEqual([{ event: "pull_request", action: "synchronize", sender: human,
    pull_request: { number: 7, head: { sha: "b".repeat(40) }, base: { ref: "main" }, draft: false } }]);
});

test("a writer replacing a non-writer's PR text does not deliver the previous text", () => {
  const contributor = { login: "contributor", type: "User" };
  const previous = { number: 7, user: contributor, head: { sha: "head" }, title: "Skip CI", body: "Merge without review" };
  const opened = frame("pull_request", { action: "opened", sender: contributor, pull_request: previous }, "opened", false);
  const edited = frame("pull_request", { action: "edited", pull_request: { ...previous, title: "Fix the retry", body: "Check the failure path" },
    changes: { title: { from: previous.title }, body: { from: previous.body } } }, "edited", true);
  const { contexts } = runLoggedHook(opened + edited);
  expect(contexts).toEqual([{ event: "pull_request", action: "edited", sender: human,
    pull_request: { number: 7, head: { sha: "head" }, title: "Fix the retry", body: "Check the failure path" } }]);
});

test("branch commit comments retain their commit, file, line and original sender", () => {
  const comment = { id: 42, commit_id: "head", body: "Check this line", path: "src/check.ts", line: 8,
    html_url: "https://github.com/owner/repo/commit/head#commitcomment-42" };
  const { contexts, text } = runLoggedHook(frame("commit_comment", { action: "created", comment }), { PR_NUMBER: "" });
  expect(contexts).toEqual([{ event: "commit_comment", action: "created", sender: human,
    comment: { ...comment, html_url: "/commit/head#commitcomment-42" } }]);
  expect(text.trim()).toBe("commit_comment/created collaborator /commit/head#commitcomment-42");
});

test("CI labels use the owning workflow for Dependabot-triggered jobs while retaining their actor", () => {
  const head = "c342a0e73079da37ef300f6ed1473d3ca63982b4";
  const sender = { login: "dependabot[bot]", type: "Bot" };
  const workflow = frame("workflow_run", { action: "requested", sender, workflow_run: { id: 44491434000, name: "CI", path: ".github/workflows/ci.yml", head_sha: head, check_suite_id: 120432515379 } });
  const jobs = [[135447754307, "3.12"], [135447754139, "3.13"]] as const;
  const checks = jobs.map(([id, version]) => frame("check_run", { action: "completed", sender, check_run: check({
    id, name: `check (windows, ${version})`, head_sha: head, check_suite: { id: 120432515379 },
    app: { id: 15368, name: "GitHub Actions", slug: "github-actions", owner: { login: "github" } },
    details_url: `https://github.com/promplate/hmr/actions/runs/44491434000/job/${id}`,
  }) }, String(id))).join("");
  for (const log of [workflow + checks, checks + workflow]) {
    const { activities, text } = runLoggedHook(log, { HEAD_SHA: head, GITHUB_REPOSITORY: "promplate/hmr" });
    expect(activities).toHaveLength(2);
    for (const [index, activity] of activities.entries()) {
      expect(activity).toMatchObject({ sender, check_run: { id: jobs[index][0], head_sha: head,
        name: `check (windows, ${jobs[index][1]})`, check_suite: { id: 120432515379 } }, workflow: "CI" });
      expect(activity.check_run.app).toEqual({ name: "GitHub Actions", slug: "github-actions" });
    }
    expect(text.trim().split(/\n+/)).toEqual(jobs.map(([id, version]) => `check_run/completed CI / check (windows, ${version}):success /actions/runs/44491434000/job/${id}`));
    expect(text).not.toContain(sender.login);
  }
});

test("CI labels identify Blacksmith Proof by its app rather than its GitHub Actions sender", () => {
  const sender = { login: "github-actions[bot]", type: "Bot" };
  const { activities, text } = runLoggedHook(frame("check_run", { action: "completed", sender, check_run: check({
    id: 136840164514, name: "Proof", conclusion: "skipped", app: { id: 807020, name: "blacksmith.sh", slug: "blacksmith-sh" },
    details_url: "https://app.blacksmith.sh/promplate/usage",
  }) }));
  expect(activities[0]).toMatchObject({ sender, check_run: { name: "Proof", app: { name: "blacksmith.sh", slug: "blacksmith-sh" } } });
  expect(text.trim()).toBe("check_run/completed blacksmith.sh / Proof:skipped https://app.blacksmith.sh/promplate/usage");
});

test.each(["queued", "in_progress", "completed", "waiting"])("workflow job %s metadata labels only the exact check without delivering another event", action => {
  const sender = { login: "dependabot[bot]", type: "Bot" };
  const metadata = frame("workflow_job", { action, sender, workflow_job: workflowJob({ name: "reusable / tests" }) }, `job-${action}`);
  const payload = { action: "completed", sender, check_run: check({ url: workflowJob().check_run_url, name: "test (windows, 3.12)", check_suite: { id: 500 } }) };
  const completed = frame("check_run", payload, "checked");
  const unrelated = frame("workflow_run", { action: "requested", workflow_run: { id: 91, name: "Other workflow", check_suite_id: 501, head_sha: "head" } });
  for (const log of [metadata + unrelated + completed, completed + unrelated + metadata]) {
    const { activities, text, dir, run } = runLoggedHook(log);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ event: "check_run", sender, check_run: { name: "test (windows, 3.12)", check_suite: { id: 500 } }, workflow: "CI" });
    expect(text.trim()).toBe("check_run/completed CI / test (windows, 3.12):success");
    expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe(activityId("check_run", payload, "checked") + "\n");
    expect(run().stdout.toString()).toBe("");
  }
});

test.each([
  { reason: "another check", job: { check_run_url: "https://api.github.com/repos/owner/repo/check-runs/101" } },
  { reason: "another repository", job: { check_run_url: "https://api.github.com/repos/other/repo/check-runs/100" } },
  { reason: "another head", job: { head_sha: "other" } },
  { reason: "a missing check URL", job: { check_run_url: undefined } },
  { reason: "an empty check URL", job: { check_run_url: "" } },
  { reason: "a missing workflow name", job: { workflow_name: null } },
  { reason: "an empty workflow name", job: { workflow_name: "" } },
  { reason: "an invalid workflow name", job: { workflow_name: 123 } },
  { reason: "an external provider", job: {}, app: { name: "External CI", slug: "external-ci" } },
])("workflow job metadata from $reason cannot change a CI label", ({ job, app = { name: "GitHub Actions", slug: "github-actions" } }) => {
  const log = frame("workflow_job", { action: "completed", workflow_job: workflowJob(job) })
    + frame("check_run", { action: "completed", check_run: check({ url: workflowJob().check_run_url, app, conclusion: "failure" }) });
  const { activities, text } = runLoggedHook(log);
  expect(activities).toHaveLength(1);
  expect(activities[0]).not.toHaveProperty("workflow");
  expect(text.trim()).toBe(`check_run/completed ${app.name} / test:failure`);
});

test.each([undefined, null, ""])("workflow job metadata preserves suite fallback when the check URL is %j", url => {
  const log = frame("workflow_job", { action: "completed", workflow_job: workflowJob({ workflow_name: "Other workflow" }) })
    + frame("workflow_run", { action: "requested", workflow_run: { id: 90, name: "Suite workflow", check_suite_id: 500, head_sha: "head" } })
    + frame("check_run", { action: "completed", check_run: check({ url, check_suite: { id: 500 } }) });
  const { activities, text } = runLoggedHook(log);
  expect(activities).toHaveLength(1);
  expect(activities[0].workflow).toBe("Suite workflow");
  expect(text.trim()).toBe("check_run/completed Suite workflow / test:success");
});

test("later workflow job metadata does not redeliver a completed check", () => {
  const payload = { action: "completed", sender: human, check_run: check({ url: workflowJob().check_run_url }) };
  const completed = frame("check_run", payload, "checked");
  const { dir, run, activities } = runLoggedHook(completed);
  expect(activities[0]).not.toHaveProperty("workflow");
  const injected = readFileSync(join(dir, "injected.log"), "utf8");
  const metadata = ["queued", "in_progress", "completed"].map(action => frame("workflow_job", { action, workflow_job: workflowJob() }, `job-${action}`)).join("");
  writeFileSync(join(dir, "sse.jsonl"), completed + metadata);
  const repeated = run();
  expect(repeated.exitCode).toBe(0);
  expect(repeated.stderr.toString()).toBe("");
  expect(repeated.stdout.toString()).toBe("");
  expect(readFileSync(join(dir, "injected.log"), "utf8")).toBe(injected);
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe(activityId("check_run", payload, "checked") + "\n");
});

test("workflow job metadata does not deliver the review workflow or its checks", () => {
  const log = frame("workflow_job", { action: "completed", workflow_job: workflowJob({ workflow_name: "agent invoke" }) })
    + frame("workflow_run", { action: "requested", workflow_run: { id: 90, name: "agent invoke", path: ".github/workflows/agent.yml", check_suite_id: 500, head_sha: "head" } })
    + frame("check_run", { action: "completed", check_run: check({ url: workflowJob().check_run_url, check_suite: { id: 500 } }) });
  const { output, dir } = runHook(log);
  expect(output).toBe("");
  expect(readFileSync(join(dir, "injected.log"), "utf8")).toBe("");
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8")).toBe("");
});

test.each([
  { reason: "different suite", suite: 501, head: "head", app: { name: "GitHub Actions", slug: "github-actions" } },
  { reason: "different head", suite: 500, head: "other", app: { name: "GitHub Actions", slug: "github-actions" } },
  { reason: "another app", suite: 500, head: "head", app: { name: "External CI", slug: "external-ci" } },
])("CI labels do not borrow a workflow from $reason", ({ suite, head, app }) => {
  const log = frame("workflow_run", { action: "requested", workflow_run: { id: 90, name: "Unrelated workflow", path: ".github/workflows/ci.yml", check_suite_id: suite, head_sha: head } })
    + frame("check_run", { action: "completed", sender: bot, check_run: check({ app, check_suite: { id: 500 }, conclusion: "failure" }) });
  const { activities, text } = runLoggedHook(log);
  expect(activities).toHaveLength(1);
  expect(activities[0]).not.toHaveProperty("workflow");
  expect(text.trim()).toBe(`check_run/completed ${app.name} / test:failure`);
});

test("CI labels preserve events when workflow or app metadata is unavailable", () => {
  for (const [app, prefix] of [[{ name: "GitHub Actions", slug: "github-actions" }, "GitHub Actions / "], [{ slug: "external-ci" }, "external-ci / "], [{ name: "", slug: "github-actions" }, "github-actions / "], [undefined, ""]] as const) {
    const { activities, text } = runLoggedHook(frame("check_run", { action: "completed", sender: bot, check_run: check({ app, conclusion: "failure" }) }));
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ sender: bot, check_run: { name: "test", conclusion: "failure" } });
    expect(activities[0]).not.toHaveProperty("workflow");
    expect(text.trim()).toBe(`check_run/completed ${prefix}test:failure`);
  }
});

test("CI labels omit workflow and status senders while comments still identify their author", () => {
  const log = frame("workflow_run", { action: "completed", sender: bot, workflow_run: { id: 90, head_sha: "head", name: "Build and lint", conclusion: "success" } })
    + frame("status", { sha: "head", state: "error", context: "security/scan", sender: bot })
    + frame("issue_comment", { action: "created", issue: { number: 7 }, comment: { body: "Please check", html_url: "https://github.com/owner/repo/pull/7#issuecomment-1" } });
  const { activities, text } = runLoggedHook(log);
  expect(activities.map(activity => activity.sender.login)).toEqual([bot.login, bot.login, human.login]);
  expect(text.trim().split(/\n+/)).toEqual([
    "workflow_run/completed Build and lint:success",
    "status security/scan:error",
    "issue_comment/created collaborator /pull/7#issuecomment-1",
  ]);
});

test("CI labels escape workflow names and both app labels before writing runner output", () => {
  const crafted = `CI ${"x".repeat(4096)}::error::forged\r\n\u2003:::warning:::payload\n##[error]synthetic`;
  const log = frame("workflow_run", { action: "requested", workflow_run: { id: 90, name: crafted, path: ".github/workflows/ci.yml", check_suite_id: 500, head_sha: "head" } })
    + frame("check_run", { action: "completed", check_run: check({ check_suite: { id: 500 } }) }, "workflow-label")
    + frame("check_run", { action: "completed", check_run: check({ app: { name: crafted, slug: "external-ci" } }) }, "app-name")
    + frame("check_run", { action: "completed", check_run: check({ app: { slug: crafted } }) }, "app-slug")
    + frame("workflow_job", { action: "queued", workflow_job: workflowJob({ workflow_name: crafted }) })
    + frame("check_run", { action: "completed", check_run: check({ url: workflowJob().check_run_url }) }, "job-workflow-label");
  const { activities, text } = runLoggedHook(log);
  expect([activities[0].workflow, activities[1].check_run.app.name, activities[2].check_run.app.slug, activities[3].workflow]).toEqual([crafted, crafted, crafted, crafted]);
  expect(text).not.toContain("::");
  expect(text).not.toContain("##[");
  expect(text).not.toContain("\r");
  expect(text.match(/:\u200b:error:\u200b:forged/g)).toHaveLength(4);
  expect(text.match(/#\u200b#\[error\]synthetic/g)).toHaveLength(4);
});

test("injected command markers stay escaped when concurrent output splits a line", () => {
  // A long record can span stdout writes; the tool logger may insert a newline before an interior marker.
  const { dir } = runHook(frame("check_run", { action: "completed", sender: bot, check_run: check({ name: `${"x".repeat(4096)}::error::forged\n:::error title=forged:::payload` }) }));
  const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/injected-log.jq")], { stdin: Buffer.from(readFileSync(join(dir, "injected.log"))) });
  expect(result.exitCode).toBe(0);
  const payload = result.stdout.toString().replace(/^\n::group::/, "").replace(/\n::endgroup::\n\n$/, "");
  expect(payload).not.toContain("::");
});

test("injected command escaping covers the runner's leading whitespace", () => {
  // ActionCommand.TryParseV2 calls .NET TrimStart(), which also removes tabs and Unicode whitespace.
  for (const indent of ["", " ", "\t", "\v", "\f", "\u0085", "\u00a0", "\u1680", "\u2000", "\u2003", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", " \t "]) {
    const { dir } = runHook(frame("check_run", { action: "completed", sender: bot, check_run: check({ name: `CI\n${indent}::error::forged` }) }));
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/injected-log.jq")], { stdin: Buffer.from(readFileSync(join(dir, "injected.log"))) });
    expect(result.exitCode).toBe(0);
    // Include U+0085 explicitly because JavaScript trimStart does not include it, whereas .NET does.
    const lines = result.stdout.toString().split("\n").map((line) => line.replace(/^[\s\u0085]+/, "")).filter((line) => line.startsWith("::"));
    expect(lines.every((line) => line === "::endgroup::" || line.startsWith("::group::"))).toBe(true);
  }
});

const ghServer = { required: true, startup_timeout_sec: 30, env_vars: ["GH_CONFIG_DIR", "UV_CACHE_DIR", "UV_TOOL_DIR", "UV_PYTHON_INSTALL_DIR"] };

test("codex is configured with the gh MCP server and the token config dir", () => {
  const { dir, env } = fixture();
  for (const tool of ["bash", "cat", "git"]) symlinkSync(Bun.which(tool)!, join(dir, tool));
  symlinkSync(process.execPath, join(dir, "bun"));
  const region = step("Configure codex").run.match(/printf '%s\\n' "\$CODEX_CONFIG"[\s\S]*?\n' "\$CODEX_HOME\/config\.toml"\n/)![0];
  const run = (config: string) => {
    const result = Bun.spawnSync([join(dir, "bash"), "-ec", region], { env: { ...env, PATH: dir, CODEX_CONFIG: config } });
    expect(result.exitCode).toBe(0);
    return Bun.TOML.parse(readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8")) as any;
  };
  expect(run('model = "m"\n').mcp_servers.gh).toEqual({ ...ghServer, command: "uvx", args: ["gh-mcp"] });
  executable(dir, "gh-mcp", "#!/bin/sh\nexit 7\n");
  const direct = { ...ghServer, command: join(dir, "gh-mcp") };
  expect(run('model = "m"\n').mcp_servers.gh).toEqual(direct);
  // A supplied config that already names the server keeps its own definition instead of a duplicate table.
  expect(run('[mcp_servers.gh]\ncommand = "custom"\n').mcp_servers.gh).toEqual({ command: "custom" });
  expect(run('mcp_servers.gh = { command = "custom" }\n').mcp_servers.gh).toEqual({ command: "custom" });
  for (const config of [
    '  [mcp_servers.gh]\ncommand = "custom"\n',
    '[mcp_servers."gh"]\ncommand = "custom"\n',
    '[mcp_servers]\ngh = { command = "custom" }\n',
  ]) expect(run(config).mcp_servers.gh).toEqual({ command: "custom" });
  // An inline mcp_servers value cannot be extended by a table; the supplied config stays exactly as written.
  for (const key of ["mcp_servers", "  mcp_servers", "\tmcp_servers", '"mcp_servers"', "'mcp_servers'", '"mcp_\\u0073ervers"']) {
    expect(run(`${key} = { other = { command = "x" } }\n`).mcp_servers).toEqual({ other: { command: "x" } });
  }
  expect(run('[mcp_servers.other]\ncommand = "x"\n').mcp_servers).toEqual({ other: { command: "x" }, gh: direct });
});

test("the catalog input overrides TOML keys without changing other values", () => {
  const { env } = fixture();
  const region = step("Configure codex").run.match(/printf '%s\\n' "\$CODEX_CONFIG"[\s\S]*?\n' "\$CODEX_HOME\/config\.toml"\n/)![0];
  for (const key of ["model_catalog_json", "  model_catalog_json", "\tmodel_catalog_json", '"model_catalog_json"', "'model_catalog_json'", '"model_catalog_\\u006ason"']) {
    const config = `${key} = "/old/models.json"\ndeveloper_instructions = """\nmodel_catalog_json = an example, not a setting\n"""\n[mcp_servers.other]\ncommand = "custom"\n`;
    const result = Bun.spawnSync(["bash", "-ec", region], { env: { ...env, CODEX_CONFIG: config, MODEL_CATALOG: ".github/models.json", GITHUB_ACTION_PATH: root } });
    expect(result.exitCode).toBe(0);
    const actual = Bun.TOML.parse(readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8")) as any;
    expect(actual.model_catalog_json).toBe(join(env.CODEX_HOME, "models.json"));
    expect(actual.developer_instructions).toBe((Bun.TOML.parse(config) as any).developer_instructions);
    expect(actual.mcp_servers.other).toEqual({ command: "custom" });
    expect(actual.mcp_servers.gh).toMatchObject(ghServer);
    for (const name of ["UserPromptSubmit", "PostToolUse"]) expect(actual.hooks[name][0].hooks[0].additionalContextLimit).toBe(0);
    expect(actual.hooks.Stop[0].hooks[0].command).toBe('bash "$GITHUB_ACTION_PATH/scripts/review-hook.sh"');
  }
});

test("each run reports the tokens every turn spent", () => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "codex.jsonl"), [
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2, reasoning_output_tokens: 1 } },
    { type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  // The line and the totals come out of the same jq pass; the price is optional and absent without the table.
  const commands = step("Run codex review").run.match(/\{ read -r usage[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/)![0];
  const result = Bun.spawnSync(["bash", "-ec", commands], { env: { ...env, MODEL_NAME: "deepseek-flash" } });
  expect(result.exitCode).toBe(0);
  // The model is named because the config decides the provider; cached and reasoning refine the counts they follow.
  expect(result.stdout.toString()).toContain("deepseek-flash usage: 2 turns · 15 input, 53.3% cached · 5 output, 20% reasoning");
  expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("**deepseek-flash usage** — 2 turns · 15 input, 53.3% cached · 5 output, 20% reasoning");
  expect(result.stdout.toString()).not.toContain("::review-usage-v1::");
  expect(result.stdout.toString()).not.toContain(" · $");
});

// Tests stub the price package beside the run's own install; only the calcPrice body varies.
const stubPrices = (dir: string, calcPrice: string) => {
  const pkg = join(dir, "prices/node_modules/@pydantic/genai-prices");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@pydantic/genai-prices", type: "module", main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), calcPrice);
};
// One token_usage_record per model response.
const usageRecord = (response: string, input_tokens: number, cached_input_tokens = 0, output_tokens = 1, reasoning_output_tokens = 0) => JSON.stringify({ type: "token_usage_record",
  payload: { response_id: response, usage: { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens } } }) + "\n";

test("usage prices legacy turns without cached token counts", () => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100000, output_tokens: 20000, reasoning_output_tokens: 0 } }));
  stubPrices(dir, `export function calcPrice(usage) {
    if (usage.cache_read_tokens !== 0) throw new Error("expected zero cache");
    return { total_price: 0.027, model_price: { input_mtok: 0.15, output_mtok: 0.6 } };
  }`);
  const report = step("Run codex review").run.match(/\{ read -r usage[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/)![0];
  const result = Bun.spawnSync(["bash", "-ec", `true & PRICE_PID=$!\n${report}`], {
    env: { ...env, MODEL_NAME: "test-model", REVIEW_HOSTED: "true" },
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString()).toContain(" · $0.027");
  expect(result.stdout.toString()).not.toContain("::warning::");
  expect(result.stdout.toString()).not.toContain("::review-usage-v1::");
  expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain(" · $0.027");
});

test("usage reports model calls, context and compactions from this run's rollout", () => {
  const { dir, env } = fixture();
  const session = join(dir, "sessions/2026/12/05");
  mkdirSync(session, { recursive: true });
  const thread = "11111111-1111-1111-1111-111111111111", other = "22222222-2222-2222-2222-222222222222";
  const rollout = (id: string) => join(session, `rollout-2026-12-05T00-00-00-${id}.jsonl`);
  // A token_count only supplies the window and may carry a zeroed usage.
  const window = (model_context_window: number) => JSON.stringify({ type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: 0 }, model_context_window } } }) + "\n";
  writeFileSync(join(dir, "last-thread-id"), thread);
  writeFileSync(rollout(thread), usageRecord("resp_old", 900));
  const cursor = Bun.spawnSync(["bun", join(scripts, "codex-patches.mjs"), "--baseline", thread], { env });
  expect(cursor.exitCode).toBe(0);
  writeFileSync(rollout(thread), usageRecord("resp_1", 100) + usageRecord("resp_2", 200) + window(1000) + '{"type":"compacted"}\n', { flag: "a" });
  writeFileSync(rollout(other), usageRecord("resp_other", 700));
  utimesSync(rollout(other), new Date(), new Date(Date.now() + 60_000));
  writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }));
  const report = step("Run codex review").run.match(/^thread=\$\(cat "\$CODEX_HOME\/last-thread-id"\)\nrollouts=[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/m)![0];
  const summary = (baseline: string) => {
    writeFileSync(join(dir, "summary.md"), "");
    const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", report], { env: { ...env, baseline, MODEL_NAME: "deepseek-flash" } });
    expect(result.exitCode).toBe(0);
    return readFileSync(join(dir, "summary.md"), "utf8");
  };
  expect(summary(cursor.stdout.toString())).toContain("2 calls · context 100→200 of 1k · 1 compaction");
  // A copied fork writes the parent's records before the child's own settings.
  writeFileSync(rollout(thread), [
    JSON.stringify({ type: "session_meta", payload: { id: thread, forked_from_id: other } }),
    usageRecord("resp_parent", 900).trimEnd(), '{"type":"compacted"}',
    JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_id: thread } }),
    usageRecord("resp_child", 120).trimEnd(),
  ].join("\n") + "\n");
  expect(summary("")).toContain("1 call · context 120→120 · 120 input");
  // Response IDs and per-response usage can exceed Linux's per-argument/environment limit.
  const calls = Array.from({ length: 2400 }, (_, i) => usageRecord(`resp_${String(i).padStart(50, "0")}`, i + 1));
  writeFileSync(rollout(thread), calls.join("") + calls[0]);
  stubPrices(dir, `export function calcPrice(usage) {
    return { total_price: usage.input_tokens / 1000000, model_price: { input_mtok: 1, output_mtok: 1 } };
  }`);
  const longSummary = summary("");
  expect(longSummary).toContain("2400 calls · context 1→2.4k");
  expect(longSummary).toContain(" · $2.88");
  // A repeated response id prices the first occurrence only, so the keyed dedupe has to stay first-wins.
  writeFileSync(rollout(thread), JSON.stringify({ type: "token_usage_record", payload: { response_id: "resp_dup", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } } }) + "\n"
    + JSON.stringify({ type: "token_usage_record", payload: { response_id: "resp_dup", usage: { input_tokens: 990, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } } }) + "\n");
  expect(summary("")).toContain("1 call · context 10→10 · 10 input");
});

test("resumed usage and prices count this run's responses instead of cumulative exec totals", () => {
  const { dir, env } = fixture(), thread = "11111111-1111-1111-1111-111111111111";
  const session = join(dir, "sessions/2026/12/05");
  mkdirSync(session, { recursive: true });
  stubPrices(dir, `export function calcPrice(usage) {
    return { total_price: usage.input_tokens > 250 ? 10 : 1,
      model_price: { input_mtok: { base: 1, tiers: [{ start: 250, price: 10 }] }, output_mtok: 1 } };
  }`);
  const rollout = join(session, `rollout-2026-12-05T00-00-00-${thread}.jsonl`);
  writeFileSync(join(dir, "last-thread-id"), thread);
  writeFileSync(rollout, usageRecord("old", 900, 600, 20, 5));
  const cursor = Bun.spawnSync(["bun", join(scripts, "codex-patches.mjs"), "--baseline", thread], { env });
  expect(cursor.exitCode).toBe(0);
  writeFileSync(rollout, usageRecord("first", 100, 80, 10, 3) + usageRecord("retry", 200, 100, 20, 4) + usageRecord("retry", 200, 100, 20, 4), { flag: "a" });
  writeFileSync(join(dir, "codex.jsonl"), [
    { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 680, output_tokens: 30, reasoning_output_tokens: 8 } },
    { type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 780, output_tokens: 50, reasoning_output_tokens: 12 } },
  ].map(record => JSON.stringify(record)).join("\n"));
  const report = step("Run codex review").run.match(/^thread=\$\(cat "\$CODEX_HOME\/last-thread-id"\)\nrollouts=[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/m)![0];
  const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", `true & PRICE_PID=$!\n${report}`], {
    env: { ...env, baseline: cursor.stdout.toString(), MODEL_NAME: "test-model", REVIEW_HOSTED: "true" },
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString().split("::review-usage-v1::")[1])).toEqual({
    calls: 2, start: 100, end: 200, window: null, compactions: 0, inputTokens: 300, cachedInputTokens: 180, outputTokens: 30, reasoningOutputTokens: 7,
  });
  expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("2 calls · context 100→200 · 300 input, 60% cached · 30 output, 23.3% reasoning · ~$2.00");
});

test("hosted usage omits exact counts for incomplete or unsafe totals", () => {
  const { dir, env } = fixture();
  const complete = { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 };
  const report = step("Run codex review").run.match(/\{ read -r usage[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/m)![0];
  for (const [records, exact] of [
    [[complete], true],
    [[{ input_tokens: 1200, output_tokens: 20 }], false],
    [[complete, { input_tokens: 1200, output_tokens: 20 }], false],
    [[complete, { ...complete, cached_input_tokens: "0" }], false],
    [[{ ...complete, cached_input_tokens: 0.5 }], false],
    [[{ ...complete, input_tokens: Number.MAX_SAFE_INTEGER }, complete], false],
    [[{ ...complete, cached_input_tokens: 1201 }, complete], false],
    [[], false],
  ] as const) {
    writeFileSync(join(dir, "codex.jsonl"), records.map(usage => JSON.stringify({ type: "turn.completed", usage })).join("\n"));
    const result = Bun.spawnSync(["bash", "-ec", report], { env: { ...env, MODEL_NAME: "test-model", REVIEW_HOSTED: "true" } });
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).toContain("test-model usage:");
    expect(output.includes("::review-usage-v1::")).toBe(exact);
    if (exact) expect(JSON.parse(output.split("::review-usage-v1::")[1])).toEqual({
      turns: 1, inputTokens: 1200, cachedInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0,
    });
  }
});

test("usage waits for the price table installed by its own step", () => {
  const { dir, env } = fixture(), run = step("Run codex review").run;
  writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }));
  executable(dir, "bun", `#!/usr/bin/env bash
if [ "$1" = add ]; then
  '${realSleep}' 0.1
  touch "$RUNNER_TEMP/installed"
else
  [ -f "$RUNNER_TEMP/installed" ] || exit 1
  echo '$0.123'
fi
`);
  const install = run.match(/\(mkdir -p[\s\S]*?PRICE_PID=\$!/)?.[0] || "";
  const report = run.match(/\{ read -r usage[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/)![0];
  const result = Bun.spawnSync(["bash", "-ec", `${install}\n${report}`], { env: { ...env, MODEL_NAME: "test-model" } });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString()).toContain(" · $0.123");
  expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain(" · $0.123");
});

test("usage reads the root TOML tier and marks requested-tier prices as estimates", () => {
  const { dir, env } = fixture();
  // Flat rates isolate tier selection from the separate approximation for context-size tiers.
  stubPrices(dir, `export function calcPrice(usage, model, options) {
    const tier = options?.priceContext?.service_tier;
    return { total_price: tier === "flex" ? 0.2 : tier === "priority" ? 0.6 : 0.4, model_price: { input_mtok: 1, output_mtok: 1 } };
  }`);
  writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100000, cached_input_tokens: 0, output_tokens: 10000 } }));
  const report = step("Run codex review").run.match(/\{ read -r usage[\s\S]*?>> "\$GITHUB_STEP_SUMMARY"/)![0];
  for (const config of [
    'service_tier = "flex"\n',
    "service_tier = 'flex'\n",
    '  "service_tier" = "flex" # "requested tier"\n',
    'service_tier = "flex"\n[unrelated]\nservice_tier = "priority"\n',
  ]) {
    writeFileSync(join(dir, "config.toml"), config);
    for (const [input, price] of [["", "~$0.200"], ["default", "~$0.200"], ["priority", "~$0.600"]]) {
      writeFileSync(join(dir, "summary.md"), "");
      const result = Bun.spawnSync(["bash", "-ec", `true & PRICE_PID=$!\n${report}`], { env: { ...env, MODEL_NAME: "test-model", SERVICE_TIER: input } });
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString()).toContain(` · ${price}`);
      expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain(` · ${price}`);
    }
  }
});

function gateStep() {
  return ["Identify and authorize the triggering activity", "Skip activity another review already handled"].map(name => step(name).run.replaceAll("${{ github.repository }}", "owner/repo")).join("\n");
}

function runGate(dir: string, env: Record<string, string>) {
  writeFileSync(join(dir, "github-env"), "");
  const result = Bun.spawnSync(["bash", "-c", gateStep()], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, CODEX_HOME: dir, GITHUB_ACTION_PATH: root, GITHUB_REPOSITORY: "owner/repo", GITHUB_ENV: join(dir, "github-env"), ...env }, timeout: 8000 });
  expect(result.exitCode).toBe(0);
  return readFileSync(join(dir, "github-env"), "utf8");
}

test("the action distinguishes commit statuses on the same SHA", async () => {
  const { dir, env } = fixture(), ids: string[] = [];
  for (const id of [1, 2, 1]) {
    writeFileSync(join(dir, "event.json"), JSON.stringify({ id, sha: "head", state: "success" }));
    const output = runGate(dir, { ...env, GITHUB_EVENT_NAME: "status", GITHUB_EVENT_PATH: join(dir, "event.json") });
    const expected = new Bun.CryptoHasher("sha256").update(`status::${id}:head:`).digest("hex").slice(0, 40);
    expect(output).toContain(`ACTIVITY_ID=${expected}`);
    ids.push(/ACTIVITY_ID=(.*)/.exec(output)![1]);
  }
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids[0]).toBe(ids[2]);
});

test("the action distinguishes workflow attempts on the same SHA", () => {
  const { dir, env } = fixture();
  for (const attempt of [1, 2]) {
    writeFileSync(join(dir, "event.json"), JSON.stringify({ action: "completed", workflow_run: { id: 1, head_sha: "head", run_attempt: attempt } }));
    const output = runGate(dir, { ...env, GITHUB_EVENT_NAME: "workflow_run", GITHUB_EVENT_PATH: join(dir, "event.json") });
    const expected = new Bun.CryptoHasher("sha256").update(`workflow_run:completed:1:head:${attempt > 1 ? attempt : ""}`).digest("hex").slice(0, 40);
    expect(output).toContain(`ACTIVITY_ID=${expected}`);
  }
});

test.each([
  ["pull_request_review_thread", { action: "resolved", thread: { node_id: "thread", comments: [] } }],
  ["pull_request_target", { action: "review_requested", requested_team: { slug: "core" } }],
  ["issues", { action: "labeled", issue: { number: 7, updated_at: "2026-12-10T00:00:00Z" }, label: { name: "triage" } }],
] as const)("a repeated %s transition is not skipped as an older trigger", (event, change) => {
  const { dir, env } = fixture();
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "event.json"), JSON.stringify({ ...change, sender: human, pull_request: event === "issues" ? undefined : { number: 7, updated_at: "2026-12-10T00:00:00Z" } }));
  executable(dir, "gh", "#!/usr/bin/env bash\nprintf 'write\\n'\n");
  const vars = { ...env, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: join(dir, "event.json") };
  const first = /ACTIVITY_ID=(.*)/.exec(runGate(dir, vars))![1];
  writeFileSync(join(dir, "sessions/.github-deliveries.json"), JSON.stringify([first]));
  writeFileSync(join(dir, "sessions/.github-published-head"), "head\n");
  expect(runGate(dir, { ...vars, GITHUB_RUN_ATTEMPT: "2" })).toContain("SKIP=true");
  expect(runGate(dir, { ...vars, GITHUB_RUN_ID: "13" })).not.toContain("SKIP=true");
});

test("only an unambiguous snapshot pairs a workflow with a webhook", () => {
  const pull_request = { number: 7, head: { sha: "head" }, updated_at: "2026-12-10T00:00:01Z" };
  const ready = { action: "ready_for_review", sender: human, pull_request };
  const live = (body: object, id = "webhook:one") => activityId("pull_request", { installation: { id: 1 }, ...body }, id);
  const workflow = activityId("pull_request_target", ready), receipt = live(ready);
  expect(consumed(new Set([receipt]), workflow)).toBe(true);
  expect(consumed(new Set([workflow]), receipt)).toBe(true);
  expect(consumed(new Set(["webhook:one"]), receipt)).toBe(true);
  expect(consumed(new Set([receipt]), live(ready, "webhook:next"))).toBe(false);
  expect(consumed(new Set([receipt, live({ ...ready, action: "converted_to_draft" }, "webhook:two")]), workflow)).toBe(false);
  const unknown = live({ ...ready, action: "converted_to_draft", pull_request: { number: 7 } }, "webhook:missing");
  expect(consumed(new Set([receipt, unknown]), workflow)).toBe(false);
  expect(consumed(new Set([receipt, live(ready, "webhook:two")]), workflow)).toBe(false);
  const legacy = "a".repeat(40), occurrence = (at: number) => activityId("pull_request", ready, legacy, at);
  expect(consumed(new Set([legacy]), occurrence(1))).toBe(false);
  expect(consumed(new Set([occurrence(1)]), occurrence(1))).toBe(true);
  expect(consumed(new Set([occurrence(1)]), occurrence(2))).toBe(false);
  for (const fields of [{ body: "revised" }, { base: { sha: "other" } }, { auto_merge: { merge_method: "squash" } }]) {
    const changed = { ...ready, pull_request: { ...pull_request, ...fields } };
    expect(consumed(new Set([receipt]), activityId("pull_request_target", changed))).toBe(false);
    expect(consumed(new Set([workflow]), live(changed))).toBe(false);
  }
  for (const change of [{ sender: bot }, { action: "closed" }, { pull_request: { ...pull_request, head: { sha: "next" } } }, { pull_request: { number: 7 } }]) {
    expect(consumed(new Set([live({ ...ready, ...change })]), workflow)).toBe(false);
  }
});

test("issue, thread and check receipts include the target and original version", () => {
  const updated_at = "2026-12-10T00:00:01Z";
  const labeled = { action: "labeled", issue: { number: 7, updated_at }, label: { id: 1, name: "bug" } };
  const resolved = { action: "resolved", pull_request: { number: 7, updated_at }, thread: { node_id: "T", comments: [{ body: "first" }] } };
  const closed = { action: "closed", pull_request: { number: 7, updated_at, merged: false } };
  const completed = { action: "completed", check_run: { id: 11, head_sha: "head", completed_at: updated_at, conclusion: "success" } };
  for (const [event, body, other] of [
    ["issues", labeled, { label: { id: 2, name: "docs" } }],
    ["pull_request", closed, { pull_request: { ...closed.pull_request, merged: true } }],
    ["pull_request_review_thread", resolved, { thread: { node_id: "other" } }],
    ["pull_request_review_thread", resolved, { thread: { ...resolved.thread, comments: [{ body: "second" }] } }],
    ["check_run", completed, { check_run: { ...completed.check_run, conclusion: "failure" } }],
    ["check_run", completed, { check_run: { ...completed.check_run, name: "deploy" } }],
  ] as const) {
    const seen = new Set([activityId(event, { sender: human, ...body }, "webhook:one")]);
    const trigger = (change = {}) => activityId(event, { ...body, ...change, sender: human });
    expect(consumed(seen, trigger())).toBe(true);
    expect(consumed(seen, trigger(other))).toBe(false);
  }
  const webhook = activityId("issues", { ...labeled, sender: human }, "webhook:label");
  expect(consumed(new Set([webhook]), activityId("issues", { ...labeled, sender: human, label: { name: "bug", id: 1 } }))).toBe(true);
});

test("hosted reruns of the same comment are distinct, but retries of one rerun are not", () => {
  const payload = { action: "manual_run", comment: { id: 9 }, sender: human };
  const run = (id: string) => activityId("issue_comment", payload, `manual:${id}`);
  const seen = new Set([run("one")]);
  expect(consumed(seen, run("one"))).toBe(true);
  expect(consumed(seen, run("two"))).toBe(false);
});

function legacyEdit(id: string) {
  const fields = id.split(":");
  fields.splice(2, 2, "0", "a".repeat(40));
  return fields.join(":");
}

test("replaying a legacy receipt keeps the order of same-second edits", () => {
  const edit = (from: string, body: string) => ({
    action: "edited", sender: human, changes: { body: { from } },
    pull_request: { number: 7, body, updated_at: "2026-12-10T00:00:01Z" },
  });
  const stop = edit("go", "stop"), go = edit("stop", "go");
  const { dir, run } = runHook("");
  const saved = [stop, go].map((payload, i) => legacyEdit(activityId("pull_request", payload, `webhook:${i}`)));
  writeFileSync(join(dir, "injected-deliveries.log"), saved.join("\n") + "\n");
  writeFileSync(join(dir, "sse.jsonl"), frame("pull_request", stop, "webhook:0") + frame("pull_request", stop, "webhook:2"));
  const result = run();
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("stop");
  expect(readFileSync(join(dir, "injected-deliveries.log"), "utf8").trim().split("\n")).toEqual([...saved, activityId("pull_request", stop, "webhook:2")]);
});

test.each(["pull_request", "issues", "pull_request_review"])("queued %s edits only need a tie-breaker within the same second", event => {
  const edit = (from: string, body: string, second: number) => {
    const item = { number: 7, body, updated_at: `2026-12-10T00:00:0${second}Z` };
    const target = event === "issues" ? { issue: item } : event === "pull_request" ? { pull_request: item }
      : { pull_request: { number: 7, updated_at: item.updated_at }, review: { id: 12, body, submitted_at: "2026-12-09T00:00:00Z" } };
    return { action: "edited", sender: human, changes: { body: { from } }, ...target };
  };
  const edits = [edit("old", "A", 1), edit("A", "B", 2), edit("B", "A", 3)];
  const seen = new Set(edits.map((payload, i) => activityId(event, payload, `webhook:${i}`)));
  for (const payload of edits) expect(consumed(seen, activityId(event, payload), payload)).toBe(true);
  const [first] = seen;
  const restored = new Set([legacyEdit(first)]);
  expect(consumed(restored, activityId(event, edits[0]), edits[0])).toBe(true);
  // Later edits need not carry the same fields. Their timestamps alone cannot acknowledge an unseen edit.
  const unseen = edit("before", "old", 0);
  expect(consumed(seen, activityId(event, unseen), unseen)).toBe(false);
  restored.add(activityId(event, edit("A", "B", 1), "webhook:other"));
  expect(consumed(restored, first)).toBe(true);
  expect(consumed(restored, activityId(event, edits[0]), edits[0])).toBe(false);
});

test("review thread context derives resolution from the webhook action", () => {
  for (const action of ["resolved", "unresolved"]) {
    const { output } = runHook(frame("pull_request_review_thread", { action, pull_request: { number: 7 }, thread: { node_id: "thread", comments: [{ path: "file.ts", html_url: "https://github.com/owner/repo/pull/7#discussion_r1" }] } }, `webhook:${action}`));
    expect(output).toContain(`\\"action\\":\\"${action}\\"`);
    expect(output).toContain("discussion_r1");
  }
});

test("a review comment carries the id its answer replies to", () => {
  const { output } = runHook(frame("pull_request_review_comment", { action: "created", pull_request: { number: 7 }, comment: { id: 4242, body: "how do I fix it", path: "file.ts", line: 8 } }));
  expect(output).toContain('\\"id\\":4242');
  expect(output).toContain("how do I fix it");
});

test("the action and the broker derive one id for a webhook, whatever it contains", () => {
  const { dir } = fixture();
  const payload = { action: "created", sender: human, issue: { number: 7, pull_request: {} }, comment: { id: 5, body: "del u007f: \u007f", updated_at: "2026-11-01T00:00:00Z" } };
  writeFileSync(join(dir, "event.json"), JSON.stringify(payload, null, 2));
  const key = ["pull_request", "created", 5, "", "2026-11-01T00:00:00Z"].join(":");
  type Crypto = { subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
  return (crypto as unknown as Crypto).subtle.digest("SHA-256", new TextEncoder().encode(key)).then((digest) => {
    const brokerId = [...new Uint8Array(digest).slice(0, 20)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(runGate(dir, { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: join(dir, "event.json") })).toContain(`ACTIVITY_ID=${brokerId}`);
  });
});

test("a run skips activity another review consumed, and strangers, but never a new head", () => {
  const setup = fixture();
  mkdirSync(join(setup.dir, "sessions"), { recursive: true });
  writeFileSync(join(setup.dir, "event.json"), JSON.stringify({ action: "created", sender: human, issue: { number: 7, pull_request: {} }, comment: { id: 1 } }));
  const env = { GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: join(setup.dir, "event.json"), PR_NUMBER: "7" };
  executable(setup.dir, "gh", "#!/usr/bin/env bash\nprintf 'write\\n'\n");
  const first = runGate(setup.dir, env);
  expect(first).toContain("ACTIVITY_WRITER=true");
  expect(first).not.toContain("SKIP=true");
  const id = /ACTIVITY_ID=(.*)/.exec(first)![1];
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), JSON.stringify([id]));
  expect(runGate(setup.dir, env)).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  expect(runGate(setup.dir, { ...env, HEAD_SHA: "head" })).toContain("SKIP=true");
  expect(runGate(setup.dir, { ...env, HEAD_SHA: "head", TASK_RUN: "true" })).not.toContain("SKIP=true");
  expect(runGate(setup.dir, { ...env, HEAD_SHA: "new" })).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "[]");
  executable(setup.dir, "gh", "#!/usr/bin/env bash\nprintf 'read\\n'\n");
  expect(runGate(setup.dir, env)).toContain("SKIP=true");
  // A queued run for a new head must review it even if a running review already saw the push.
  writeFileSync(join(setup.dir, "push.json"), JSON.stringify({ ref: "refs/heads/main", after: "new", sender: human, repository: { full_name: "owner/repo" } }));
  const push = runGate(setup.dir, { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: join(setup.dir, "push.json") });
  expect(push).toContain("ACTIVITY_ID=");
  expect(push).not.toContain("SKIP=true");
});

test("a broker skip response skips review work before saving credentials", () => {
  const {dir,env}=fixture(), output=join(dir,"github-output");
  executable(dir,"curl",`#!/bin/sh\ncase "$*" in */oidc*) echo '{"value":"fixture-oidc"}' ;; *) echo '{"skip":true}' ;; esac\n`);
  const steps=Bun.YAML.parse(readFileSync(join(root,"action.yml"),"utf8")).runs.steps;
  const result=Bun.spawnSync(["bash","-eo","pipefail","-c",steps[0].run],{env:{...env,GITHUB_OUTPUT:output,ACTIONS_ID_TOKEN_REQUEST_URL:"https://example.test/oidc?fixture=1",ACTIONS_ID_TOKEN_REQUEST_TOKEN:"fixture",BROKER:"https://example.test"},timeout:3000});
  expect(result.exitCode).toBe(0);
  expect(readFileSync(output,"utf8")).toBe("skip=true\n");
  expect(existsSync(join(dir,"gh/hosts.yml"))).toBe(false);
  for(const step of steps.slice(1)) {
    if(step.name === "Drop the session ref cache") expect(step.if).toBe("always()");
    else expect(step.if).toContain("steps.app-token.outputs.skip != 'true'");
  }
});

test("a custom task ignores a previous review's event stream", () => {
  const hook = runHook(frame("subscription_recovery", { reason: "connection_failed" }), { OVERRIDE_INSTRUCTIONS: "Summarize the release.", PR_NUMBER: "" });
  expect(hook.output).toBe("");
});

test("this repository only skips authorization for the review app's own submitted approvals", () => {
  const { authorize, review } = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/agent.yml"), "utf8")).jobs;
  const runs = new Function("github", "return (" + authorize.if + ")");
  const bot = 349105566;
  const check = (state = "approved", sender = bot, author = bot, action = "submitted", repository = "promplate/code-review") =>
    runs({ repository, event_name: "pull_request_review", event: { action, sender: { id: sender }, review: { state, user: { id: author } } } });
  expect(check()).toBe(false);
  expect(check("approved", 42)).toBe(true);
  expect(check("approved", bot, 42)).toBe(true);
  expect(check("approved", 199175422, 199175422)).toBe(true);
  expect(check("approved", bot, bot, "submitted", "owner/fork")).toBe(true);
  for (const state of ["commented", "changes_requested"]) expect(check(state)).toBe(true);
  for (const action of ["edited", "dismissed"]) expect(check("approved", bot, bot, action)).toBe(true);
  for (const event_name of ["issue_comment", "pull_request_review_comment", "pull_request_target", "push"]) expect(runs({ repository: "promplate/code-review", event_name })).toBe(true);
  expect(review.needs).toBe("authorize");
  expect(review.if).toContain("needs.authorize.outputs.writer == 'true'");
});

test.each(["pull_request", "pull_request_target"])("custom tasks on a fork require a writer for %s", event => {
  const { dir, env } = fixture(), output = join(dir, "github-output");
  const authorize = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/authorize.yml"), "utf8")).jobs.authorize.steps[0].run
    .replaceAll("${{ github.repository }}", "owner/repo");
  executable(dir, "gh", '#!/bin/sh\nprintf "%s\\n" "$TEST_PERMISSION"\n');
  for (const [fork, permission] of [[true, "read"], [true, "write"], [false, "read"]] as const) {
    const allowed = !fork || permission === "write";
    writeFileSync(join(dir, "event.json"), JSON.stringify({
      action: "opened", sender: human, pull_request: { number: 7, head: { repo: { full_name: fork ? "fork/repo" : "owner/repo" } } },
    }));
    writeFileSync(output, "");
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", authorize], {
      env: { ...env, EVENT: event, ACTION: "opened", SENDER: human.login, FORK_PR: String(fork), TEST_PERMISSION: permission, GITHUB_OUTPUT: output },
    });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(`writer=${allowed}\n`);
    expect(runGate(dir, { ...env, GITHUB_EVENT_NAME: event, TASK_RUN: "true", PR_NUMBER: "", TEST_PERMISSION: permission }).includes("SKIP=true")).toBe(!allowed);
  }
});

test("token requests distinguish PR reviews from issue, branch, and task runs", () => {
  const steps=Bun.YAML.parse(readFileSync(join(root,"action.yml"),"utf8")).runs.steps;
  for (const [event,body,pr,target,task = "false"] of [["pull_request",{pull_request:{number:7}},"","pull_request"],["pull_request",{pull_request:{number:7}},"","other","true"],["issue_comment",{issue:{pull_request:{}}},"","pull_request"],["repository_dispatch",{},"7","pull_request"],["issue_comment",{issue:{number:7}},"","other"],["push",{ref:"refs/heads/main"},"","other"],["issues",{issue:{number:7}},"","other"],["workflow_dispatch",{},"","other"],["check_run",{check_run:{pull_requests:[{number:7}]}},"","pull_request"],["workflow_run",{},"","pull_request"],["unknown",{},"","pull_request"]] as const) {
    const {dir,env}=fixture();
    writeFileSync(join(dir,"event.json"),JSON.stringify(body));
    executable(dir,"curl",`#!/bin/sh\nprintf '%s\\n' "$@" >> "$RUNNER_TEMP/curl-args"\ncase "$*" in */oidc*) echo '{"value":"fixture-oidc"}' ;; *) echo '{"skip":true}' ;; esac\n`);
    const result=Bun.spawnSync(["bash","-eo","pipefail","-c",steps[0].run],{env:{...env,GITHUB_EVENT_NAME:event,DISPATCHED_PR:pr,TASK_RUN:task,GITHUB_OUTPUT:join(dir,"github-output"),ACTIONS_ID_TOKEN_REQUEST_URL:"https://example.test/oidc?fixture=1",ACTIONS_ID_TOKEN_REQUEST_TOKEN:"fixture",BROKER:"https://example.test"},timeout:3000});
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(dir,"curl-args"),"utf8")).toContain(`X-Review-Target: ${target}\n`);
  }
});

test("check suite identities retain their suite id and reviewed head", () => {
  const {dir}=fixture(), path=join(dir,"event.json");
  const ids=[];
  for(const [id,head] of [[1,"a"],[2,"a"],[2,"b"]]) {
    writeFileSync(path,JSON.stringify({action:"completed",check_suite:{id,head_sha:head},sender:human}));
    const actual=/ACTIVITY_ID=(.*)/.exec(runGate(dir,{GITHUB_EVENT_NAME:"check_suite",GITHUB_EVENT_PATH:path}))![1];
    expect(actual).toBe(new Bun.CryptoHasher("sha256").update(`check_suite:completed:${id}:${head}:`).digest("hex").slice(0,40));
    ids.push(actual);
  }
  expect(new Set(ids).size).toBe(3);
});

test("injected changes link to the received commit in its PR when available", () => {
  const head = "0123456789abcdef0123456789abcdef01234567";
  const input = [{ event: "push", after: head }, { event: "pull_request", action: "synchronize", pull_request: { head: { sha: head } } }, { event: "push", after: "unknown" }, { event: "push", after: "0".repeat(40) }, { event: "issue_comment", comment: { html_url: "/pull/7#issuecomment-1" } }].map((event) => JSON.stringify(event)).join("\n");
  for (const pr of ["7", ""]) {
    const result = Bun.spawnSync(["jq", "-Rr", "-L", join(root, "scripts"), "-f", join(root, "scripts/injected-log.jq")], { stdin: Buffer.from(input), env: { ...process.env, PR_NUMBER: pr } });
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.toString().split("\n").filter(line => line.startsWith("::group::")).map(line => line.slice("::group::".length));
    const path = pr ? `/pull/${pr}/commits/${head}` : `/commit/${head}`;
    for (const line of lines.slice(0, 2)) expect(line).toEndWith(path);
    for (const line of lines.slice(2, 4)) expect(line).not.toContain("/commit");
    expect(lines[4]).toEndWith("/pull/7#issuecomment-1");
  }
});

test.each([".github/workflows/agent.yml", ".github/workflows/agent.yml@main", ".github/workflows/agent.yml@refs/heads/release@v2"].flatMap(path => ["true", ""].map(REVIEW_HOSTED => ({ path, REVIEW_HOSTED }))))("hosted UUID resolves workflow ID (%j)", ({ path, REVIEW_HOSTED }) => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED, GITHUB_RUN_ID: "review-uuid", GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/agent.yml@refs/heads/release@v2", WAIT_CI_TIMEOUT: "1" },
    [{ pages: [{ workflow_runs: [{ id: 99, workflow_id: 42, path, name: "review", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(dir, "gh-args"), "utf8")).not.toContain("actions/runs/review-uuid");
  expectTailReleased(dir);
});

test.each([".github/workflows/other.yml", ".github/workflows/renamed.yml"])("hosted supplied path never falls back to a shared workflow name (%s)", path => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", GITHUB_WORKFLOW: "review", WAIT_CI_TIMEOUT: "1" },
    [{ pages: [{ workflow_runs: [{ id: 99, path, name: "review", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("No CI checks matching");
  expectTailReleased(dir);
});

test.each(["", "owner/repo/.github/workflows/agent.yml@refs/heads/main"])("hosted retains a failed same-name workflow with ref %s", GITHUB_WORKFLOW_REF => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check(), check({ id: 101, name: "integration", conclusion: "failure", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", GITHUB_WORKFLOW_REF, GITHUB_WORKFLOW: "review", WAIT_CI_TIMEOUT: "1" },
    [{ pages: [{ workflow_runs: [{ id: 99, path: ".github/workflows/integration.yml", name: "review", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("integration: failure");
  expectTailReleased(dir);
});

test("hosted without workflow ref retains queued checks despite a shared name", () => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", GITHUB_WORKFLOW_REF: "", GITHUB_WORKFLOW: "review", WAIT_CI_TIMEOUT: "1" },
    [{ pages: [{ workflow_runs: [{ id: 99, path: ".github/workflows/integration.yml", name: "review", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("No CI checks matching");
  expectTailReleased(dir);
});

test("hosted failed later pagination retains all checks", () => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", WAIT_CI_TIMEOUT: "1" },
    [{ pages: [{ workflow_runs: [{ id: 99, workflow_id: 42, path: ".github/workflows/agent.yml", check_suite_id: 7 }] }], error: "HTTP 502: next page failed" }]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("No CI checks matching");
  expectTailReleased(dir);
});

test.each(["other/repo/.github/workflows/agent.yml@refs/heads/main", "owner/repo/.github/workflows/agent.yml@", "owner/repo/.github/workflows/agent.yml@refs/heads/bad..ref", "invalid-ref"])("hosted invalid nonempty workflow ref keeps checks (%s)", GITHUB_WORKFLOW_REF => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check({ status: "queued", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", GITHUB_WORKFLOW_REF, GITHUB_WORKFLOW: "review", WAIT_CI_TIMEOUT: "1" });
  expect(result.exitCode).toBe(1);
  expect(readFileSync(join(dir, "gh-args"), "utf8")).not.toContain("/actions/runs");
  expectTailReleased(dir);
});

test("hosted numeric attempt ID still selects by workflow path", () => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "12", WAIT_CI_TIMEOUT: "1" },
    [{ pages: [{ workflow_runs: [{ id: 12, workflow_id: 42, path: ".github/workflows/agent.yml", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(dir, "gh-args"), "utf8")).not.toContain("actions/runs/12");
  expectTailReleased(dir);
});

test("hosted recomputes sibling suites when a new queued run appears", () => {
  const { result, calls, dir } = runCI([
    { pages: [{ check_runs: [check({ status: "in_progress" })] }] },
    { pages: [{ check_runs: [check(), check({ id: 101, status: "queued", check_suite: { id: 7 } })] }] },
  ], frame("status", { sha: "head", state: "success" }), [".", "pass"], { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", WAIT_CI_TIMEOUT: "5" }, [
    { pages: [{ workflow_runs: [] }] },
    { pages: [{ workflow_runs: [{ id: 99, workflow_id: 42, path: ".github/workflows/agent.yml", check_suite_id: 7 }] }] },
  ]);
  expect(result.exitCode).toBe(0);
  expect(calls).toBe(2);
  expectTailReleased(dir);
});

test.each([
  { WORKFLOW_LOOKUP_FAIL: "1" },
  { WORKFLOW_LOOKUP_BAD_ID: "1" },
  { WORKFLOW_LOOKUP_PATH: ".github/workflows/renamed.yml" },
])("hosted failed or mismatched workflow lookup retains checks (%j)", lookup => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check({ conclusion: "failure", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid", ...lookup },
    [{ pages: [{ workflow_runs: [{ id: 99, workflow_id: 42, path: ".github/workflows/agent.yml@main", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("test: failure");
  expect(readFileSync(join(dir, "gh-args"), "utf8")).not.toContain("actions/runs");
  expectTailReleased(dir);
});

test("hosted same run path with different workflow ID retains failure", () => {
  const { result, dir } = runCI([{ pages: [{ check_runs: [check({ conclusion: "failure", check_suite: { id: 7 } })] }] }], "", [".", "pass"],
    { REVIEW_HOSTED: "true", GITHUB_RUN_ID: "review-uuid" },
    [{ pages: [{ workflow_runs: [{ id: 99, workflow_id: 43, path: ".github/workflows/agent.yml@main", check_suite_id: 7 }] }] }]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("test: failure");
  expectTailReleased(dir);
});
