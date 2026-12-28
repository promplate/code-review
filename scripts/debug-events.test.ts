import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const action = Bun.YAML.parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as any;
const steps = action.runs.steps;
const archive = steps.find((step: any) => step.id === "encrypt-events");
const upload = steps.find((step: any) => step.id === "debug-artifact");
const summary = steps.find((step: any) => step.name === "Report missing debug events");

function enabled(step: any, state: Record<string, any>) {
  // Translate the fixed GitHub Actions step references only; the conditions are
  // otherwise the actual action expressions, including always() and skip.
  return new Function("steps", "always", "return " + step.if.replace(/steps\.([\w-]+)/g, 'steps["$1"]'))(state, () => true);
}

test("debug retention policy skips zero before archival or upload and keeps positive/empty inputs", () => {
  const root = mkdtempSync(join(tmpdir(), "review-debug-policy-"));
  try {
    const output = join(root, "output");
    const log = join(root, "codex.jsonl");
    const marker = join(root, "archived");
    const bin = join(root, "codex.jsonl.bin");
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts/snapshot.sh"), '#!/bin/bash\n: > "$MARKER"\n[ "$ARCHIVE_FAILURE" != true ] || exit 9\n');
    writeFileSync(log, '{"synthetic":"NEVER_PRINT_RAW_DEBUG"}\n');
    writeFileSync(bin, "stale from previous attempt");
    for (const [days, saved, disabled, warning, failure] of [
      ["0", false, true, false, false],
      ["0", false, true, false, false], // Retry/re-run with the same stale archive.
      ["1", true, false, false, false],
      ["", true, false, false, false],
      ["007", true, false, false, false],
      ["0.5", false, false, true, false],
      ["-1", false, false, true, false],
      ["00", false, false, true, false],
      ["invalid", false, false, true, false],
      ["1", false, false, false, true],
    ] as const) {
      rmSync(output, { force: true });
      rmSync(marker, { force: true });
      const run = Bun.spawnSync(["bash", "-e", "-c", archive.run], {
        env: { PATH: process.env.PATH, GITHUB_ACTION_PATH: root, RUNNER_TEMP: root, GITHUB_OUTPUT: output, DEBUG_RETENTION_DAYS: days, MARKER: marker, ARCHIVE_FAILURE: String(failure) },
      });
      expect(run.exitCode).toBe(failure ? 9 : 0);
      expect(existsSync(marker)).toBe(saved || failure);
      const outputs = existsSync(output) ? readFileSync(output, "utf8") : "";
      expect(outputs).toBe(saved ? "saved=true\n" : disabled ? "disabled=true\n" : "");
      expect(run.stdout.toString().includes("::warning::")).toBe(warning);
      expect(run.stdout.toString() + run.stderr.toString() + outputs).not.toContain("NEVER_PRINT_RAW_DEBUG");
      const state = { "app-token": { outputs: { skip: "false" } }, "encrypt-events": { outputs: { saved: saved ? "true" : "", disabled: disabled ? "true" : "" }, outcome: failure ? "failure" : "success" }, "debug-artifact": { outcome: "skipped" } };
      expect(enabled(upload, state)).toBe(saved);
      expect(enabled(summary, state)).toBe(disabled || failure);
      expect(readFileSync(bin, "utf8")).toBe("stale from previous attempt");
    }
    rmSync(log);
    rmSync(output, { force: true });
    rmSync(marker, { force: true });
    const absent = Bun.spawnSync(["bash", "-e", "-c", archive.run], {
      env: { PATH: process.env.PATH, GITHUB_ACTION_PATH: root, RUNNER_TEMP: root, GITHUB_OUTPUT: output, DEBUG_RETENTION_DAYS: "0", MARKER: marker },
    });
    expect(absent.exitCode).toBe(0);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(upload.with["retention-days"]).toBe("${{ inputs.debug-retention-days }}");
    expect(upload["continue-on-error"]).toBe(true);
    expect(archive["continue-on-error"]).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("disabled summary distinguishes raw debug from job and confirmed saved snapshot, preserves failure path", () => {
  const root = mkdtempSync(join(tmpdir(), "review-debug-summary-"));
  try {
    const out = join(root, "summary");
    const sha = "a".repeat(40);
    expect(summary.env.SAVED_COMMIT).toBe("${{ steps.save-session-ref.outputs.saved == 'true' && steps.save-session-ref.outputs.commit || '' }}");
    expect(summary["continue-on-error"]).toBe(true);
    for (const [disabled, mode, commit] of [["true", "upload", sha], ["true", "upload", ""], ["true", "upload", "not-a-sha"], ["false", "archive", sha], ["false", "upload", ""]]) {
      rmSync(out, { force: true });
      const run = Bun.spawnSync(["bash", "-e", "-c", summary.run], {
        env: { PATH: process.env.PATH, GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "synthetic/repo", GITHUB_RUN_ID: "12", JOB_ID: "34", GITHUB_STEP_SUMMARY: out, DISABLED: disabled, FAILED_STAGE: mode, SAVED_COMMIT: commit },
      });
      expect(run.exitCode).toBe(0);
      const text = readFileSync(out, "utf8");
      expect(text).toContain("https://github.com/synthetic/repo/actions/runs/12/job/34");
      expect(text.includes("/tree/" + sha)).toBe(commit === sha);
      expect(text).toContain(disabled === "true" ? "retention is disabled" : "Failed to " + mode);
      expect(text).not.toContain("Download this job");
    }
    const state = { "app-token": { outputs: { skip: "false" } }, "encrypt-events": { outputs: { saved: "true" }, outcome: "success" }, "debug-artifact": { outcome: "failure" } };
    expect(enabled(summary, state)).toBe(true);
    state["app-token"].outputs.skip = "true";
    expect(enabled(summary, state)).toBe(false);
    expect(enabled(upload, state)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
