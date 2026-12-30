import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { decodeFrame, maxChunk, MiB } from "./session-ref-format";
import { openSnapshotBytes } from "./snapshot-crypto";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const script = join(import.meta.dir, "session-ref.sh");
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || name.startsWith("GIT_CONFIG_")));
const git = (args: string[], cwd?: string) => spawnSync("git", args, { cwd, env: fixtureEnv, encoding: "utf8" });
const key = (model: string, session: string) => createHash("sha256").update(`${model}\0${session}`).digest("hex");
const run = (args: string[], env: Record<string, string>) => spawnSync("bash", [script, ...args], { env: { ...fixtureEnv, ...env }, encoding: "utf8" });
async function runAsync(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn(["bash", script, ...args], { env: { ...fixtureEnv, ...env }, stdout: "pipe", stderr: "pipe" });
  const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { status, stdout, stderr };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "session-ref-")); directories.push(root);
  const remote = join(root, "remote.git");
  expect(git(["init", "--bare", "-q", remote]).status).toBe(0);
  const home = join(root, "home"), sessions = join(home, "sessions/2026/11/30");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(home, "last-thread-id"), "thread-1\n");
  writeFileSync(join(home, "check-runs.jsonl"), '{"sha":"head"}\n');
  const rollout = join(sessions, "rollout-2026-11-30T00-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl");
  writeFileSync(rollout, "line one\nline two with tool output\n");
  writeFileSync(join(sessions, "empty.jsonl"), "");
  const env = {
    SESSION_REF_PREFIX: "agent-sessions", MODEL_NAME: "test-model", SESSION_REF_REMOTE: remote,
    CODEX_HOME: home, GITHUB_REPOSITORY: "", GITHUB_OUTPUT: join(root, "out"),
  };
  return { root, remote, home, rollout, env, ref: `refs/agent-sessions/${key("test-model", "session-1")}` };
}

function restoreTo(f: ReturnType<typeof fixture>, name: string) {
  const destination = join(f.root, name);
  mkdirSync(destination, { recursive: true });
  const result = run(["restore", "session-1", destination], f.env);
  expect(result.status).toBe(0);
  return destination;
}

test("appends a complete snapshot and restores its exact bytes", () => {
  const f = fixture();
  const callerIndex = join(f.root, "caller-index");
  const save = run(["save", "session-1"], { ...f.env, CODEX_HOME: relative(process.cwd(), f.home), GIT_INDEX_FILE: callerIndex });
  expect(save.status).toBe(0);
  expect(existsSync(callerIndex)).toBe(false);
  expect(readFileSync(join(f.root, "out"), "utf8")).toContain("saved=true");

  const find = run(["find", "session-1"], { ...f.env, GITHUB_OUTPUT: join(f.root, "find") });
  expect(find.status).toBe(0);
  expect(readFileSync(join(f.root, "find"), "utf8")).toContain(`ref=${f.ref}`);

  const restored = restoreTo(f, "restore");
  for (const path of ["last-thread-id", "check-runs.jsonl", "sessions/2026/11/30/rollout-2026-11-30T00-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl", "sessions/2026/11/30/empty.jsonl"]) {
    expect(readFileSync(join(restored, path))).toEqual(readFileSync(join(f.home, path)));
  }
  expect(statSync(join(restored, "sessions/2026/11/30/empty.jsonl")).size).toBe(0);
});

test("staging falls back after a partial hard link and preserves a populated restore home", () => {
  const f = fixture(), dest = join(f.root, "dest");
  writeFileSync(join(f.root, "cp"), `#!/bin/sh
if [ "$1" = -Rl ]; then
  ln "$2/manifest.json" "$3/manifest.json" && touch "$LINKED"
  exit 1
fi
exec "$REAL_CP" "$@"
`, { mode: 0o700 });
  const env = { ...f.env, PATH: `${f.root}:${process.env.PATH}`, LINKED: join(f.root, "linked"), REAL_CP: Bun.which("cp")! };
  expect(run(["save", "session-1"], env).status).toBe(0);
  expect(existsSync(env.LINKED)).toBe(true);
  mkdirSync(dest);
  writeFileSync(join(dest, "config.toml"), "keep");
  expect(run(["restore", "session-1", dest], env).status).toBe(0);
  expect(readFileSync(join(dest, "config.toml"), "utf8")).toBe("keep");
  expect(readFileSync(join(dest, relative(f.home, f.rollout)))).toEqual(readFileSync(f.rollout));
});

test("a home containing a symlink followed by .. saves the files the shell listed", () => {
  const f = fixture(), other = join(f.root, "other"), link = join(other, "link");
  cpSync(f.home, other, { recursive: true });
  symlinkSync(join(f.home, "sessions"), link);
  writeFileSync(join(other, "last-thread-id"), "unrelated thread\n");
  expect(run(["save", "session-1"], { ...f.env, CODEX_HOME: `${link}/..` }).status).toBe(0);
  expect(readFileSync(join(restoreTo(f, "restore"), "last-thread-id"), "utf8")).toBe("thread-1\n");
});

const commitIn = (f: ReturnType<typeof fixture>, name = "out") => readFileSync(join(f.root, name), "utf8").match(/commit=([0-9a-f]+)/)![1];
const chunkObjects = (f: ReturnType<typeof fixture>, commit: string) =>
  new Set(git(["--git-dir", f.remote, "ls-tree", "-r", "--name-only", commit, "chunks"]).stdout.trim().split("\n"));
const expectSealedEnvelope = (f: ReturnType<typeof fixture>, commit: string, context: string) =>
  expect(JSON.parse(git(["--git-dir", f.remote, "show", `${commit}:manifest.json`]).stdout)).toEqual({ version: 3, context, bind: expect.any(String) });

function chunksFor(f: ReturnType<typeof fixture>, commit: string) {
  const dir = "chunks/" + createHash("sha256").update(relative(f.home, f.rollout)).digest("hex");
  const result = git(["--git-dir", f.remote, "ls-tree", "-rl", commit, "--", dir]);
  expect(result.status).toBe(0);
  return result.stdout.trim().split("\n").map(line => {
    const [, , id, size] = line.split(/\s+/);
    return { id, size: Number(size) };
  });
}

test("each append groups new rows and keeps previous snapshot blobs", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  let tip = commitIn(f), before = chunksFor(f, tip);
  expect(before.map(chunk => chunk.size)).toEqual([statSync(f.rollout).size]);
  for (const [i, rows] of ["line three\nline four\n", "尾行\r\n"].entries()) {
    appendFileSync(f.rollout, rows);
    expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: tip, GITHUB_OUTPUT: join(f.root, `out-${i}`) }).status).toBe(0);
    tip = commitIn(f, `out-${i}`);
    const after = chunksFor(f, tip);
    expect(after).toEqual([...before, { id: expect.any(String), size: Buffer.byteLength(rows) }]);
    before = after;
  }
  expect(git(["--git-dir", f.remote, "rev-list", "--count", f.ref]).stdout.trim()).toBe("3");
  expect(readFileSync(join(restoreTo(f, "restore"), relative(f.home, f.rollout)))).toEqual(readFileSync(f.rollout));
}, 15_000);

test("new cuts keep parallel calls with their outputs while saved cuts stay put", () => {
  const f = fixture(), target = 4 * 1024 * 1024;
  const event = (type: string, call_id: string) => JSON.stringify({ type: "response_item", payload: { type, call_id } }) + "\n";
  const group = event("function_call", "a") + event("custom_tool_call", "b") + event("function_call_output", "a");
  const lead = "x".repeat(target - group.length - 1) + "\n", answer = event("custom_tool_call_output", "b");
  // Fill the rest of the read buffer so the initial read ends one byte into the output.
  const full = "x".repeat(target - 1) + "\n";
  writeFileSync(f.rollout, full.repeat(3) + lead + group + answer);
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const before = chunksFor(f, f.ref);
  expect(before.map(chunk => chunk.size)).toEqual([target, target, target, lead.length, group.length + answer.length]);
  const receipt = { ...f, rollout: join(f.home, "check-runs.jsonl") };
  const saved = chunksFor(receipt, f.ref), next = '{"sha":"next"}\n', more = "more\n";
  appendFileSync(f.rollout, more);
  appendFileSync(receipt.rollout, next);
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: commitIn(f) }).status).toBe(0);
  expect(chunksFor(f, f.ref)).toEqual([...before, { id: expect.any(String), size: more.length }]);
  expect(chunksFor(receipt, f.ref)).toEqual([...saved, { id: expect.any(String), size: next.length }]);
}, 15_000);

test("chunks at LF near 4 MiB and only splits a record above 16 MiB", () => {
  const f = fixture(), target = 4 * 1024 * 1024, limit = 16 * 1024 * 1024;
  const row = (length: number) => Buffer.alloc(length, 97).fill(10, length - 1);
  const bytes = Buffer.concat([row(target - 3), Buffer.from("é\n"), row(7), row(target + 1), row(limit + 13), row(2), row(3)]);
  writeFileSync(f.rollout, bytes);
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const before = chunksFor(f, f.ref);
  expect(before.map(chunk => chunk.size)).toEqual([target, 7, target + 1, limit, 13, 5]);
  expect(readFileSync(join(restoreTo(f, "restore"), relative(f.home, f.rollout))).equals(bytes)).toBe(true);
  appendFileSync(f.rollout, "next\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: commitIn(f) }).status).toBe(0);
  expect(chunksFor(f, f.ref)).toEqual([...before, { id: expect.any(String), size: 5 }]);
}, 15_000);

test("at 128 MiB only session JSONL switches to zstd and new cuts target 8 MiB", () => {
  const f = fixture(), path = relative(f.home, f.rollout), prefix = "chunks/" + createHash("sha256").update(path).digest("hex");
  const manifest = () => JSON.parse(git(["--git-dir", f.remote, "show", f.ref + ":manifest.json"]).stdout);
  const original = statSync(f.rollout).size;
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  expect(manifest().version).toBe(2);
  const row = Buffer.alloc(4 * MiB, 97).fill(10, 4 * MiB - 1);
  appendFileSync(f.rollout, Buffer.concat([row, row, Buffer.from("end\n")]));
  const filler = join(f.rollout, "..", "empty.jsonl");
  // A sparse, unterminated row exercises hard splits without allocating a 128 MiB fixture in memory.
  truncateSync(filler, 128 * MiB - statSync(f.rollout).size - statSync(join(f.home, "last-thread-id")).size - statSync(join(f.home, "check-runs.jsonl")).size);
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: commitIn(f), GITHUB_OUTPUT: join(f.root, "large") }).status).toBe(0);
  expect(manifest().version).toBe(4);
  const before = chunksFor(f, f.ref), names = chunkObjects(f, f.ref);
  expect(names.has(prefix + "/00000000." + original + ".zst")).toBe(true);
  expect(names.has(prefix + "/00000001." + 8 * MiB + ".zst")).toBe(true);
  expect(before).toHaveLength(3);
  expect([...names].filter(name => !name.endsWith(".zst"))).toHaveLength(2);
  appendFileSync(f.rollout, "new\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: commitIn(f, "large") }).status).toBe(0);
  expect(chunksFor(f, f.ref)).toEqual([...before, { id: expect.any(String), size: expect.any(Number) }]);
  const dest = restoreTo(f, "restored");
  for (const name of [path, "check-runs.jsonl", "last-thread-id"]) expect(readFileSync(join(dest, name)).equals(readFileSync(join(f.home, name)))).toBe(true);
  expect(statSync(join(dest, relative(f.home, filler))).size).toBe(statSync(filler).size);
}, 30_000);

test("a verified v4 restore can reuse old blobs while saving edits and completing partial lines", () => {
  const f = fixture(), env = { ...f.env, SESSION_REF_CACHE: join(f.root, "cache") }, dest = join(f.root, "restored"), log = join(f.root, "reused");
  const path = relative(f.home, f.rollout), filler = join(f.rollout, "..", "empty.jsonl");
  writeFileSync(f.rollout, "one\n");
  truncateSync(filler, 128 * MiB);
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const base = commitIn(f), first = chunksFor(f, base)[0].id;
  expect(run(["restore", "session-1", dest, base], { ...env, GITHUB_OUTPUT: join(f.root, "read") }).status).toBe(0);
  const prefixes = readFileSync(join(f.root, "read"), "utf8").match(/^prefixes=(.+)$/m)![1];
  expect(prefixes).toStartWith(base + "-");
  const wrapped = instrumentGit(f, `case " $* " in *" update-index --index-info "*)
    tee "$INDEX_LOG" | "$FIXTURE_GIT" "$@"; exit $? ;;
esac`);
  const save = { ...env, ...wrapped, CODEX_HOME: dest, SESSION_REF_BASE: base, SESSION_REF_PREFIXES: prefixes, INDEX_LOG: log, GITHUB_OUTPUT: join(f.root, "saved") };
  // A changed or stale cache must not authorize an index entry, even for a no-op save.
  const cache = join(env.SESSION_REF_CACHE, readdirSync(env.SESSION_REF_CACHE)[0], "prefixes-" + prefixes.split("-")[1]), saved = readFileSync(cache);
  appendFileSync(cache, " ");
  expect(run(["save", "session-1"], save).status).toBe(0);
  expect(commitIn(f, "saved")).toBe(base);
  expect(existsSync(log)).toBe(false);
  writeFileSync(cache, saved);
  appendFileSync(join(dest, path), "two\n");
  appendFileSync(join(dest, relative(f.home, filler)), "end\n");
  expect(run(["save", "session-1"], save).status).toBe(0);
  expect(readFileSync(log, "utf8")).toContain(first);
  expect(readFileSync(log, "utf8")).toContain("00000000-00000000.");
  const next = join(f.root, "next"), out = join(f.root, "next-read");
  expect(run(["restore", "session-1", next], { ...env, GITHUB_OUTPUT: out }).status).toBe(0);
  expect(readFileSync(join(next, path), "utf8")).toBe("one\ntwo\n");
  writeFileSync(join(next, path), "ONE\ntwo\n");
  expect(run(["save", "session-1"], { ...save, CODEX_HOME: next, SESSION_REF_BASE: commitIn(f, "next-read"), SESSION_REF_PREFIXES: readFileSync(out, "utf8").match(/^prefixes=(.+)$/m)![1] }).status).toBe(0);
  expect(readFileSync(log, "utf8")).not.toContain(first);
  expect(readFileSync(join(restoreTo(f, "last"), path), "utf8")).toBe("ONE\ntwo\n");
}, 30_000);

test("zstd blocks must decode to exactly their bounded length and consume the whole blob", () => {
  const frame = Buffer.from(Bun.zstdCompressSync(Buffer.alloc(8192)));
  for (const size of [0, 8191, 8193, maxChunk + 1]) expect(() => decodeFrame(frame, size)).toThrow();
  expect(() => decodeFrame(frame.subarray(0, -1), 8192)).toThrow();
  expect(() => decodeFrame(Buffer.concat([frame, Buffer.from("extra")]), 8192)).toThrow();
});

test("completing a partial row, editing and truncating cannot splice stale bytes into a new snapshot", () => {
  const f = fixture();
  let tip = "";
  for (const [i, text] of ["one\npart", "one\npartial\n", "a longer first line\nnew\n", "x"].entries()) {
    writeFileSync(f.rollout, text);
    expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: tip, GITHUB_OUTPUT: join(f.root, `out-${i}`) }).status).toBe(0);
    tip = commitIn(f, `out-${i}`);
    expect(chunksFor(f, tip).map(chunk => chunk.size)).toEqual([text.length]);
    expect(readFileSync(join(restoreTo(f, `restore-${i}`), relative(f.home, f.rollout)), "utf8")).toBe(text);
  }
}, 20_000);

test("a fork's first snapshot continues the snapshot it forked from", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const parent = commitIn(f);
  const child = join(f.root, "child"), sessions = join(child, "sessions/2026/11/30");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(child, "last-thread-id"), "thread-2\n");
  writeFileSync(join(sessions, "rollout-2026-11-30T00-00-00-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl"), "forked line\n");
  const out = join(f.root, "fork-out");
  expect(run(["save", "session-2"], { ...f.env, CODEX_HOME: child, FORK_KEY: "session-1", GITHUB_OUTPUT: out }).status).toBe(0);
  const tip = commitIn(f, "fork-out"), ref = `refs/agent-sessions/${key("test-model", "session-2")}`;
  expect(git(["--git-dir", f.remote, "rev-parse", `${tip}^`]).stdout.trim()).toBe(parent);
  expect(git(["--git-dir", f.remote, "rev-list", "--count", ref]).stdout.trim()).toBe("2");
});

test("a fork whose source has no snapshot saves a root snapshot", () => {
  const f = fixture();
  const out = join(f.root, "fork-out");
  expect(run(["save", "session-2"], { ...f.env, FORK_KEY: "missing", GITHUB_OUTPUT: out }).status).toBe(0);
  expect(readFileSync(out, "utf8")).toContain("saved=true");
  const ref = `refs/agent-sessions/${key("test-model", "session-2")}`;
  expect(git(["--git-dir", f.remote, "rev-list", "--count", ref]).stdout.trim()).toBe("1");
});

test("a fork seeds from the commit it restored when the source advanced meanwhile", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const restored = commitIn(f);
  appendFileSync(f.rollout, "line three\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: restored, GITHUB_OUTPUT: join(f.root, "advanced") }).status).toBe(0);
  const child = join(f.root, "child"), sessions = join(child, "sessions/2026/11/30");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "rollout-2026-11-30T00-00-00-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl"), "forked line\n");
  const out = join(f.root, "fork-out");
  expect(run(["save", "session-2"], { ...f.env, CODEX_HOME: child, FORK_KEY: "session-1", FORK_COMMIT: restored, GITHUB_OUTPUT: out }).status).toBe(0);
  expect(git(["--git-dir", f.remote, "rev-parse", `${commitIn(f, "fork-out")}^`]).stdout.trim()).toBe(restored);
});

test("a fork matching its source snapshot still creates its own ref", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  appendFileSync(f.rollout, "appended line\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: commitIn(f), GITHUB_OUTPUT: join(f.root, "parent") }).status).toBe(0);
  const source = commitIn(f, "parent");
  const out = join(f.root, "fork-out");
  expect(run(["save", "session-2"], { ...f.env, FORK_KEY: "session-1", GITHUB_OUTPUT: out }).status).toBe(0);
  const ref = `refs/agent-sessions/${key("test-model", "session-2")}`;
  expect(readFileSync(out, "utf8")).toContain("saved=true");
  expect(git(["--git-dir", f.remote, "rev-parse", ref]).stdout.trim()).toBe(source);
  expect(git(["--git-dir", f.remote, "rev-list", "--count", ref]).stdout.trim()).toBe("2");
});

test("does not append a commit when the snapshot is unchanged", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f);
  chmodSync(join(f.home, "last-thread-id"), 0o755);
  const temp = join(f.root, "temp\nroot");
  mkdirSync(temp);
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: first, TMPDIR: temp }).status).toBe(0);
  const count = git(["--git-dir", f.remote, "rev-list", "--count", f.ref]);
  expect(count.stdout.trim()).toBe("1");
});

test("reports a missing ref without failing", () => {
  const f = fixture();
  const find = run(["find", "missing"], { ...f.env, GITHUB_OUTPUT: join(f.root, "missing") });
  expect(find.status).toBe(0);
  expect(() => readFileSync(join(f.root, "missing"))).toThrow();
});

test("a missing session needs only the prefetch when Git identifies the exact missing ref", () => {
  const f = fixture(), env = traceReads(f);
  const result = run(["find", "session-1"], env);
  expect(result.status).toBe(0);
  expect(existsSync(f.env.GITHUB_OUTPUT)).toBe(false);
  expect(readFileSync(env.READS, "utf8")).toBe("fetch\n");
});

test("a rewritten snapshot URL is rejected before prefetch", () => {
  const f = fixture(), env = traceReads(f);
  const result = run(["find", "session-1"], { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.unexpected.insteadOf", GIT_CONFIG_VALUE_0: f.remote });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Git resolved a different session snapshot destination");
  expect(existsSync(env.READS)).toBe(false);
});

test("Actions uses the checked repository and the refreshed credential for session refs", () => {
  const f = fixture();
  writeFileSync(join(f.root, "git"), `#!/bin/sh
case " $* " in
  *" ls-remote "*)
    [ -z "$GH_TOKEN$GITHUB_TOKEN" ] || exit 1
    case " $* " in *" -c http.https://github.com/.proactiveAuth=basic "*) ;; *) exit 1 ;; esac
    case " $* " in
      *" ls-remote --get-url https://github.com/owner/repo.git "*) echo https://github.com/owner/repo.git ;;
      *" ls-remote https://github.com/owner/repo.git "*) exit 0 ;;
      *) exit 1 ;;
    esac ;;
  *) exec "$FIXTURE_GIT" "$@" ;;
esac
`, { mode: 0o700 });
  const result = run(["find", "session-1"], { ...f.env, GITHUB_REPOSITORY: "owner/repo", SESSION_REF_TOKEN: "fixture",
    PATH: `${f.root}:${process.env.PATH}`, FIXTURE_GIT: Bun.which("git")! });
  expect(result.status).toBe(0);
});

function publishManifest(f: ReturnType<typeof fixture>, manifest: string, chunks: Record<string, string>) {
  const work = join(f.root, "publish");
  mkdirSync(work, { recursive: true });
  expect(git(["init", "-q"], work).status).toBe(0);
  expect(git(["remote", "add", "origin", f.remote], work).status).toBe(0);
  writeFileSync(join(work, "manifest.json"), manifest);
  for (const [path, body] of Object.entries(chunks)) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), body);
  }
  expect(git(["add", "-A"], work).status).toBe(0);
  expect(git(["-c", "user.name=probe", "-c", "user.email=probe@example.com", "commit", "-q", "-m", "probe"], work).status).toBe(0);
  expect(git(["push", "-q", "origin", `HEAD:${f.ref}`], work).status).toBe(0);
}

test.each([1, 2])("an append keeps the line blobs of an existing v%i snapshot", version => {
  const f = fixture(), path = relative(f.home, f.rollout);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const dir = `chunks/${hash(path)}`, rows = "one\ntwo\n", append = "three\nfour\n";
  const prefix = dir + (version === 1 ? "/00000" : "/0000000");
  const blobs = { [prefix + "0"]: "one\n", [prefix + "1"]: "two\n" };
  const file = { path, size: rows.length, sha256: hash(rows), chunks: version === 1 ? Object.entries(blobs).map(([path, text]) => ({ path, size: text.length, sha256: hash(text) })) : undefined };
  publishManifest(f, JSON.stringify({ version, files: [file] }), blobs);
  const tip = git(["--git-dir", f.remote, "rev-parse", f.ref]).stdout.trim();
  writeFileSync(f.rollout, rows + append);
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: tip }).status).toBe(0);
  expect(chunksFor(f, f.ref)).toEqual([...chunksFor(f, tip), { id: expect.any(String), size: append.length }]);
});

test.each([1, 2])("restores numbered blobs and a saved empty blob from manifest version %i", version => {
  const f = fixture();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const blobs: Record<string, string> = {};
  const files = [["sessions/rows.jsonl", ["one\n", "two"]], ["sessions/empty.jsonl", [""]]] as const;
  const entries = files.map(([path, parts]) => {
    const bytes = parts.join("");
    const chunks = parts.map((part, index) => {
      const name = `chunks/${hash(path)}/${String(index).padStart(version === 1 ? 6 : 8, "0")}`;
      blobs[name] = part;
      return { path: name, size: part.length, sha256: hash(part) };
    });
    return { path, size: bytes.length, sha256: hash(bytes), chunks: version === 1 ? chunks : chunks.length };
  });
  publishManifest(f, JSON.stringify({ version, files: entries }), blobs);
  const restored = restoreTo(f, "restore");
  for (const [path, parts] of files) expect(readFileSync(join(restored, path), "utf8")).toBe(parts.join(""));
});

test("refuses to restore a path outside the destination", () => {
  const f = fixture();
  const hash = createHash("sha256").update("x").digest("hex");
  publishManifest(f, JSON.stringify({
    version: 2,
    files: [{ path: "../escape", size: 1, sha256: hash }],
  }), { "chunks/x/00000000": "x" });
  const destination = join(f.root, "safe");
  mkdirSync(destination, { recursive: true });
  const restore = run(["restore", "session-1", destination], f.env);
  expect(restore.status).not.toBe(0);
  expect(() => statSync(join(f.root, "escape"))).toThrow();
});

test("refuses to restore a corrupt manifest", () => {
  const f = fixture();
  publishManifest(f, "{not json", {});
  const destination = join(f.root, "corrupt");
  mkdirSync(destination, { recursive: true });
  expect(run(["restore", "session-1", destination], f.env).status).not.toBe(0);
});

test.each(["digest", "size", "missing", "extra"])("a corrupt batch leaves the original files intact (%s)", fault => {
  const f = fixture(), dest = join(f.root, "restore");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  // The receipt's path digest sorts before the rollout, regardless of manifest order.
  const receipt = { path: "check-runs.jsonl", size: 3, sha256: hash("ok\n") };
  const row = { path: "sessions/rows.jsonl", size: fault === "size" ? 4 : 3, sha256: hash("ok\n") };
  const chunks: Record<string, string> = { [`chunks/${hash(receipt.path)}/00000000`]: "ok\n" };
  if (fault !== "missing") chunks[`chunks/${hash(row.path)}/00000000`] = fault === "digest" ? "no\n" : "ok\n";
  if (fault === "extra") chunks[`chunks/${"f".repeat(64)}/00000000`] = "extra";
  publishManifest(f, JSON.stringify({ version: 2, files: [row, receipt] }), chunks);
  mkdirSync(dest);
  writeFileSync(join(dest, receipt.path), "original");
  expect(run(["restore", "session-1", dest], f.env).status).not.toBe(0);
  expect(readdirSync(dest)).toEqual([receipt.path]);
  expect(readFileSync(join(dest, receipt.path), "utf8")).toBe("original");
});

test("the last blob still needs its batch terminator even when the file digest matches", () => {
  const f = fixture(), dest = join(f.root, "restore");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const file = { path: "last-thread-id", size: 3, sha256: hash("id\n") }, chunk = `chunks/${hash(file.path)}/00000000`;
  publishManifest(f, JSON.stringify({ version: 2, files: [file] }), { [chunk]: "id\n" });
  const wrapped = instrumentGit(f, `case " $* " in *" cat-file --batch="*)
    cat >/dev/null
    printf '100755 ${chunk} blob 3\\nid\\n'
    exit 0 ;;
  esac`);
  const result = run(["restore", "session-1", dest], { ...f.env, ...wrapped });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Missing session snapshot chunk terminator");
  expect(existsSync(dest)).toBe(false);
});

test("refuses to append over a ref that advanced since the restore", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f);
  appendFileSync(f.rollout, "second\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: first }).status).toBe(0);
  appendFileSync(f.rollout, "third\n");
  const result = run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: first, GITHUB_OUTPUT: join(f.root, "stale") });
  expect(result.status).toBe(0);
  expect(readFileSync(join(f.root, "stale"), "utf8")).toContain("saved=false");
  expect(git(["--git-dir", f.remote, "rev-list", "--count", f.ref]).stdout.trim()).toBe("2");
});

test("rejects reserved and invalid ref namespaces before lookup", () => {
  const f = fixture();
  for (const prefix of ["heads", "tags", "history.lock", ".private/history"]) {
    expect(run(["find", "session-1"], { ...f.env, SESSION_REF_PREFIX: prefix }).status).not.toBe(0);
  }
});

test.each(["heads", "tags", "remotes"])("a ref under refs/%s cannot supply objects for a missing session or block its first save", namespace => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f), alias = `refs/${namespace}/${f.ref}${namespace === "remotes" ? "/HEAD" : ""}`;
  expect(git(["--git-dir", f.remote, "update-ref", alias, first]).status).toBe(0);
  expect(git(["--git-dir", f.remote, "update-ref", "-d", f.ref]).status).toBe(0);
  const lookup = join(f.root, "lookup"), trace = join(f.root, "packets");
  expect(run(["find", "session-1"], { ...f.env, SESSION_REF_CACHE: join(f.root, "cache"), GITHUB_OUTPUT: lookup, GIT_TRACE_PACKET: trace }).status).toBe(0);
  expect(existsSync(lookup)).toBe(false);
  expect(readFileSync(trace, "utf8").includes(`want ${first}`)).toBe(false);
  expect(run(["restore", "session-1", join(f.root, "missing")], f.env).status).not.toBe(0);
  appendFileSync(f.rollout, "fresh session\n");
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  expect(git(["--git-dir", f.remote, "show-ref", "--verify", f.ref]).status).toBe(0);
  expect(git(["--git-dir", f.remote, "rev-parse", alias]).stdout.trim()).toBe(first);
});

test("the restored commit is the base when the ref advanced after lookup", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  expect(run(["find", "session-1"], { ...f.env, GITHUB_OUTPUT: join(f.root, "lookup") }).status).toBe(0);
  appendFileSync(f.rollout, "review from another run\n");
  const second = { ...f.env, SESSION_REF_BASE: commitIn(f, "lookup"), GITHUB_OUTPUT: join(f.root, "second") };
  expect(run(["save", "session-1"], second).status).toBe(0);
  const dir = join(f.root, "restored");
  expect(run(["restore", "session-1", dir], { ...f.env, GITHUB_OUTPUT: join(f.root, "restore-output") }).status).toBe(0);
  expect(commitIn(f, "restore-output")).toBe(commitIn(f, "second"));
  appendFileSync(join(dir, "check-runs.jsonl"), '{"sha":"published"}\n');
  expect(run(["save", "session-1"], { ...f.env, CODEX_HOME: dir, SESSION_REF_BASE: commitIn(f, "restore-output") }).status).toBe(0);
  expect(git(["--git-dir", f.remote, "rev-list", "--count", f.ref]).stdout.trim()).toBe("3");
});

test("a session ref that vanishes after the restore is recreated instead of dropping the session", () => {
  const f = fixture();
  const first = run(["save", "session-1"], f.env);
  expect(first.status).toBe(0);
  expect(first.stdout).not.toContain("disappeared");
  const dir = join(f.root, "restored");
  expect(run(["restore", "session-1", dir], { ...f.env, CODEX_HOME: dir, GITHUB_OUTPUT: join(f.root, "restored-at") }).status).toBe(0);
  expect(git(["--git-dir", f.remote, "update-ref", "-d", f.ref]).status).toBe(0);
  appendFileSync(join(dir, "check-runs.jsonl"), '{"sha":"published"}\n');
  const out = join(f.root, "saved-after-vanish");
  const saved = run(["save", "session-1"], { ...f.env, CODEX_HOME: dir, SESSION_REF_BASE: commitIn(f, "restored-at"), GITHUB_OUTPUT: out });
  expect(saved.status).toBe(0);
  expect(saved.stdout).toContain("disappeared");
  expect(readFileSync(out, "utf8")).toContain("saved=true");
  expect(readFileSync(join(restoreTo(f, "recreated"), "check-runs.jsonl"))).toEqual(readFileSync(join(dir, "check-runs.jsonl")));
});

test("restore reports the ref it read so a run can link the session history", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const out = join(f.root, "restored-at"), dir = join(f.root, "restored-again");
  mkdirSync(dir, { recursive: true });
  expect(run(["restore", "session-1", dir], { ...f.env, GITHUB_OUTPUT: out }).status).toBe(0);
  expect(readFileSync(out, "utf8")).toContain(`ref=${f.ref}\n`);
  expect(readFileSync(out, "utf8")).toContain("commit=");
});

test("global Git settings preserve manifest paths and chunk bytes", () => {
  const f = fixture();
  const excludes = join(f.root, "ignore"), attributes = join(f.root, "attributes");
  writeFileSync(excludes, "manifest.json\n");
  writeFileSync(attributes, "* text eol=lf\n00000000 export-ignore\n");
  const path = "sessions/tool\\output\n";
  writeFileSync(join(f.home, path), "first\r\nsecond\r\n");
  const env = {
    ...f.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: excludes,
    GIT_CONFIG_KEY_1: "core.attributesFile", GIT_CONFIG_VALUE_1: attributes,
  };
  expect(run(["save", "session-1"], env).status).toBe(0);
  const dir = join(f.root, "restored");
  expect(run(["restore", "session-1", dir], env).status).toBe(0);
  expect(readFileSync(join(dir, path))).toEqual(readFileSync(join(f.home, path)));
});

test("a runner's commit signing and hooks cannot block the snapshot commit", () => {
  const f = fixture();
  const hooks = join(f.root, "hooks"); mkdirSync(hooks);
  const failing = join(hooks, "pre-commit"); writeFileSync(failing, "#!/bin/sh\nexit 1\n"); chmodSync(failing, 0o755);
  const env = {
    ...f.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "commit.gpgSign", GIT_CONFIG_VALUE_0: "true",
    GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: hooks,
  };
  expect(run(["save", "session-1"], env).status).toBe(0);
  expect(readFileSync(join(f.root, "out"), "utf8")).toContain("saved=true");
});

test("a snapshot save stops when Git reports an additional push destination", () => {
  const f = fixture();
  const realGit = Bun.which("git")!;
  writeFileSync(join(f.root, "git"), `#!/bin/sh
case " $* " in
  *" remote get-url --push --all origin "*) printf '%s\\n' "$SESSION_REF_REMOTE" "unexpected-destination" ;;
  *) exec "$FIXTURE_GIT" "$@" ;;
esac
`, { mode: 0o700 });
  const save = run(["save", "session-1"], { ...f.env, PATH: `${f.root}:${process.env.PATH}`, FIXTURE_GIT: realGit });
  expect(save.status).toBe(1);
  expect(save.stderr).toContain("Git resolved a different session snapshot destination");
  expect(git(["--git-dir", f.remote, "for-each-ref", f.ref]).stdout).toBe("");
});

function instrumentGit(f: ReturnType<typeof fixture>, body: string) {
  const realGit = Bun.which("git")!;
  writeFileSync(join(f.root, "git"), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\nexec "$FIXTURE_GIT" "$@"\n`, { mode: 0o700 });
  return { PATH: `${f.root}:${process.env.PATH}`, FIXTURE_GIT: realGit };
}

function traceReads(f: ReturnType<typeof fixture>) {
  const wrapped = instrumentGit(f, `case " $* " in *" --get-url "*) ;; *" ls-remote "*) echo lookup >> "$READS";; *" fetch "*) echo fetch >> "$READS";; esac`);
  return { ...f.env, ...wrapped, SESSION_REF_CACHE: join(f.root, "cache"), READS: join(f.root, "reads") };
}

test("a transient session ref lookup failure is retried instead of ending the review", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const state = join(f.root, "flaked");
  const wrapped = instrumentGit(f, `case " $* " in *" --get-url "*) ;; *" ls-remote "*)
  if [ ! -e "$FLAKY_STATE" ]; then : > "$FLAKY_STATE"; echo 'the remote end hung up unexpectedly' >&2; exit 128; fi;; esac`);
  const found = join(f.root, "find");
  const find = run(["find", "session-1"], { ...f.env, ...wrapped, FLAKY_STATE: state, GITHUB_OUTPUT: found });
  expect(find.status).toBe(0);
  expect(readFileSync(found, "utf8")).toContain(`ref=${f.ref}`);
});

test("a failed prefetch falls back to lookup and never treats a remote error as a missing ref", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const wrapped = instrumentGit(f, `case " $* " in
  *" fetch "*) echo "fatal: couldn't find remote ref ${f.ref}-other" >&2; exit 128 ;;
  *" ls-remote --get-url "*) ;;
  *" ls-remote "*) if [ "$FAIL_LOOKUP" = true ]; then exit 128; fi ;;
esac`);
  writeFileSync(join(f.root, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = { ...f.env, ...wrapped, SESSION_REF_CACHE: join(f.root, "cache"), GITHUB_OUTPUT: join(f.root, "lookup") };
  expect(run(["find", "session-1"], { ...env, FAIL_LOOKUP: "false" }).status).toBe(0);
  expect(commitIn(f, "lookup")).toBe(commitIn(f));
  expect(run(["find", "session-1"], { ...env, FAIL_LOOKUP: "true" }).status).not.toBe(0);
});

test("the action fetches the selected snapshot once and still checks the live ref on save", () => {
  const f = fixture(), env = traceReads(f), dir = join(f.root, "restored");
  const steps = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../action.yml"), "utf8")).runs.steps;
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  expect(run(["find", "session-1"], { ...env, GITHUB_OUTPUT: join(f.root, "lookup") }).status).toBe(0);
  const selected = commitIn(f, "lookup");
  const invalid = run(["restore", "session-1", dir, f.ref], env);
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain("Invalid session snapshot commit");
  writeFileSync(join(f.home, "last-thread-id"), "another review\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: selected }).status).toBe(0);
  for (const [id, source] of [["restore-session-ref", "ref-snapshot"], ["restore-fork-ref", "fork-ref-snapshot"]]) {
    const step = steps.find((step: { id: string }) => step.id === id);
    expect(step.env.SESSION_REF_COMMIT).toBe("${{ steps." + source + ".outputs.commit }}");
    const restore = spawnSync("bash", ["-ec", step.run], { env: { ...env, GITHUB_ACTION_PATH: join(import.meta.dir, ".."), CODEX_HOME: dir, SESSION_KEY: "session-1", FORK_KEY: "session-1", SESSION_REF_COMMIT: selected } });
    expect(restore.status).toBe(0);
    expect(readFileSync(join(dir, id === "restore-fork-ref" ? "fork" : "", "last-thread-id"), "utf8")).toBe("thread-1\n");
  }
  expect(readFileSync(env.READS, "utf8")).toBe("fetch\n");
  expect(run(["save", "session-1"], { ...env, CODEX_HOME: dir, SESSION_REF_BASE: selected, GITHUB_OUTPUT: join(f.root, "stale") }).status).toBe(0);
  expect(readFileSync(join(f.root, "stale"), "utf8")).toContain("saved=false");
  expect(readFileSync(env.READS, "utf8")).toBe("fetch\nlookup\nfetch\n");
});

test("restore and save reuse complete cached objects without downloading the snapshot again", () => {
  const f = fixture(); expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f), calls = join(f.root, "fetches"), cache = join(f.root, "cache");
  const wrapped = instrumentGit(f, `case " $* " in *" fetch "*) printf 'fetch\\n' >> "$FETCH_LOG";; esac`);
  const env = { ...f.env, ...wrapped, SESSION_REF_CACHE: cache, FETCH_LOG: calls }, restored = join(f.root, "restored");
  expect(run(["restore", "session-1", restored], env).status).toBe(0);
  expect(readdirSync(join(cache, readdirSync(cache)[0], "objects/pack")).some(file => file.endsWith(".pack"))).toBe(true);
  const rollout = f.rollout.slice(f.home.length + 1);
  appendFileSync(join(restored, rollout), "a new line\n");
  expect(run(["save", "session-1"], { ...env, CODEX_HOME: restored, SESSION_REF_BASE: first }).status).toBe(0);
  const next = join(f.root, "next");
  expect(run(["restore", "session-1", next], env).status).toBe(0);
  expect(readFileSync(join(next, rollout))).toEqual(readFileSync(join(restored, rollout)));
  expect(readFileSync(calls, "utf8")).toBe("fetch\n");
  expect(readdirSync(join(cache, readdirSync(cache)[0]))).toEqual(["objects"]);
  rmSync(cache, { recursive: true });
  expect(run(["restore", "session-1", join(f.root, "after-cache-deletion")], env).status).toBe(0);
  expect(readFileSync(calls, "utf8")).toBe("fetch\nfetch\n");
});

test("a partial object cache cannot turn a readable remote snapshot into a missing session", () => {
  const f = fixture(); expect(run(["save", "session-1"], f.env).status).toBe(0);
  const cache = join(f.root, "cache"), env = { ...f.env, SESSION_REF_CACHE: cache,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "fetch.unpackLimit", GIT_CONFIG_VALUE_0: "999999" };
  expect(run(["restore", "session-1", join(f.root, "first")], env).status).toBe(0);
  const path = f.rollout.slice(f.home.length + 1), hash = createHash("sha256").update(path).digest("hex");
  const blob = git(["--git-dir", f.remote, "rev-parse", `${f.ref}:chunks/${hash}/00000000`]).stdout.trim();
  const object = join(cache, readdirSync(cache)[0], "objects", blob.slice(0, 2), blob.slice(2));
  expect(existsSync(object)).toBe(true); rmSync(object);
  const restored = join(f.root, "restored"), result = run(["restore", "session-1", restored], env);
  expect(result.status).toBe(0);
  expect(readFileSync(join(restored, path))).toEqual(readFileSync(f.rollout));
});

test("one cache root isolates different repositories and refs", () => {
  const f = fixture(), other = fixture(), cache = join(f.root, "cache");
  writeFileSync(other.rollout, "a different repository\n");
  for (const current of [f, other]) {
    const env = { ...current.env, SESSION_REF_CACHE: cache };
    expect(run(["save", "session-1"], env).status).toBe(0);
    const dest = join(current.root, "restored");
    expect(run(["restore", "session-1", dest], env).status).toBe(0);
    expect(readFileSync(join(dest, current.rollout.slice(current.home.length + 1)))).toEqual(readFileSync(current.rollout));
  }
  expect(run(["save", "session-2"], { ...f.env, SESSION_REF_CACHE: cache }).status).toBe(0);
  expect(readdirSync(cache)).toHaveLength(3);
});

test("the restored home contains only original files and preserves Unicode, CRLF and unfinished records", () => {
  const f = fixture(), bytes = Buffer.from('{"output":"历史工具输出 🧪"}\r\n{"type":"compacted"}\n{"partial":"尾');
  writeFileSync(f.rollout, bytes);
  writeFileSync(join(f.home, "sessions/binary"), Buffer.alloc(300_001, Buffer.from([0, 255, 128, 13, 10])));
  const wrapped = instrumentGit(f, `case " $* " in
    *" cat-file --batch="*) echo batch >> "$BATCH_LOG" ;;
    *" archive "*|*" ls-tree "*--format*) exit 1 ;;
  esac`);
  const env = { ...f.env, ...wrapped, BATCH_LOG: join(f.root, "calls"), SESSION_REF_CACHE: join(f.root, "cache") };
  expect(run(["save", "session-1"], env).status).toBe(0);
  const restored = join(f.root, "restored"); expect(run(["restore", "session-1", restored], env).status).toBe(0);
  expect(readFileSync(env.BATCH_LOG, "utf8")).toBe("batch\n");
  const files = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).filter(path => statSync(join(dir, path)).isFile()).sort();
  expect(files(restored)).toEqual(files(f.home));
  for (const path of files(f.home)) expect(readFileSync(join(restored, path))).toEqual(readFileSync(join(f.home, path)));
});

test.each([
  ["last-thread-id", "last-thread-id"],
  ["sessions/linked.jsonl", "sessions/linked.jsonl"],
  ["sessions/line%0A\r\nbreak", "sessions/line%250A%0D%0Abreak"],
])("a symlinked %s is refused instead of publishing its target or vanishing", (name, reported) => {
  const f = fixture();
  const secret = join(f.root, "secret"); writeFileSync(secret, "private material\n");
  const target = join(f.home, name); rmSync(target, { force: true }); symlinkSync(secret, target);
  const save = run(["save", "session-1"], f.env);
  expect(save.status).not.toBe(0);
  expect(save.stderr).toContain(`Refusing to snapshot a linked or special session file: ${reported}`);
  expect(git(["--git-dir", f.remote, "show-ref", "--verify", f.ref]).status).not.toBe(0);
});

test("a missing sessions directory permits a metadata-only save, but a dangling link preserves the previous ref", () => {
  const f = fixture(), sessions = join(f.home, "sessions");
  rmSync(sessions, { recursive: true });
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const previous = commitIn(f);
  symlinkSync(join(f.root, "missing"), sessions);
  appendFileSync(join(f.home, "check-runs.jsonl"), '{"sha":"next"}\n');
  const save = run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: previous });
  expect(save.status).not.toBe(0);
  expect(save.stderr).toContain("Expected a directory at sessions");
  expect(git(["--git-dir", f.remote, "rev-parse", f.ref]).stdout.trim()).toBe(previous);
});

test("simultaneous writers share cached objects but only one may advance the same session", async () => {
  const f = fixture(); expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f), cache = join(f.root, "cache"), barrier = join(f.root, "barrier"); mkdirSync(barrier);
  const wrapped = instrumentGit(f, `case " $* " in *" push "*)
  touch "$BARRIER/$WRITER"
  for ((waited=0; waited<500; waited++)); do
    [ -e "$BARRIER/a" ] && [ -e "$BARRIER/b" ] && break
    sleep 0.01
  done;; esac`);
  const writers = ["a", "b"].map(name => {
    const home = join(f.root, name), output = join(f.root, `${name}-out`);
    const env = { ...f.env, ...wrapped, SESSION_REF_CACHE: cache, SESSION_REF_BASE: first, CODEX_HOME: home, GITHUB_OUTPUT: output, BARRIER: barrier, WRITER: name };
    expect(run(["restore", "session-1", home], env).status).toBe(0);
    appendFileSync(join(home, f.rollout.slice(f.home.length + 1)), `writer ${name}\n`);
    writeFileSync(output, "");
    return { env, output, home };
  });
  const results = await Promise.all(writers.map(writer => runAsync(["save", "session-1"], writer.env)));
  expect(results.map(result => result.status)).toEqual([0, 0]);
  const outputs = writers.map(writer => readFileSync(writer.output, "utf8"));
  expect(outputs.filter(output => output.includes("saved=true"))).toHaveLength(1);
  expect(outputs.filter(output => output.includes("saved=false"))).toHaveLength(1);
  expect(git(["--git-dir", f.remote, "rev-list", "--count", f.ref]).stdout.trim()).toBe("2");
  const restored = restoreTo(f, "winner"), winner = writers[outputs.findIndex(output => output.includes("saved=true"))];
  expect(readFileSync(join(restored, f.rollout.slice(f.home.length + 1)))).toEqual(readFileSync(join(winner.home, f.rollout.slice(f.home.length + 1))));
}, 15_000);

test("a successful push with a lost acknowledgement is confirmed without a duplicate push", () => {
  const f = fixture(), pushes = join(f.root, "pushes");
  const wrapped = instrumentGit(f, `case " $* " in *" push "*)
  printf 'push\\n' >> "$PUSH_LOG"
  "$FIXTURE_GIT" "$@"
  echo 'connection closed after the ref update' >&2
  exit 1;; esac`);
  const result = run(["save", "session-1"], { ...f.env, ...wrapped, SESSION_REF_CACHE: join(f.root, "cache"), PUSH_LOG: pushes });
  expect(result.status).toBe(0); expect(readFileSync(f.env.GITHUB_OUTPUT, "utf8")).toContain("saved=true");
  expect(readFileSync(pushes, "utf8")).toBe("push\n");
  expect(git(["--git-dir", f.remote, "rev-list", "--count", f.ref]).stdout.trim()).toBe("1");
  expect(readFileSync(join(restoreTo(f, "restored"), f.rollout.slice(f.home.length + 1)))).toEqual(readFileSync(f.rollout));
});

test("independent sessions can publish simultaneously through the same cache root", async () => {
  const f = fixture(), cache = join(f.root, "cache"), barrier = join(f.root, "barrier"); mkdirSync(barrier);
  const wrapped = instrumentGit(f, `case " $* " in *" push "*)
  touch "$BARRIER/$WRITER"
  for ((waited=0; waited<500; waited++)); do
    [ "$(find "$BARRIER" -type f | wc -l)" -eq 4 ] && break
    sleep 0.01
  done;; esac`);
  const results = await Promise.all([0, 1, 2, 3].map(index => runAsync(["save", `session-${index}`], {
    ...f.env, ...wrapped, SESSION_REF_CACHE: cache, GITHUB_OUTPUT: join(f.root, `out-${index}`), BARRIER: barrier, WRITER: String(index),
  })));
  expect(results.map(result => result.status)).toEqual([0, 0, 0, 0]);
  expect(readdirSync(cache)).toHaveLength(4);
  for (let index = 0; index < 4; index++) {
    expect(readFileSync(join(f.root, `out-${index}`), "utf8")).toContain("saved=true");
    const dest = join(f.root, `restored-${index}`);
    expect(run(["restore", `session-${index}`, dest], { ...f.env, SESSION_REF_CACHE: cache }).status).toBe(0);
    expect(readFileSync(join(dest, f.rollout.slice(f.home.length + 1)))).toEqual(readFileSync(f.rollout));
  }
}, 15_000);

function broker() {
  const keyFor = (repo: string) => createHash("sha256").update(`session-key:${repo}`).digest();
  const server = Bun.serve({ port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/oidc") return Response.json({ value: url.searchParams.get("repo") });
    if (url.pathname === "/snapshot-key") return Response.json({ key: keyFor(request.headers.get("authorization")!.slice(7)).toString("base64") });
    return new Response(null, { status: 404 });
  } });
  const env = (repo = "23") => ({ ENCRYPT_SNAPSHOTS: "true", BROKER: `http://127.0.0.1:${server.port}`,
    ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${server.port}/oidc?repo=${repo}&`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture" });
  return { env, key: keyFor("23"), stop: () => server.stop(true) };
}

test("encrypted Git snapshots migrate v2, reuse unchanged ciphertext and restore independently of the save option", async () => {
  const f = fixture(), provider = broker(), cache = join(f.root, "cache");
  try {
    expect(run(["save", "session-1"], f.env).status).toBe(0);
    const env = { ...f.env, ...provider.env(), SESSION_REF_CACHE: cache, SESSION_REF_BASE: commitIn(f), GITHUB_OUTPUT: join(f.root, "sealed") };
    const saved = await runAsync(["save", "session-1"], env);
    expect(saved.stderr).toBe(""); expect(saved.status).toBe(0);
    const first = commitIn(f, "sealed");
    expectSealedEnvelope(f, first, key("test-model", "session-1"));
    const previous = chunkObjects(f, first);
    expect((await runAsync(["save", "session-1"], { ...env, SESSION_REF_BASE: first, GITHUB_OUTPUT: join(f.root, "same") })).status).toBe(0);
    expect(commitIn(f, "same")).toBe(first);
    appendFileSync(f.rollout, "another call\none additional tool result\n");
    expect((await runAsync(["save", "session-1"], { ...env, SESSION_REF_BASE: first, GITHUB_OUTPUT: join(f.root, "next") })).status).toBe(0);
    const next = commitIn(f, "next"), latest = chunkObjects(f, next);
    expect([...latest].filter(path => !previous.has(path))).toHaveLength(1);
    expect([...previous].every(path => latest.has(path))).toBe(true);
    const restored = join(f.root, "restored");
    expect((await runAsync(["restore", "session-1", restored], { ...env, ENCRYPT_SNAPSHOTS: "false" })).status).toBe(0);
    expect(readFileSync(join(restored, f.rollout.slice(f.home.length + 1)))).toEqual(readFileSync(f.rollout));
    expect(readdirSync(restored).sort()).toEqual(["check-runs.jsonl", "last-thread-id", "sessions"]);
    const wrong = join(f.root, "wrong-key");
    expect((await runAsync(["restore", "session-1", wrong], { ...env, ...provider.env("other") })).status).not.toBe(0);
    expect(existsSync(wrong)).toBe(false);
    expect(git(["--git-dir", f.remote, "rev-parse", f.ref]).stdout.trim()).toBe(next);
  } finally { provider.stop(); }
}, 15_000);

test("a fork reuses inherited ciphertext and keeps its lineage's encryption identity", async () => {
  const f = fixture(), provider = broker();
  try {
    const env = { ...f.env, ...provider.env(), SESSION_REF_CACHE: join(f.root, "cache") };
    expect((await runAsync(["save", "session-1"], { ...env, GITHUB_OUTPUT: join(f.root, "sealed") })).status).toBe(0);
    appendFileSync(f.rollout, "before fork\n");
    expect((await runAsync(["save", "session-1"], { ...env, SESSION_REF_BASE: commitIn(f, "sealed"), GITHUB_OUTPUT: join(f.root, "parent") })).status).toBe(0);
    const source = commitIn(f, "parent");
    const objects = (commit: string) => chunkObjects(f, commit);
    const generation = (name: string) => `rollout-2026-12-01T00-00-00-${name}.jsonl`;
    const fork = async (home: string, key: string, base: string, name: string, line: string) => {
      const lineage = join(home, "sessions/2026/12/01");
      mkdirSync(lineage, { recursive: true });
      writeFileSync(join(lineage, generation(name)), `${line}\n`);
      const out = join(f.root, `${name}-out`);
      expect((await runAsync(["save", key], { ...env, CODEX_HOME: home, FORK_KEY: key === "session-2" ? "session-1" : "session-2", FORK_COMMIT: base, GITHUB_OUTPUT: out })).status).toBe(0);
      return commitIn(f, `${name}-out`);
    };
    const child = join(f.root, "child"); cpSync(f.home, child, { recursive: true });
    const first = await fork(child, "session-2", source, "aaaaaaaa", "forked line");
    for (const object of objects(source)) expect(objects(first).has(object)).toBe(true);
    expect(objects(first).size).toBeGreaterThan(objects(source).size);
    expectSealedEnvelope(f, first, key("test-model", "session-1"));
    const grand = join(f.root, "grand"); cpSync(child, grand, { recursive: true });
    const second = await fork(grand, "session-3", first, "bbbbbbbb", "forked again");
    for (const object of objects(first)) expect(objects(second).has(object)).toBe(true);
    expectSealedEnvelope(f, second, key("test-model", "session-1"));
    const restored = join(f.root, "restored");
    expect((await runAsync(["restore", "session-3", restored], env)).status).toBe(0);
    expect(readFileSync(join(restored, "sessions/2026/12/01", generation("bbbbbbbb")), "utf8")).toContain("forked again");
  } finally { provider.stop(); }
}, 15_000);

test.each(["false", "true"])("a 100 MiB unfinished JSONL record restores through bounded Git blobs (encrypted=%s)", async encryption => {
  const f = fixture(), provider = broker();
  try {
    const original = Buffer.alloc(100 * 1024 * 1024 + 17, 0x64); original[original.length - 1] = 0xff;
    writeFileSync(f.rollout, original);
    const env = { ...f.env, ...provider.env(), ENCRYPT_SNAPSHOTS: encryption, SESSION_REF_CACHE: join(f.root, "cache") };
    const saved = await runAsync(["save", "session-1"], env);
    expect(saved.stderr).toBe(""); expect(saved.status).toBe(0);
    const objects = git(["--git-dir", f.remote, "ls-tree", "-r", "-l", f.ref]).stdout.trim().split("\n");
    expect(objects.every(row => Number(row.trim().split(/\s+/)[3]) <= 100 * 1024 * 1024)).toBe(true);
    const path = f.rollout.slice(f.home.length + 1), prefix = `chunks/${createHash("sha256").update(path).digest("hex")}/`;
    // The old writer used these paths in both formats. Encrypted chunks bind their path as associated data.
    const names = Array.from({ length: 7 }, (_, i) => `${prefix}00000000-0000000${i}`);
    if (encryption === "true") {
      const envelope = spawnSync("git", ["--git-dir", f.remote, "show", `${f.ref}:manifest.bin`], { env: fixtureEnv }).stdout;
      const cryptoKey = await crypto.subtle.importKey("raw", provider.key, "AES-GCM", false, ["decrypt"]);
      const manifest = JSON.parse(gunzipSync(await openSnapshotBytes(envelope, cryptoKey, Buffer.from(`code-review-session-ref-v3\0${key("test-model", "session-1")}\0manifest`))).toString());
      const blocks = manifest.blocks.filter((block: { path: string }) => block.path.startsWith(prefix));
      expect(blocks.map((block: { path: string }) => block.path)).toEqual(names);
      expect(blocks.map((block: { size: number }) => block.size)).toEqual([...Array(6).fill(16 * 1024 * 1024), 4 * 1024 * 1024 + 17]);
    } else {
      const blocks = objects.filter(row => row.includes(`\t${prefix}`));
      expect(blocks.map(row => row.split("\t")[1])).toEqual(names);
      expect(blocks.map(row => Number(row.trim().split(/\s+/)[3]))).toEqual([...Array(6).fill(16 * 1024 * 1024), 4 * 1024 * 1024 + 17]);
    }
    const restored = join(f.root, "restored");
    expect((await runAsync(["restore", "session-1", restored], env)).status).toBe(0);
    expect(readFileSync(join(restored, path)).equals(original)).toBe(true);
  } finally { provider.stop(); }
}, 30_000);
