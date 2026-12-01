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
  const { result, output, visibilityQueried } = run("");
  expect(result.status).toBe(0);
  expect(output()).toContain("type=workflow-artifacts");
  expect(output()).toContain("prefix=agent-session\n");
  expect(output()).toContain("artifact_prefix=agent-session\n");
  expect(output()).toContain("key_prefix=code-review");
  expect(output()).toContain("encryption=false\n");
  expect(visibilityQueried()).toBe(false);
});

test("accepts git refs with a configurable prefix", () => {
  const { result, output } = run("git-refs", { SESSION_DATA_STORAGE_PREFIX: "sessions" });
  expect(result.status).toBe(0);
  expect(output()).toContain("type=git-refs");
  expect(output()).toContain("prefix=sessions");
  expect(output()).toContain("artifact_prefix=agent-session\n");
  expect(output()).toContain("key_prefix=code-review");
});

test("accepts the Actions cache with a key prefix", () => {
  const { result, output } = run("github-actions-cache", { SESSION_DATA_STORAGE_PREFIX: "probe" });
  expect(result.status).toBe(0);
  expect(output()).toContain("type=github-actions-cache");
  expect(output()).toContain("key_prefix=probe");
  expect(output()).toContain("prefix=probe");
  expect(output()).toContain("artifact_prefix=agent-session\n");
});

test("accepts a custom artifact prefix", () => {
  const { result, output } = run("workflow-artifacts", { SESSION_DATA_STORAGE_PREFIX: "probe" });
  expect(result.status).toBe(0);
  expect(output()).toContain("type=workflow-artifacts");
  expect(output()).toContain("artifact_prefix=probe");
  expect(output()).toContain("key_prefix=code-review");
});

test("rejects unknown types, invalid prefixes and encryption in the Actions cache", () => {
  expect(run("nope").result.status).not.toBe(0);
  expect(run("workflow-artifacts", { SESSION_DATA_STORAGE_PREFIX: "bad/prefix" }).result.status).not.toBe(0);
  expect(run("git-refs", { SESSION_DATA_STORAGE_PREFIX: "heads/hidden" }).result.status).not.toBe(0);
  expect(run("github-actions-cache", { ENCRYPT_SNAPSHOTS: "true" }).result.status).not.toBe(0);
});

test("the storage selector accepts the same encryption flags as the snapshot writer", () => {
  for (const type of ["workflow-artifacts", "git-refs"]) {
    const normalized = run(type, { ENCRYPT_SNAPSHOTS: " TrUe\t" });
    expect(normalized.result.status).toBe(0);
    expect(normalized.output()).toContain("encryption=true\n");
    expect(run(type, { ENCRYPT_SNAPSHOTS: "\n FaLsE\t" }).output()).toContain("encryption=false\n");
    expect(run(type, { ENCRYPT_SNAPSHOTS: "\u00a0TrUe\ufeff", LC_ALL: "C" }).output()).toContain("encryption=true\n");
    for (const flag of ["", "f alse", "t\nrue", "\u0085true"]) {
      expect(run(type, { ENCRYPT_SNAPSHOTS: flag }).result.status).not.toBe(0);
    }
  }
});

test("encrypted Git snapshots allow public repositories without requiring private visibility", () => {
  const selected = run("git-refs", {
    ENCRYPT_SNAPSHOTS: " TrUe\t", SESSION_TEST_VISIBILITY: "public", SESSION_TEST_VISIBILITY_FAILURE: "true",
  });
  expect(selected.result.status).toBe(0);
  expect(selected.output()).toContain("encryption=true\n");
  expect(selected.visibilityQueried()).toBe(false);
});

test.each(["git-refs", "github-actions-cache"])("%s still requires verified private visibility for plaintext", (type) => {
  for (const extra of [{ SESSION_TEST_VISIBILITY: "public" }, { SESSION_TEST_VISIBILITY: "internal" }, { SESSION_TEST_VISIBILITY_FAILURE: "true" }]) {
    const selected = run(type, { ENCRYPT_SNAPSHOTS: " FaLsE\n", ...extra });
    expect(selected.result.status).not.toBe(0);
    expect(selected.visibilityQueried()).toBe(true);
    expect(selected.output).toThrow();
  }
});

test("artifact storage keeps its existing public repository support", () => {
  for (const encryption of ["true", "false"]) {
    const selected = run("workflow-artifacts", { ENCRYPT_SNAPSHOTS: encryption, SESSION_TEST_VISIBILITY: "public" });
    expect(selected.result.status).toBe(0);
    expect(selected.visibilityQueried()).toBe(false);
  }
});

test("storage options fit individual Actions output records", () => {
  expect(run("bad\ntype").result.status).not.toBe(0);
  expect(run("workflow-artifacts", { SESSION_DATA_STORAGE_PREFIX: "first\nsecond" }).result.status).not.toBe(0);
});
