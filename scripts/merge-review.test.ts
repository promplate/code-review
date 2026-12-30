import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const denied = "GraphQL: refusing to allow a GitHub App to create or update workflow .github/workflows/llm-gateway-rs-deploy.yml without workflows permission (mergePullRequest)";

function run(error: string, { mode = "", published = true, head = "reviewed", gate = "", gateScript = "exit 0", gateFetchFails = false, gateFile = {}, gateErrors = false, moveAfter = "", closedAfter = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "review-merge-"));
  try {
    const summary = join(dir, "summary");
    writeFileSync(summary, "");
    if (published) writeFileSync(join(dir, "published-head"), "reviewed\n");
    writeFileSync(join(dir, "review.json"), JSON.stringify({ conclusion: "success", merge: { method: "squash", subject: "fix lint", body: "" } }));
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$RUNNER_TEMP/calls"
if [ "$1" = api ]; then
  case "$*" in
    *"/pulls/"*) if [ "$CLOSED_AFTER" = true ] && [ -e "$RUNNER_TEMP/attempted" ]; then printf 'closed %s\\n' "$PR_HEAD"; else printf 'open %s\\n' "$PR_HEAD"; fi;;
    *"file(path:"*)
      touch "$RUNNER_TEMP/base-read"
      printf '%s' "$GATE_DATA"
      [ "$GATE_FETCH_FAILS" = false ] || exit 1;;
    *"defaultBranchRef"*)
      if [ -f "$RUNNER_TEMP/$MOVE_AFTER" ]; then printf '%040d\\n' 2; else printf '%040d\\n' 1; fi
      touch "$RUNNER_TEMP/base-read";;
    *) exit 1;;
  esac
  exit 0
fi
if [ -n "$MERGE_ERROR" ] && [ ! -e "$RUNNER_TEMP/attempted" ]; then
  touch "$RUNNER_TEMP/attempted"
  printf '%s\\n' "$MERGE_ERROR" >&2
  exit 1
fi
`, { mode: 0o755 });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "calls"), "");
    if (mode) writeFileSync(join(dir, "publish.js"), 'console.log(JSON.stringify(await Bun.stdin.json()));');
    const oid = createHash("sha1").update("blob " + Buffer.byteLength(gateScript) + "\0" + gateScript).digest("hex");
    const file = { path: gate, mode: 0o100644, oid, object: { text: gateScript, isTruncated: false }, ...gateFile };
    const target = { oid: "1".padStart(40, "0"), file };
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_ACTION_PATH: root,
      // Cleanup must leave this caller-owned file intact even when no gate script was created.
      script: summary, REVIEW_FIX_MODE: mode,
      GITHUB_REPOSITORY: "owner/repo", PR_NUMBER: "2245", GITHUB_STEP_SUMMARY: summary, PR_HEAD: head, MERGE_ERROR: error,
      GATE_DATA: JSON.stringify({ data: { repository: { defaultBranchRef: { target } } }, errors: gateErrors ? [{}] : undefined }),
      MERGE_GATE_FILE: gate, GATE_FETCH_FAILS: String(gateFetchFails), MOVE_AFTER: moveAfter, CLOSED_AFTER: String(closedAfter) };
    const result = Bun.spawnSync(["bash", join(root, "scripts/merge-review.sh")], { env, timeout: 3000 });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString(),
      summary: readFileSync(summary, "utf8"), calls: readFileSync(join(dir, "calls"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each([
  denied,
  "GraphQL: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission (mergePullRequest)",
])("explains a workflow permission denial after publication: %s", error => {
  const result = run(error);
  expect(result.code).toBe(1);
  expect(result.err).toContain(error);
  expect(result.out).toContain("::error title=Automatic merge blocked::Review published, but PR #2245 was not merged");
  expect(result.summary).toContain("GitHub App lacks Workflows write permission");
  expect(result.summary).toContain("Ask a maintainer");
  expect(result.calls.match(/^pr merge/gm)).toHaveLength(1);
  expect(result.calls).toContain("--match-head-commit reviewed");
});

test("does not mislabel a different GitHub merge denial", () => {
  const result = run("GraphQL: Required status check is expected (mergePullRequest)");
  expect(result.code).toBe(1);
  expect(result.err).toContain("Required status check is expected");
  expect(result.summary).toBe("");
  expect(result.out).not.toContain("Automatic merge blocked");
});

test("keeps a successful merge successful", () => {
  const result = run("");
  expect(result.code).toBe(0);
  expect(result.summary).toBe("");
  expect(result.calls).toContain("pr merge 2245");
});

test("only once and report can delegate a published merge, subject to the existing gate", () => {
  const gate = ".github/scripts/ui-gate.sh";
  for (const options of [{ mode: "once" }, { mode: "report", gate }]) {
    const result = run("", options);
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("pr merge");
    expect(JSON.parse(result.out)).toEqual({ kind: "merge", head: "reviewed", merge: { method: "squash", subject: "fix lint", body: "" } });
  }
  for (const options of [{ mode: "verify" }, { mode: "report", published: false }, { mode: "once", head: "moved" }, { mode: "report", gate, gateScript: "exit 1" }]) {
    const result = run("", options);
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("pr merge");
    expect(result.out).not.toContain('"kind":"merge"');
  }
});

test("still requires a published verdict on the current head", () => {
  for (const options of [{ published: false }, { head: "new" }]) {
    const result = run(denied, options);
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("pr merge");
    expect(result.summary).toBe("");
  }
});

test("runs the opted-in gate from the default branch's exact SHA", () => {
  const result = run("", { gate: ".github/scripts/ui-gate.sh", gateScript: 'test "$1" = 2245 && test "$2" = reviewed && test "$3" = 0000000000000000000000000000000000000001' });
  expect(result.code).toBe(0);
  expect(result.calls.match(/^api graphql /gm)).toHaveLength(2);
  expect(result.calls.match(/path=\.github\/scripts\/ui-gate\.sh/g)).toHaveLength(1);
  expect(result.calls).not.toContain("/contents/");
  expect(result.calls).toContain("pr merge 2245");
});

test("preserves the exact bytes of an executable policy", () => {
  const result = run("", { gate: ".github/scripts/ui-gate.sh", gateScript: "# policy ✓\nexit 0\n\n", gateFile: { mode: 0o100755 } });
  expect(result.calls).toContain("pr merge 2245");
});

test("a default branch change during backoff stops a gated merge retry", () => {
  const error = "Bad Gateway (HTTP 502)";
  const gate = ".github/scripts/ui-gate.sh";
  const gated = run(error, { gate, moveAfter: "attempted" });
  expect(gated.code).toBe(0);
  expect(gated.calls.match(/^pr merge/gm)).toHaveLength(1);
  expect(gated.out).toContain("configured repository merge gate has not passed");
  for (const options of [{ gate }, {}]) {
    const result = run(error, options);
    expect(result.code).toBe(0);
    expect(result.calls.match(/^pr merge/gm)).toHaveLength(2);
  }
});

test("defers merge for an unavailable, failing, invalid or stale policy", () => {
  for (const options of [
    { gateScript: "exit 1" },
    { gateScript: "" },
    { gateFetchFails: true },
    { gateErrors: true },
    { gateFile: { path: ".github/scripts/other.sh" } },
    { gateFile: { mode: 0o120000 } },
    { gateFile: { oid: "a".repeat(40) } },
    { gateFile: { object: { text: "exit 0", isTruncated: true } } },
    { moveAfter: "base-read" },
    { gate: "../untrusted.sh" },
    { gate: ".github/scripts/../../untrusted.sh" },
  ]) {
    const result = run("", { gate: ".github/scripts/ui-gate.sh", ...options });
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("pr merge");
    expect(result.out).toContain("configured repository merge gate has not passed");
  }
});

test("a requirement becoming unready during backoff stops a gated merge retry", () => {
  const result = run("Bad Gateway (HTTP 502)", {
    gate: ".github/scripts/ui-gate.sh",
    gateScript: 'test ! -e "$RUNNER_TEMP/attempted"',
  });
  expect(result.code).toBe(0);
  expect(result.calls.match(/^pr merge/gm)).toHaveLength(1);
  expect(result.out).toContain("configured repository merge gate has not passed");
});

test("policy diagnostics do not determine whether a merge error is retried", () => {
  const gate = ".github/scripts/ui-gate.sh";
  const transient = run("Bad Gateway (HTTP 502)", { gate, gateScript: 'echo "Optional check missing (HTTP 404)" >&2' });
  expect(transient.err).toContain("Optional check missing");
  expect(transient.code).toBe(0);
  expect(transient.calls.match(/^pr merge/gm)).toHaveLength(2);
  const permanent = run(denied, { gate, gateScript: 'echo "Recovered from HTTP 502" >&2' });
  expect(permanent.code).toBe(1);
  expect(permanent.calls.match(/^pr merge/gm)).toHaveLength(1);
  expect(permanent.summary).toContain("GitHub App lacks Workflows write permission");
});

test("an uncertain merge response followed by a closed PR cannot attempt a second merge", () => {
  const result = run("Bad Gateway (HTTP 502)", { gate: ".github/scripts/ui-gate.sh", closedAfter: true });
  expect(result.code).toBe(0);
  expect(result.calls.match(/^pr merge/gm)).toHaveLength(1);
  expect(result.out).toContain("configured repository merge gate has not passed");
});
