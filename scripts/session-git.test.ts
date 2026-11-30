import { afterAll, expect, test } from "bun:test";
import { randomFillSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dir, ".."), script = join(root, "scripts/session-git.sh"), realGit = Bun.which("git")!;
const REF = "refs/heads/agent-sessions", directories: string[] = [];
const baseEnv = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
afterAll(() => directories.forEach(dir => rmSync(dir, { recursive: true, force: true })));
function git(dir: string, args: string[], input?: Uint8Array) {
  const result = Bun.spawnSync([realGit, "--git-dir", dir, ...args], { env: baseEnv, stdin: input || "ignore", stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "review-session-git-")), remote = join(dir, "remote.git");
  directories.push(dir);
  git(remote, ["init", "--bare", remote]);
  for (const [name, value] of Object.entries({ "uploadpack.allowFilter": "true", "uploadpack.allowAnySHA1InWant": "true", "gc.auto": "0", "core.logAllRefUpdates": "false" })) git(remote, ["config", name, value]);
  function client(name: string, session = "pr-7", model = "test-model") {
    const home = join(dir, name), input = join(home, "input.bin"), output = join(home, "snapshot.bin"), state = join(home, "state.json"), result = join(home, "github-output"), bin = join(home, "bin"), cache = join(home, "store.git");
    mkdirSync(bin, { recursive: true });
    const env = {
      ...process.env, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, GITHUB_ACTION_PATH: root, RUNNER_TEMP: home,
      MODEL_NAME: model, SESSION_GIT_REMOTE: pathToFileURL(remote).href, SESSION_GIT_DIR: cache, GH_TOKEN: "", GITHUB_OUTPUT: result,
      SESSION_TEST_GIT: realGit,
    };
    async function run(args: string[], extra: Record<string, string> = {}) {
      writeFileSync(result, "");
      const proc = Bun.spawn(["bash", script, ...args], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
      const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const values = Object.fromEntries(readFileSync(result, "utf8").trim().split("\n").filter(Boolean).map(line => line.split("=")));
      return { status, stdout, stderr, values };
    }
    return { home, input, output, state, cache, run,
      load: (extra: Record<string, string> = {}) => run(["load", session, output, state], extra),
      save: (data?: Uint8Array, extra: Record<string, string> = {}) => { if (data) writeFileSync(input, data); return run(["save", session, input, state], extra); },
      verify: (snapshot: string) => run(["verify", session, snapshot]),
      lease: () => JSON.parse(readFileSync(state, "utf8")),
      wrap(body: string) {
        const path = join(bin, "git");
        writeFileSync(path, `#!/usr/bin/env bash\nset -euo pipefail\noperation=\nfor arg in "$@"; do case "$arg" in push|cat-file|fetch) operation=$arg; break;; esac; done\n${body}\nexec "$SESSION_TEST_GIT" "$@"\n`);
        chmodSync(path, 0o755);
      },
    };
  }
  return { dir, remote, client };
}
function ok(result: { status: number; stderr: string }) { expect(result.stderr === "" || result.status === 0 ? result.status : result.stderr).toBe(0); }
async function until(path: string) {
  for (let count = 0; count < 1000; count++) { if (existsSync(path)) return; await Bun.sleep(10); }
  throw new Error(`Timed out waiting for ${path}`);
}
function replaceTree(remote: string, snapshot: string, key: string) {
  const entries = git(remote, ["ls-tree", REF]).split("\n").map(line => line.endsWith(`\t${key}`) ? `040000 tree ${snapshot}\t${key}` : line);
  const tree = git(remote, ["mktree"], Buffer.from(entries.join("\n") + "\n"));
  const commit = git(remote, ["commit-tree", tree], Buffer.from("Replace test snapshot\n"));
  git(remote, ["update-ref", REF, commit]);
}

test("missing branch creates an explicit lease; binary roundtrips keep every byte and only one reachable commit", async () => {
  const f = fixture(), a = f.client("writer");
  const missing = await a.load(); ok(missing);
  expect(missing.values).toEqual({ found: "false", snapshot: "" });
  expect(a.lease().snapshot).toBeNull();
  const data = Buffer.concat([Buffer.from('{"output":"工具历史\\r\\n"}\r\nnot-json\n'), Buffer.from([0, 255, 0, 128, 13])]);
  const first = await a.save(data); ok(first);
  expect(first.values.snapshot).toMatch(/^[0-9a-f]{40}$/);
  ok(await a.verify(first.values.snapshot));
  const b = f.client("reader"), loaded = await b.load(); ok(loaded);
  expect(loaded.values).toEqual({ found: "true", snapshot: first.values.snapshot });
  expect(readFileSync(b.output).equals(data)).toBe(true);
  const next = await a.save(Buffer.concat([data, Buffer.from("next\n")])); ok(next);
  expect((await a.verify(first.values.snapshot)).status).not.toBe(0);
  ok(await a.verify(next.values.snapshot));
  expect(git(f.remote, ["rev-list", "--count", REF])).toBe("1");
});

test("opaque encrypted archives retain the marker, nonce, authentication tag and plaintext after restore", async () => {
  const f = fixture(), a = f.client("writer"), b = f.client("reader"); ok(await a.load());
  const plain = Buffer.from('{"type":"function_call_output","output":"earlier result"}\r\n'.repeat(500));
  const key = await crypto.subtle.importKey("raw", randomFillSync(Buffer.alloc(32)), "AES-GCM", false, ["encrypt", "decrypt"]);
  const iv = randomFillSync(Buffer.alloc(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  const archive = Buffer.concat([Buffer.from("CRSNP1\n"), iv, sealed]);
  ok(await a.save(archive)); ok(await b.load());
  const restored = readFileSync(b.output);
  expect(restored.equals(archive)).toBe(true);
  expect(Buffer.from(await crypto.subtle.decrypt({ name: "AES-GCM", iv: restored.subarray(7, 19) }, key, restored.subarray(19))).equals(plain)).toBe(true);
});

test("archives beyond the GitHub 100 MiB blob limit use chunks no larger than 32 MiB", async () => {
  const f = fixture(), a = f.client("writer"), b = f.client("reader"); ok(await a.load());
  const archive = Buffer.alloc(100 * 1024 * 1024 + 17, 0x64); archive[32 * 1024 * 1024] = 0xff; archive[archive.length - 1] = 0;
  ok(await a.save(archive));
  const sizes = git(f.remote, ["ls-tree", "-l", a.lease().snapshot]).split("\n").filter(row => !row.endsWith("\tmanifest.json")).map(row => Number(row.trim().split(/\s+/)[3]));
  expect(sizes).toEqual([32 * 1024 * 1024, 32 * 1024 * 1024, 32 * 1024 * 1024, 4 * 1024 * 1024 + 17]);
  ok(await b.load());
  expect(readFileSync(b.output).equals(archive)).toBe(true);
}, 30_000);

test("eight sessions publishing from the same branch head retain every update", async () => {
  const f = fixture(), barrier = join(f.dir, "barrier"); mkdirSync(barrier);
  const clients = Array.from({ length: 8 }, (_, index) => f.client(`writer-${index}`, `pr-${index}`));
  for (const [index, client] of clients.entries()) {
    ok(await client.load());
    client.wrap(`if [ "$operation" = push ]; then\n  touch "$SESSION_TEST_BARRIER/$SESSION_TEST_WRITER"\n  for ((waited=0; waited<1000; waited++)); do\n    [ "$(find "$SESSION_TEST_BARRIER" -type f | wc -l)" -eq 8 ] && break\n    sleep 0.01\n  done\nfi`);
    writeFileSync(client.input, `session ${index}\n`);
  }
  const results = await Promise.all(clients.map((client, index) => client.save(undefined, { SESSION_TEST_BARRIER: barrier, SESSION_TEST_WRITER: String(index) })));
  results.forEach(ok);
  expect(git(f.remote, ["ls-tree", REF]).split("\n")).toHaveLength(9);
  for (const [index] of clients.entries()) {
    const reader = f.client(`reader-${index}`, `pr-${index}`); ok(await reader.load());
    expect(readFileSync(reader.output, "utf8")).toBe(`session ${index}\n`);
  }
}, 30_000);

test.each([false, true])("same-session writers sharing a restore lease cannot overwrite one another (existing=%s)", async existing => {
  const f = fixture(), a = f.client("a"), b = f.client("b"), barrier = join(f.dir, "barrier"); mkdirSync(barrier);
  if (existing) { const seed = f.client("seed"); ok(await seed.load()); ok(await seed.save(Buffer.from("original"))); }
  for (const client of [a, b]) {
    ok(await client.load());
    client.wrap(`if [ "$operation" = push ]; then\n  touch "$SESSION_TEST_BARRIER/$SESSION_TEST_WRITER"\n  for ((waited=0; waited<1000; waited++)); do\n    [ -e "$SESSION_TEST_BARRIER/a" ] && [ -e "$SESSION_TEST_BARRIER/b" ] && break\n    sleep 0.01\n  done\nfi`);
  }
  const results = await Promise.all([a.save(Buffer.from("a"), { SESSION_TEST_BARRIER: barrier, SESSION_TEST_WRITER: "a" }), b.save(Buffer.from("b"), { SESSION_TEST_BARRIER: barrier, SESSION_TEST_WRITER: "b" })]);
  expect(results.filter(result => result.status === 0)).toHaveLength(1);
  expect(results.find(result => result.status !== 0)!.stderr).toContain("refusing to overwrite concurrent progress");
  const reader = f.client("reader"); ok(await reader.load());
  expect(readFileSync(reader.output, "utf8")).toBe(results[0].status === 0 ? "a" : "b");
});

test("a committed push with a lost response reconciles without a second push", async () => {
  const f = fixture(), a = f.client("writer"); ok(await a.load());
  const calls = join(a.home, "pushes");
  a.wrap(`if [ "$operation" = push ]; then\n  printf 'push\\n' >> "$SESSION_TEST_CALLS"\n  "$SESSION_TEST_GIT" "$@"\n  echo 'connection closed after commit' >&2\n  exit 1\nfi`);
  const saved = await a.save(Buffer.from("saved despite the lost response"), { SESSION_TEST_CALLS: calls }); ok(saved);
  expect(readFileSync(calls, "utf8")).toBe("push\n");
  ok(await a.verify(saved.values.snapshot));
  const reader = f.client("reader"); ok(await reader.load());
  expect(readFileSync(reader.output, "utf8")).toBe("saved despite the lost response");
});

test("a rejected push leaves the old snapshot and lease usable", async () => {
  const f = fixture(), a = f.client("writer"); ok(await a.load());
  const old = await a.save(Buffer.from("old")); ok(old);
  const hook = join(f.remote, "hooks/pre-receive"); writeFileSync(hook, "#!/bin/sh\nexit 1\n"); chmodSync(hook, 0o755);
  const failed = await a.save(Buffer.from("new"));
  expect(failed.status).not.toBe(0);
  expect(failed.values.snapshot).toBeUndefined();
  expect(a.lease().snapshot).toBe(old.values.snapshot);
  ok(await a.verify(old.values.snapshot));
  const reader = f.client("reader"); ok(await reader.load());
  expect(readFileSync(reader.output, "utf8")).toBe("old");
});

test("a missing lease, wrong session or wrong model never grants write access to a snapshot", async () => {
  const f = fixture(), a = f.client("writer");
  expect((await a.save(Buffer.from("unrestored"))).status).not.toBe(0);
  ok(await a.load());
  expect((await a.run(["save", "pr-other", a.input, a.state])).stderr).toContain("Invalid session restore lease");
  expect((await a.save(undefined, { MODEL_NAME: "different" })).stderr).toContain("Invalid session restore lease");
  const b = f.client("different-model", "pr-7", "other-model"); ok(await b.load());
  ok(await a.save(Buffer.from("model a"))); ok(await b.save(Buffer.from("model b")));
  expect(git(f.remote, ["ls-tree", REF]).split("\n")).toHaveLength(3);
});

test("unreachable remotes fail instead of reporting an absent branch", async () => {
  const f = fixture(), a = f.client("writer");
  const failed = await a.load({ SESSION_GIT_REMOTE: pathToFileURL(join(f.dir, "missing.git")).href });
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain("Cannot read the session branch");
  expect(failed.values.found).toBeUndefined();
  expect(existsSync(a.state)).toBe(false);
});

test("HTTPS cannot fall back to a stored App login when GH_TOKEN is absent", async () => {
  const f = fixture(), a = f.client("writer");
  const failed = await a.load({ SESSION_GIT_REMOTE: "https://github.com/owner/repo.git", GH_TOKEN: "" });
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain("GH_TOKEN is required");
  expect(existsSync(a.cache)).toBe(false);
});

test("an existing ordinary branch is not overwritten as session storage", async () => {
  const f = fixture(), a = f.client("writer"); ok(await a.load());
  const empty = git(f.remote, ["mktree"], Buffer.from("")), commit = git(f.remote, ["commit-tree", empty], Buffer.from("Ordinary branch\n"));
  git(f.remote, ["update-ref", REF, commit]);
  expect((await a.save(Buffer.from("data"))).stderr).toContain("not a session store");
  expect(git(f.remote, ["rev-parse", REF])).toBe(commit);
});

test("a malformed archive manifest fails without exposing partial bytes or a fresh lease", async () => {
  const f = fixture(), a = f.client("writer"); ok(await a.load()); ok(await a.save(Buffer.from("original bytes")));
  const lease = a.lease(), manifest = JSON.parse(git(f.remote, ["show", `${lease.snapshot}:manifest.json`]));
  manifest.sha256 = "0".repeat(64);
  const bad = git(f.remote, ["hash-object", "-w", "--stdin"], Buffer.from(JSON.stringify(manifest)));
  const rows = git(f.remote, ["ls-tree", lease.snapshot]).split("\n").map(row => row.endsWith("\tmanifest.json") ? `100644 blob ${bad}\tmanifest.json` : row);
  replaceTree(f.remote, git(f.remote, ["mktree"], Buffer.from(rows.join("\n") + "\n")), lease.key);
  const reader = f.client("reader"), failed = await reader.load();
  expect(failed.status).not.toBe(0); expect(failed.stderr).toContain("Session archive checksum failed");
  expect(existsSync(reader.output)).toBe(false); expect(existsSync(reader.state)).toBe(false);
});

test("a cold load and a different-session save do not download another session's blobs", async () => {
  const f = fixture(), large = f.client("large", "ref-large"); ok(await large.load());
  ok(await large.save(randomFillSync(Buffer.alloc(3 * 1024 * 1024))));
  const blob = git(f.remote, ["rev-parse", `${REF}:${large.lease().key}/000000`]);
  const small = f.client("small", "pr-small"); ok(await small.load()); ok(await small.save(Buffer.from("small")));
  const absent = () => Bun.spawnSync([realGit, "--git-dir", small.cache, "cat-file", "-e", blob], { env: { ...baseEnv, GIT_NO_LAZY_FETCH: "1" }, stdout: "ignore", stderr: "pipe" }).exitCode;
  expect(absent()).not.toBe(0);
  ok(await small.load()); expect(readFileSync(small.output, "utf8")).toBe("small"); expect(absent()).not.toBe(0);
});

test("a reader retries at the new snapshot if the old lazy blobs are collected mid-read", async () => {
  const f = fixture(), writer = f.client("writer"); ok(await writer.load()); ok(await writer.save(Buffer.from("old bytes")));
  const reader = f.client("reader"), reached = join(reader.home, "reached"), release = join(reader.home, "release");
  reader.wrap(`if [ "$operation" = cat-file ] && [[ " $* " == *" cat-file blob "* ]] && [ ! -e "$SESSION_TEST_REACHED" ]; then\n  touch "$SESSION_TEST_REACHED"\n  for ((waited=0; waited<1000; waited++)); do [ -e "$SESSION_TEST_RELEASE" ] && break; sleep 0.01; done\nfi`);
  const reading = reader.load({ SESSION_TEST_REACHED: reached, SESSION_TEST_RELEASE: release });
  await until(reached);
  ok(await writer.save(Buffer.from("new bytes after full replacement")));
  git(f.remote, ["reflog", "expire", "--expire=now", "--all"]); git(f.remote, ["gc", "--prune=now"]);
  writeFileSync(release, ""); ok(await reading);
  expect(readFileSync(reader.output, "utf8")).toBe("new bytes after full replacement");
  expect(reader.lease().snapshot).toBe(writer.lease().snapshot);
}, 15_000);

test.each(["fetch", "blob", "key"])("a disappearing %s during a failed read is not reported as an absent session", async mode => {
  const f = fixture(), writer = f.client("writer"); ok(await writer.load()); ok(await writer.save(Buffer.from("old bytes")));
  const reader = f.client("reader"), reached = join(reader.home, "reached"), release = join(reader.home, "release");
  const condition = mode === "fetch" ? '[ "$operation" = fetch ]' : '[ "$operation" = cat-file ] && [[ " $* " == *" cat-file blob "* ]]';
  reader.wrap(`if ${condition} && [ ! -e "$SESSION_TEST_REACHED" ]; then\n  touch "$SESSION_TEST_REACHED"\n  for ((waited=0; waited<1000; waited++)); do [ -e "$SESSION_TEST_RELEASE" ] && break; sleep 0.01; done\nfi`);
  const reading = reader.load({ SESSION_TEST_REACHED: reached, SESSION_TEST_RELEASE: release });
  await until(reached);
  if (mode === "key") {
    const rows = git(f.remote, ["ls-tree", REF]).split("\n").filter(row => !row.endsWith(`\t${writer.lease().key}`));
    const tree = git(f.remote, ["mktree"], Buffer.from(rows.join("\n") + "\n"));
    git(f.remote, ["update-ref", REF, git(f.remote, ["commit-tree", tree], Buffer.from("Remove session\n"))]);
  } else git(f.remote, ["update-ref", "-d", REF]);
  git(f.remote, ["reflog", "expire", "--expire=now", "--all"]); git(f.remote, ["gc", "--prune=now"]);
  writeFileSync(release, "");
  const failed = await reading;
  expect(failed.status).not.toBe(0); expect(failed.stderr).toContain("disappeared while reading");
  expect(failed.values.found).toBeUndefined(); expect(existsSync(reader.state)).toBe(false); expect(existsSync(reader.output)).toBe(false);
}, 15_000);
