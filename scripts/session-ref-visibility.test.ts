import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("session refs require verified private visibility and the refreshed App credential", () => {
  const root = mkdtempSync(join(tmpdir(), "session-ref-visibility-"));
  try {
    writeFileSync(join(root, "gh"), [
      "#!/usr/bin/env bash",
      '[[ "$*" == "api --hostname github.com repos/test/repo --jq .visibility" ]] || exit 99',
      '[[ -z "$GH_TOKEN" && -z "$GITHUB_TOKEN" ]] || exit 99',
      'printf "%s\\n" "$VISIBILITY"',
      'exit "$API_EXIT"',
      "",
    ].join("\n"), { mode: 0o700 });
    for (const [visibility, apiExit, expected] of [
      ["private", "0", 0], ["public", "0", 1], ["internal", "0", 1], ["", "0", 1], ["private", "1", 1],
    ] as const) {
      const result = spawnSync("bash", [join(import.meta.dir, "require-private-session-repo.sh")], {
        env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "test/repo",
          GH_TOKEN: "ignored", GITHUB_TOKEN: "ignored", VISIBILITY: visibility, API_EXIT: apiExit },
        encoding: "utf8",
      });
      expect(result.status).toBe(expected);
      if (expected) expect(result.stderr).toContain("requires a verified private repository");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
