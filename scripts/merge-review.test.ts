import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const mergeStep = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")).runs.steps.find((step: any) => step.name === "Merge PR");
const denied = "GraphQL: refusing to allow a GitHub App to create or update workflow .github/workflows/llm-gateway-rs-deploy.yml without workflows permission (mergePullRequest)";

function run(error: string, { published = true, head = "reviewed", policy = "", method = "squash", subject = "fix lint", body = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "review-merge-"));
  try {
    const summary = join(dir, "summary");
    writeFileSync(summary, "");
    if (published) writeFileSync(join(dir, "published-head"), "reviewed\n");
    writeFileSync(join(dir, "review.json"), JSON.stringify({ conclusion: "success", merge: { method, subject, body } }));
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$RUNNER_TEMP/calls"
if [ "$1" = api ]; then printf 'open %s\\n' "$PR_HEAD"; exit 0; fi
if [ -n "$MERGE_ERROR" ]; then printf '%s\\n' "$MERGE_ERROR" >&2; exit 1; fi
`, { mode: 0o755 });
    writeFileSync(join(dir, "calls"), "");
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_ACTION_PATH: root,
      GITHUB_REPOSITORY: "owner/repo", PR_NUMBER: "2245", GITHUB_STEP_SUMMARY: summary, PR_HEAD: head, MERGE_MESSAGE_POLICY: policy, MERGE_ERROR: error };
    writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(dir, "preload.ts"), 'throw new Error("checkout preload executed");\n');
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", mergeStep.run], { cwd: dir, env, timeout: 3000 });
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

test("still requires a published verdict on the current head", () => {
  for (const options of [{ published: false }, { head: "new" }]) {
    const result = run(denied, options);
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("pr merge");
    expect(result.summary).toBe("");
  }
});

test("validates the actual payload when opted in", () => {
  expect(mergeStep.env.MERGE_MESSAGE_POLICY).toBe("${{ inputs.merge-message-policy }}");
  const policy = "lowercase-squash";
  for (const update of [
    { subject: "Update Rust crate jiter to 0.21" }, { body: "\n" },
    { subject: "fix lint (#123)" }, { method: "rebase" }, { subject: "fix lint\n" },
    { subject: "fix lint #123" }, { method: "merge" }, { policy: "unknown" },
    { subject: "fix lint\u2028again" }, { subject: "fix lint\u2029again" },
    { subject: "chore(deps): update lint" }, { subject: "fix " + "x".repeat(69) },
  ]) {
    const result = run("", { policy, ...update });
    expect(result.code).toBe(1);
    expect(result.out).toContain("Automatic merge blocked");
    expect(result.calls).not.toContain("pr merge");
  }
  for (const update of [{}, { subject: "fix " + "x".repeat(68) }, { policy: "", subject: "Uppercase" }]) {
    const result = run("", { policy, ...update });
    expect(result.code).toBe(0);
    expect(result.calls).toContain("pr merge");
  }
});
