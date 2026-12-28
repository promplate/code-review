import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scripts = import.meta.dir, root = resolve(scripts, ".."), dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const cursor = (n: number) => `r1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${n}`;
const frame = (n: number) => `id: ${cursor(n)}\nevent: status\ndata: ${JSON.stringify({ event: "status", delivery: `d${n}`, writer: false, body: JSON.stringify({ sha: "head", state: "success", context: `ci-${n}` }) })}\n\n`;
const ready = (n: number) => `event: replay_ready\ndata: ${cursor(n)}\n\n`;
const handshake = (n: number) => `HTTP/2 200\ncontent-type: text/event-stream\nx-review-replay-cursor: ${cursor(n)}\n\n`;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "review-replay-")); dirs.push(dir);
  // Stop failures must still block publication when the PR head matches.
  writeFileSync(join(dir, "gh"), '#!/bin/sh\necho head\n', { mode: 0o755 });
  return { dir, env: { ...process.env, RUNNER_TEMP: dir, GITHUB_ACTION_PATH: root, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "9", GITHUB_RUN_ATTEMPT: "1", HEAD_SHA: "head", PR_NUMBER: "7", BOT_LOGIN: "reviewer[bot]", PATH: `${dir}:${process.env.PATH}`, EVENTS_URL: "https://example.test/events?test=1" } };
}

test.each([false, true])("a reconnect sends only the last complete cursor (expired: %s)", expired => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "first"), handshake(0) + ready(0) + frame(1) + frame(2).slice(0, -1));
  writeFileSync(join(dir, "second"), expired ? "HTTP/2 410\ncontent-type: text/plain\n\nexpired\n" : handshake(1) + frame(2) + frame(3) + ready(3));
  writeFileSync(join(dir, "curl"), `#!/bin/sh
if [ ! -e "$RUNNER_TEMP/first-read" ]; then
  : > "$RUNNER_TEMP/first-read"
  cat "$RUNNER_TEMP/first"
else
  printf '%s\\n' "$@" > "$RUNNER_TEMP/args"
  cat "$RUNNER_TEMP/second"
fi
`, { mode: 0o755 });
  writeFileSync(join(dir, "sleep"), '#!/bin/sh\n[ ! -e "$RUNNER_TEMP/args" ] || kill -TERM "$PPID"\n', { mode: 0o755 });
  const result = Bun.spawnSync(["bash", join(scripts, "subscribe.sh")], { env, timeout: 5000 });
  expect(result.exitCode, result.stderr.toString()).toBe(expired ? 1 : 143);
  expect(readFileSync(join(dir, "args"), "utf8")).toContain(`Last-Event-ID: ${cursor(1)}\n`);
  const log = readFileSync(join(dir, "sse.jsonl"), "utf8");
  expect(log).not.toContain("subscription_recovery");
  expect(log).not.toContain("replay_ready");
  expect(log.match(/^id: .+$/gm)).toEqual((expired ? [1] : [1, 2, 3]).map(n => `id: ${cursor(n)}`));
  expect(readFileSync(join(dir, "sse-replay.cursor"), "utf8").trim()).toBe(cursor(expired ? 1 : 3));
  expect(existsSync(join(dir, "sse-replay.gap"))).toBe(expired);
});

test.each([handshake(1) + frame(3), handshake(0), "HTTP/2 200\ncontent-type: text/event-stream\n\n"])("an invalid replay response cannot advance the cursor", input => {
  const { dir, env } = fixture(), position = join(dir, "sse-replay.cursor"), gap = join(dir, "sse-replay.gap");
  writeFileSync(position, cursor(1) + "\n");
  const result = Bun.spawnSync(["bash", join(scripts, "sse-frames.sh"), join(dir, "response")], {
    stdin: Buffer.from(input), env: { ...env, SSE_REQUESTED_CURSOR: cursor(1), SSE_REPLAY_CURSOR_FILE: position, SSE_REPLAY_GAP_FILE: gap }, timeout: 3000,
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(readFileSync(position, "utf8")).toBe(cursor(1) + "\n");
  expect(existsSync(gap)).toBe(true);
});

test("a new baseline cannot cover the outage before replay was available", () => {
  const { dir, env } = fixture(), reconnect = join(dir, "reconnect");
  const recovery = 'event: subscription_recovery\ndata: {"event":"subscription_recovery","delivery":"restored","writer":false,"body":"{}"}\n\n';
  writeFileSync(reconnect, recovery);
  const result = Bun.spawnSync(["bash", join(scripts, "sse-frames.sh"), join(dir, "response"), reconnect], {
    stdin: Buffer.from(handshake(7) + ready(7) + frame(8)), env, timeout: 3000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(recovery + frame(8));
});

const stopInput = Buffer.from('{"hook_event_name":"Stop"}');

test("an unavailable or invalid HEAD never reuses a previous run's cursor", () => {
  const { dir, env } = fixture(), initial = join(dir, "sse-replay.initial");
  writeFileSync(join(dir, "curl"), '#!/bin/sh\nprintf "%s" "$RESPONSE"\nexit "$STATUS"\n', { mode: 0o755 });
  const headers = (status: number, value: string) => `HTTP/2 ${status}\r\nX-Review-Replay-Cursor: ${value}\r\n\r\n`;
  for (const [RESPONSE, STATUS] of [
    [headers(200, cursor(0)), "22"], [headers(302, cursor(0)), "0"], [headers(200, ""), "0"],
    [headers(200, `${cursor(0)}\r\n extra`), "0"], [headers(200, "r1:abc:01"), "0"],
    [headers(103, cursor(0)) + "HTTP/2 200\r\n\r\n", "0"],
  ]) {
    writeFileSync(initial, cursor(1));
    const result = Bun.spawnSync(["bash", join(scripts, "subscribe.sh"), "--prepare"], { env: { ...env, RESPONSE, STATUS } });
    expect(result.exitCode).toBe(0);
    expect(existsSync(initial)).toBe(false);
  }
});

test.each([
  ["empty reply", "", true],
  ["truncated headers", `HTTP/1.1 200 OK\r\nX-Review-Replay-Cursor: ${cursor(3)}\r\n`, true],
  ["truncated blank line", `HTTP/1.1 200 OK\r\nX-Review-Replay-Cursor: ${cursor(3)}\r\n\r`, true],
  ["draining", "HTTP/1.1 503 Unavailable\r\nRetry-After: 1\r\n\r\n", true],
  ["zero-padded delay", "HTTP/1.1 429 Limited\r\nRetry-After: 01\r\n\r\n", true],
  ["connection timeout", "HTTP/1.1 522 Connection Timed Out\r\n\r\n", true],
  ["origin timeout", "HTTP/1.1 524 A Timeout Occurred\r\n\r\n", true],
  ["deferred", "HTTP/1.1 429 Limited\r\nRetry-After: 30\r\n\r\n", false],
  ["legacy", "HTTP/1.1 405 Method Not Allowed\r\n\r\n", false],
] as const)("the cursor probe handles %s before the first GET", async (scenario, first, retry) => {
  const { dir, env } = fixture(), initial = join(dir, "sse-replay.initial");
  const requests: string[] = [];
  // A normal HTTP server would finish the headers on our behalf.
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket, bytes) {
    requests.push(bytes.toString().split(" ")[0]);
    socket.end(requests.length === 1 ? first : `HTTP/1.1 200 OK\r\nX-Review-Replay-Cursor: ${cursor(7)}\r\n\r\n`);
  } } });
  try {
    env.EVENTS_URL = `http://127.0.0.1:${server.port}/events/42?sig=fixture`;
    const child = Bun.spawn(["bash", join(scripts, "subscribe.sh"), "--prepare"], { env, stderr: "pipe", timeout: 5000 });
    expect(await child.exited).toBe(0);
    const warnings = await new Response(child.stderr).text();
    if (scenario === "deferred") expect(warnings).toContain("HTTP 429 (Retry-After)");
    else expect(warnings).toBe("");
    expect(requests).toEqual(retry ? ["HEAD", "HEAD"] : ["HEAD"]);
    expect(existsSync(initial) ? readFileSync(initial, "utf8").trim() : "").toBe(retry ? cursor(7) : "");
  } finally {
    server.stop(true);
  }
});

test("a failed cursor probe stops after two attempts and warns without the signed URL", () => {
  const { dir, env } = fixture();
  writeFileSync(join(dir, "curl"), '#!/bin/sh\necho HEAD >> "$RUNNER_TEMP/calls"\nexit 35\n', { mode: 0o755 });
  const result = Bun.spawnSync(["bash", join(scripts, "subscribe.sh"), "--prepare"], { env, timeout: 4000 });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(dir, "calls"), "utf8")).toBe("HEAD\nHEAD\n");
  expect(result.stderr.toString()).toMatch(/^::warning::SSE cursor probe failed \(curl 35\)\.[^\n]+\n$/);
  expect(result.stderr.toString()).not.toContain(env.EVENTS_URL);
  expect(existsSync(join(dir, "sse-replay.initial"))).toBe(false);
});

test("the first failed GET retries from the prepared cursor without prompting the model", async () => {
  const { dir, env } = fixture(), calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    calls.push(`${request.method} ${request.headers.get("last-event-id") ?? "-"}`);
    const headers = { "X-Review-Replay-Cursor": cursor(7) };
    if (request.method === "HEAD") return new Response(null, { headers });
    if (calls.length === 2) return new Response(null, { status: 503 });
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(frame(8) + ready(8))); } });
    return new Response(stream, { headers: { ...headers, "Content-Type": "text/event-stream" } });
  } });
  env.EVENTS_URL = `${server.url}events/42?sig=fixture`;
  const subscribe = (...args: string[]) => Bun.spawn(["bash", join(scripts, "subscribe.sh"), ...args], { env, timeout: 6000 });
  let child: ReturnType<typeof subscribe> | undefined;
  try {
    expect(await subscribe("--prepare").exited).toBe(0);
    child = subscribe();
    const caughtUp = join(dir, "sse-replay.ready");
    for (const end = Date.now() + 4000; (!existsSync(caughtUp) || !readFileSync(caughtUp, "utf8").trim()) && Date.now() < end;) await Bun.sleep(10);
    expect(calls).toEqual(["HEAD -", `GET ${cursor(7)}`, `GET ${cursor(7)}`]);
    expect(readFileSync(caughtUp, "utf8").trim()).toBe(`${cursor(8)} 2`);
    expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).not.toContain("subscription_recovery");
    const stop = () => Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { stdin: stopInput, env, timeout: 3000 }).stdout.toString();
    expect(JSON.parse(stop()).reason).toContain("ci-8");
    expect(stop()).toBe("");
    expect(Bun.spawnSync(["bash", join(scripts, "replay-guard.sh")], { env }).exitCode).toBe(0);
  } finally {
    child?.kill();
    await child?.exited;
    server.stop(true);
  }
}, 10000);

test("Stop refuses a verdict when a replay changes connections during its scan", () => {
  const { dir, env } = fixture();
  const realJq = Bun.which("jq")!;
  writeFileSync(join(dir, "sse-replay.cursor"), cursor(1));
  writeFileSync(join(dir, "sse-replay.ready"), `${cursor(1)} 1\n`);
  writeFileSync(join(dir, "sse.jsonl"), "");
  writeFileSync(join(dir, "backlog"), frame(2));
  // Finish jq's read against the old stream, then simulate reconnect and catch-up before Stop returns.
  writeFileSync(join(dir, "jq"), `#!/bin/sh
case "$*" in
  *review-hook.jq*)
    ${JSON.stringify(realJq)} "$@" || exit
    cat "$RUNNER_TEMP/backlog" >> "$RUNNER_TEMP/sse.jsonl"
    printf '%s\\n' '${cursor(2)} 2' > "$RUNNER_TEMP/sse-replay.ready" ;;
  *) exec ${JSON.stringify(realJq)} "$@" ;;
esac
`, { mode: 0o755 });
  const stop = Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { stdin: stopInput, env, timeout: 4000 });
  expect(stop.exitCode).toBe(0);
  expect(stop.stdout.toString()).toBe("");
  expect(readFileSync(join(dir, "sse.jsonl"), "utf8")).toContain("ci-2");
  expect(existsSync(join(dir, "sse-replay.scanned"))).toBe(false);
  const finalize = Bun.spawnSync(["bash", join(scripts, "replay-guard.sh")], { env });
  expect(finalize.exitCode).toBe(1);
  expect(finalize.stdout.toString()).toContain("changed during the final event scan");
});

test("only a quiet Stop on the current connection permits publication", () => {
  const { dir, env } = fixture(), caughtUp = join(dir, "sse-replay.ready");
  writeFileSync(join(dir, "sse-replay.cursor"), cursor(1));
  writeFileSync(join(dir, "sse.jsonl"), frame(1));
  writeFileSync(caughtUp, `${cursor(1)} 1\n`);
  const guard = () => Bun.spawnSync(["bash", join(scripts, "replay-guard.sh")], { env });
  const stop = () => Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { stdin: stopInput, env, timeout: 4000 });
  expect(guard().exitCode).toBe(1);
  expect(JSON.parse(stop().stdout.toString()).reason).toContain("ci-1");
  expect(guard().exitCode).toBe(1);
  expect(stop().stdout.toString()).toBe("");
  expect(guard().exitCode).toBe(0);
  writeFileSync(caughtUp, `${cursor(1)} 2\n`);
  expect(guard().exitCode).toBe(1);
});

test.each([false, true])("Stop injects recovered webhooks but never a replay timeout message (rewriting cursor: %j)", rewriting => {
  const { dir, env } = fixture();
  const position = join(dir, "sse-replay.cursor"), caughtUp = join(dir, "sse-replay.ready");
  writeFileSync(position, cursor(1) + "\n");
  writeFileSync(join(dir, "sse.jsonl"), frame(1));
  const hook = () => Bun.spawnSync(["bash", join(scripts, "review-hook.sh")], { stdin: Buffer.from('{"hook_event_name":"Stop"}'), env: { ...env, REVIEW_REPLAY_STOP_TIMEOUT: "0" }, timeout: 4000 });
  writeFileSync(caughtUp, cursor(1) + "\n");
  expect(JSON.parse(hook().stdout.toString()).reason).toContain("ci-1");
  rmSync(caughtUp);
  if (rewriting) writeFileSync(position, "");
  const incomplete = hook();
  expect(incomplete.exitCode).toBe(0);
  expect(incomplete.stdout.toString()).toBe("");
  writeFileSync(position, cursor(2) + "\n");
  writeFileSync(caughtUp, cursor(2) + "\n");
  const finalize = Bun.spawnSync(["bash", join(scripts, "replay-guard.sh")], { env });
  expect(finalize.exitCode).toBe(1);
  expect(finalize.stdout.toString()).toContain("final event scan");
});

test.each([
  { name: "publishes when the PR head is unchanged", gh: "head", pr: "7", want: 0 },
  { name: "refuses when the head moved inside the gap", gh: "moved", pr: "7", want: 1 },
  { name: "refuses an empty head", gh: "", pr: "7", want: 1 },
  { name: "refuses output from a failed lookup", gh: "head", status: 1, pr: "7", want: 1 },
  { name: "refuses a review with no PR head to compare", gh: "head", pr: "", want: 1 },
  { name: "refuses a rejected cursor", gh: "head", http: 409, pr: "7", want: 1 },
  { name: "preserves a Stop timeout before a 410", gh: "head", timeout: true, pr: "7", want: 1 },
])("a replay gap reconciles against the PR head: $name", ({ gh, status = 0, http = 410, timeout, pr, want }) => {
  const { dir, env } = fixture();
  env.PR_NUMBER = pr;
  writeFileSync(join(dir, "sse-replay.initial"), cursor(1) + "\n");
  writeFileSync(join(dir, "curl"), `#!/bin/sh
${timeout ? 'REVIEW_REPLAY_STOP_TIMEOUT=0 bash "$GITHUB_ACTION_PATH/scripts/replay-guard.sh" --stop >&2' : ""}
printf 'HTTP/2 ${http}\\ncontent-type: text/plain\\n\\n'
`, { mode: 0o755 });
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' '${gh}'\nexit ${status}\n`);
  const subscriber = Bun.spawnSync(["bash", join(scripts, "subscribe.sh")], { env, timeout: 3000 });
  expect(subscriber.exitCode, subscriber.stderr.toString()).toBe(1);
  const result = Bun.spawnSync(["bash", join(scripts, "replay-guard.sh")], { env });
  expect(result.exitCode, result.stdout.toString()).toBe(want);
  expect(result.stdout.toString().includes("publishing anyway")).toBe(want === 0);
});
