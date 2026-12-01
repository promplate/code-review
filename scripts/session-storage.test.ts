import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const script = join(import.meta.dir, "session-storage.sh");

function run(storage: string, extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "session-storage-")); directories.push(root);
  const output = join(root, "out");
  const visibilityLog = join(root, "visibility-log");
  const bin = join(root, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
echo checked >> "$SESSION_TEST_VISIBILITY_LOG"
[ "$SESSION_TEST_VISIBILITY_FAILURE" != true ] || exit 1
printf '%s\\n' "$SESSION_TEST_VISIBILITY"
`); chmodSync(join(bin, "gh"), 0o755);
  const result = spawnSync("bash", [script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "rb-hq/test", SESSION_DATA_STORAGE: storage,
      ENCRYPT_SNAPSHOTS: "false", SESSION_TEST_VISIBILITY: "private", SESSION_TEST_VISIBILITY_FAILURE: "", SESSION_TEST_VISIBILITY_LOG: visibilityLog, ...extra },
    encoding: "utf8",
  });
  return { result, output: () => readFileSync(output, "utf8"), visibilityQueried: () => existsSync(visibilityLog) };
}

test("defaults to workflow artifacts", () => {
  const { result, output } = run("");
  expect(result.status).toBe(0);
  expect(output()).toContain("type=workflow-artifacts");
  expect(output()).toContain("prefix=agent-session-");
  expect(output()).toContain("key_prefix=code-review");
  expect(output()).toContain("encryption=false\n");
});

test("accepts git refs with a configurable prefix", () => {
  const { result, output } = run('{"type":"git-refs","prefix":"sessions"}');
  expect(result.status).toBe(0);
  expect(output()).toContain("type=git-refs");
  expect(output()).toContain("prefix=sessions");
  expect(output()).toContain("artifact_prefix=agent-session-");
  expect(output()).toContain("key_prefix=code-review");
});

test("accepts the Actions cache with a key prefix", () => {
  const { result, output } = run('{"type":"github-actions-cache","key-prefix":"probe"}');
  expect(result.status).toBe(0);
  expect(output()).toContain("type=github-actions-cache");
  expect(output()).toContain("key_prefix=probe");
  expect(output()).toContain("artifact_prefix=agent-session-");
});

test("accepts a custom artifact prefix", () => {
  const { result, output } = run('{"type":"workflow-artifacts","prefix":"probe-"}');
  expect(result.status).toBe(0);
  expect(output()).toContain("type=workflow-artifacts");
  expect(output()).toContain("artifact_prefix=probe-");
  expect(output()).toContain("key_prefix=code-review");
});

test("rejects unknown types, invalid JSON and encryption in the Actions cache", () => {
  expect(run('{"type":"nope"}').result.status).not.toBe(0);
  expect(run("{").result.status).not.toBe(0);
  expect(run('{"type":"github-actions-cache"}', { ENCRYPT_SNAPSHOTS: "true" }).result.status).not.toBe(0);
  expect(run('{"type":"workflow-artifacts","prefix":"bad/prefix"}').result.status).not.toBe(0);
});

test("the storage selector accepts the same encryption flags as the snapshot writer", () => {
  for (const type of ["workflow-artifacts", "git-refs"]) {
    const normalized = run(JSON.stringify({ type }), { ENCRYPT_SNAPSHOTS: " TrUe\t" });
    expect(normalized.result.status).toBe(0);
    expect(normalized.output()).toContain("encryption=true\n");
    expect(run(JSON.stringify({ type }), { ENCRYPT_SNAPSHOTS: "\n FaLsE\t" }).output()).toContain("encryption=false\n");
    for (const flag of ["", "f alse", "t\nrue"]) {
      expect(run(JSON.stringify({ type }), { ENCRYPT_SNAPSHOTS: flag }).result.status).not.toBe(0);
    }
  }
});

test("encrypted Git snapshots allow public repositories without requiring private visibility", () => {
  const selected = run('{"type":"git-refs"}', {
    ENCRYPT_SNAPSHOTS: " TrUe\t", SESSION_TEST_VISIBILITY: "public", SESSION_TEST_VISIBILITY_FAILURE: "true",
  });
  expect(selected.result.status).toBe(0);
  expect(selected.output()).toContain("encryption=true\n");
  expect(selected.visibilityQueried()).toBe(false);
});

test.each(["git-refs", "github-actions-cache"])("%s still requires verified private visibility for plaintext", (type) => {
  for (const extra of [{ SESSION_TEST_VISIBILITY: "public" }, { SESSION_TEST_VISIBILITY: "internal" }, { SESSION_TEST_VISIBILITY_FAILURE: "true" }]) {
    const selected = run(JSON.stringify({ type }), { ENCRYPT_SNAPSHOTS: " FaLsE\n", ...extra });
    expect(selected.result.status).not.toBe(0);
    expect(selected.visibilityQueried()).toBe(true);
    expect(selected.output).toThrow();
  }
});

test("artifact storage keeps its existing public repository support", () => {
  for (const encryption of ["true", "false"]) {
    const selected = run("{}", { ENCRYPT_SNAPSHOTS: encryption, SESSION_TEST_VISIBILITY: "public" });
    expect(selected.result.status).toBe(0);
    expect(selected.visibilityQueried()).toBe(false);
  }
});

test("storage options fit individual Actions output records", () => {
  for (const options of [{ prefix: ["one", "two"] }, { "key-prefix": "first\nsecond" }, { type: false }]) {
    const parsed = run(JSON.stringify(options));
    expect(parsed.result.status).not.toBe(0);
    expect(parsed.output).toThrow();
  }
});
