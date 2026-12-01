import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const script = join(import.meta.dir, "session-ref.sh");
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || name.startsWith("GIT_CONFIG_")));
const git = (args: string[], cwd?: string) => spawnSync("git", args, { cwd, env: fixtureEnv, encoding: "utf8" });
const key = (model: string, session: string) => createHash("sha256").update(`${model}\0${session}`).digest("hex");
const run = (args: string[], env: Record<string, string>) => spawnSync("bash", [script, ...args], { env: { ...fixtureEnv, ...env }, encoding: "utf8" });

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
  const save = run(["save", "session-1"], { ...f.env, GIT_INDEX_FILE: callerIndex });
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

const commitIn = (f: ReturnType<typeof fixture>, name = "out") => readFileSync(join(f.root, name), "utf8").match(/commit=([0-9a-f]+)/)![1];

test("appends another commit and keeps the previous history", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f);
  appendFileSync(f.rollout, "line three\n");
  expect(run(["save", "session-1"], { ...f.env, SESSION_REF_BASE: first, GITHUB_OUTPUT: join(f.root, "second") }).status).toBe(0);
  const count = git(["--git-dir", f.remote, "rev-list", "--count", f.ref]);
  expect(count.stdout.trim()).toBe("2");
  const tree = (commit: string) => Object.fromEntries(git(["--git-dir", f.remote, "ls-tree", "-r", commit]).stdout.trim().split("\n").map(line => {
    const [meta, path] = line.split("\t");
    return [path, meta.split(" ")[2]];
  }));
  const before = tree(first), after = tree(commitIn(f, "second"));
  const dir = `chunks/${createHash("sha256").update(f.rollout.replace(`${f.home}/`, "")).digest("hex")}/`;
  // Appending one line adds one blob and reuses both earlier line blobs.
  for (const chunk of ["00000000", "00000001"]) {
    expect(before[dir + chunk]).toBeDefined();
    expect(after[dir + chunk]).toBe(before[dir + chunk]);
  }
  expect(before[`${dir}00000002`]).toBeUndefined();
  expect(after[`${dir}00000002`]).toBeDefined();
  const restored = restoreTo(f, "restore");
  expect(readFileSync(join(restored, "sessions/2026/11/30/rollout-2026-11-30T00-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl"), "utf8")).toContain("line three");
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

test("Actions uses the checked repository and the refreshed credential for session refs", () => {
  const f = fixture();
  writeFileSync(join(f.root, "git"), `#!/bin/sh
case " $* " in
  *" ls-remote "*)
    [ -z "$GH_TOKEN$GITHUB_TOKEN" ] || exit 1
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

test("a branch sharing the ref's suffix leaves the session available for its first save", () => {
  const f = fixture();
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  const first = commitIn(f);
  expect(git(["--git-dir", f.remote, "update-ref", `refs/heads/${f.ref}`, first]).status).toBe(0);
  expect(git(["--git-dir", f.remote, "update-ref", "-d", f.ref]).status).toBe(0);
  expect(run(["restore", "session-1", join(f.root, "missing")], f.env).status).not.toBe(0);
  appendFileSync(f.rollout, "fresh session\n");
  expect(run(["save", "session-1"], f.env).status).toBe(0);
  expect(git(["--git-dir", f.remote, "show-ref", "--verify", f.ref]).status).toBe(0);
  expect(git(["--git-dir", f.remote, "rev-parse", `refs/heads/${f.ref}`]).stdout.trim()).toBe(first);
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
