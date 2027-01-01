import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hook = new URL("./guard-review-merge.mjs", import.meta.url).pathname;
const bash = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
function run(input: object, env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, hook], { stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", ...env } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}
test.each([
  "gh pr merge 3178 --squash --subject 'run both handoff suites for shared conformance changes' --body '' --match-head-commit df74967083eb5a1474fb5b8ad249d4b1ad584e9e",
  "/usr/bin/gh pr merge 3178 --auto",
  "command gh -R promplate/platform pr merge 3178",
  "gh pr -R promplate/platform merge 3178 --squash",
  "gh pr --repo=promplate/platform merge 3178 --auto",
  "GH_TOKEN=synthetic gh pr merge 3178",
  "echo ready && gh pr merge 3178",
  "{ gh pr merge 3178 --squash; }",
  "gh pr view 3178 # help\ngh pr merge 3178",
  "cat <<EOF\n$(gh pr merge 3178)\nEOF",
  "gh pr merge 3178 -- --help",
  "gh pr merge 3178 --body --help",
  "bash -lc 'gh pr merge 3178'",
  "gh \\\n pr merge 3178",
  "gh api -X PUT repos/promplate/platform/pulls/3178/merge",
  "gh api --method=PUT /repos/$GITHUB_REPOSITORY/pulls/$PR/merge",
  "gh api -XPUT repos/{owner}/{repo}/pulls/3178/merge",
  "gh api graphql -f 'query=mutation { mergePullRequest(input: {}) { clientMutationId }}'",
  "gh api graphql -f 'query=mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId }}'",
  "gh api graphql -F query=@- <<'EOF'\nmutation {\n  mergePullRequest(input: {pullRequestId: \"PR_x\"}) { clientMutationId }\n}\nEOF",
  "gh api graphql --input ./query.json",
  "gh api graphql --input=./query.json",
  "cat ./query.json | gh api graphql --input -",
  "printf '%s' \"$QUERY\" | gh api graphql --input -",
  "echo \"$QUERY\" | gh api graphql --input=-",
  "gh api graphql --input -",
  "gh api graphql --input - -f 'query=query { viewer { login }}'",
  "gh api graphql --input - <<JSON\n{\"query\":\"$QUERY\"}\nJSON",
  "printf '%s' '{\"query\":\"query { viewer { login }}\"}' | gh api graphql --input - < query.json",
  "gh api graphql --input - <<'JSON' < query.json\n{\"query\":\"query { viewer { login }}\"}\nJSON",
  "printf '%s' '{\"query\":\"query { viewer { login }}\"}' | gh api graphql --input - 0<query.json",
  "gh api graphql --input - <<'JSON'\n{\"query\":\"mutation { enqueuePullRequest(input: {}) { clientMutationId }}\"}\nJSON",
  "printf '%s' '{\"query\":\"mutation { mergePullRequest(input: {}) { clientMutationId }}\"}' | gh api graphql --input -",
  "echo '{\"query\":\"mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId }}\"}' | gh api graphql --input=-",
  "cat <<'EOF' | gh api graphql -F query=@-\nmutation { enqueuePullRequest(input: {}) { clientMutationId }}\nEOF",
  "curl https://api.github.com/graphql --data-binary @- <<'JSON'\n{\"query\":\"mutation { mergePullRequest(input: {}) { clientMutationId }}\"}\nJSON",
  "gh pr comment 3178 --body-file - <<'EOF'\nDocument the command.\nEOF\ngh pr merge 3178",
  "curl --request PUT https://api.github.com/repos/o/r/pulls/3178/merge",
  "curl https://api.github.com/graphql --data '{\"query\":\"mutation { mergePullRequest(input: {}) { clientMutationId }}\"}'",
  "bash /tmp/action/scripts/merge-review.sh",
])("denies direct review merge %s", (command) => {
  const output = run(bash(command));
  expect(output?.hookEventName).toBe("PreToolUse");
  expect(output?.permissionDecision).toBe("deny");
  expect(output?.permissionDecisionReason).toContain("structured verdict");
});
test.each([
  "gh pr merge --help",
  "gh pr merge -h",
  "{ gh pr view 3178; }",
  "gh pr -R promplate/platform merge --help",
  "gh pr --repo promplate/platform view 3178",
  "gh pr comment 3178 --body-file - <<'EOF'\nHere's the command:\ngh pr merge 3178\nEOF",
  "gh api graphql -F query=@- <<'EOF'\nquery { repository { name } }\nEOF",
  "printf '%s' '{\"query\":\"query { viewer { login }}\"}' | gh api graphql --input -",
  "echo '{\"query\":\"query { viewer { login }}\"}' | gh api graphql --input=-",
  "cat <<'JSON' | gh api graphql --input -\n{\"query\":\"query { viewer { login }}\"}\nJSON",
  "gh api graphql --input - <<JSON\n{\"query\":\"query { viewer { login }}\"}\nJSON",
  "printf '%s' '{\"query\":\"query { viewer { login }}\",\"variables\":{\"text\":\"<\"}}' | gh api graphql --input -",
  "gh api graphql --input - <<'JSON'\n{\"query\":\"query { viewer { login }}\",\"variables\":{\"text\":\"<\"}}\nJSON",
  "gh api graphql -f 'query=query { search(query: \"mutation mergePullRequest\", type: ISSUE, first: 1) { issueCount }}'",
  'gh api graphql -f "query=query { search(query: \\"mutation mergePullRequest\\", type: ISSUE, first: 1) { issueCount }}"',
  "gh api graphql --input - <<'JSON'\n{\"query\":\"query { viewer { login }}\",\"variables\":{\"text\":\"mutation mergePullRequest\"}}\nJSON",
  "gh pr view 3178 # gh pr merge 3178",
  "gh pr view 3178 # gh pr merge 3178 ; gh pr merge 3178",
  "cat <<EOF\ngh pr merge 3178\nEOF",
  "gh pr view 3178",
  "gh pr diff 3178",
  "gh pr checks 3178",
  "gh pr review 3178 --comment --body 'not merging yet'",
  "git push origin fix/branch",
  "gh api repos/promplate/platform/pulls/3178/merge",
  "gh api -X GET repos/promplate/platform/pulls/3178/merge",
  "gh api graphql -f 'query=query { repository { pullRequest(number:3178) { merged } }}'",
  "curl https://api.github.com/repos/o/r/pulls/3178/merge",
  "printf '%s\\n' 'gh pr merge 3178'",
  "# gh pr merge 3178",
  "cat > docs.md <<\'EOF\'\ngh pr merge 3178\nEOF",
  "git log --first-parent origin/main",
  "bash /tmp/action/scripts/wait-ci.sh abc",
])("permits normal review and fix tools %s", (command) => expect(run(bash(command))).toBeUndefined());
test("MCP GraphQL mutation denied, read remains allowed", () => {
  const input = { hook_event_name: "PreToolUse", tool_name: "mcp__gh__github_graphql", tool_input: { query: "mutation { mergePullRequest(input: {}) { clientMutationId }}" } };
  expect(run(input)?.permissionDecision).toBe("deny");
  expect(run({ ...input, tool_input: { query: "query { repository { name }}" } })).toBeUndefined();
  for (const query of [
    'query { search(query: "mutation mergePullRequest", type: ISSUE, first: 1) { issueCount }}',
    'query { search(query: """mutation\nenqueuePullRequest""", type: ISSUE, first: 1) { issueCount }}',
    'query { viewer { login } } # mutation enablePullRequestAutoMerge',
    'mutation { addComment(input: {body: "mergePullRequest"}) { clientMutationId }}',
  ]) expect(run({ ...input, tool_input: { query } })).toBeUndefined();
});
test("other hooks and edits are not affected", () => {
  expect(run({ ...bash("gh pr merge 3178"), hook_event_name: "PostToolUse" })).toBeUndefined();
  expect(run({ hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: "gh pr merge 3178" } })).toBeUndefined();
});

test("synthetic shell boundary: before-hook raw merge reaches CLI, after-hook never does", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-merge-tool-"));
  try {
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    for (const command of ["gh", "git", "curl"]) {
      writeFileSync(join(dir, command), "#!/bin/sh\nprintf '%s\\n' \"$0 $*\" >> \"$CALLS\"\n", { mode: 0o755 });
    }
    const execute = (command: string, guarded: boolean) => {
      if (guarded && run(bash(command))?.permissionDecision === "deny") return;
      const result = Bun.spawnSync(["/bin/bash", "-c", command], { env: { PATH: dir, CALLS: calls } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    };
    execute("gh pr merge 3178 --squash", false);
    expect(readFileSync(calls, "utf8")).toContain("pr merge 3178");
    writeFileSync(calls, "");
    execute("gh pr merge 3178 --squash", true);
    execute("gh api -X PUT repos/o/r/pulls/3178/merge", true);
    execute("curl -X PUT https://api.github.com/repos/o/r/pulls/3178/merge", true);
    expect(readFileSync(calls, "utf8")).toBe("");
    execute("gh pr view 3178", true);
    execute("git push origin fix/branch", true);
    expect(readFileSync(calls, "utf8")).toContain("pr view 3178");
    expect(readFileSync(calls, "utf8")).toContain("push origin fix/branch");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("hosted issue work keeps the default branch intact and can propose a fix from another branch", () => {
  const issue = { REVIEW_SEPARATE_DISCUSSIONS: "true", AGENT: "true", ISSUE_NUMBER: "7", DEFAULT_BRANCH: "release/main" };
  for (const command of ["git push", "git push origin", "git push -u origin HEAD", "git push origin @", "git push origin HEAD:refs/heads/*", "git push origin release/main", "git push origin fix/branch", "git push origin HEAD:heads/release/main", "git -C fix push origin +HEAD:refs/heads/release/main", "git push origin HEAD:$BASE", "gh api -X PATCH repos/o/r/git/refs/heads/release%2Fmain -f sha=abc", "curl -X DELETE https://api.github.com/repos/o/r/git/refs/heads/release/main"]) {
    expect(run(bash(command), issue), command).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("new branch") });
    expect(run(bash(command)), command).toBeUndefined();
  }
  for (const command of ["git stash push", "git push origin fix/branch:fix/branch", "git push origin HEAD:heads/fix/branch", "git push origin HEAD:refs/heads/fix/branch", "git push origin release/main:fix/branch", "gh pr create --base release/main", "gh api repos/o/r/git/ref/heads/release/main", "gh api -X PATCH repos/o/r/git/refs/heads/fix/branch"]) {
    expect(run(bash(command), issue), command).toBeUndefined();
  }
  expect(run({ hook_event_name: "PreToolUse", tool_name: "mcp__gh__github_graphql", tool_input: { query: "mutation { updateRef(input: {}) { clientMutationId } }" } }, issue)?.permissionDecision).toBe("deny");
});

test("conversation API writes require an explicit, unprotected destination", () => {
  const env = { REVIEW_SEPARATE_DISCUSSIONS: "true", AGENT: "true", DEFAULT_BRANCH: "main" };
  for (const [path, field, method] of [["contents/a.md", "branch", "PUT"], ["merges", "base", "POST"]]) {
    const api = `gh api repos/o/r/${path}`;
    for (const args of [`-X ${method}`, `-X ${method} -f ${field}=main`, `-f ${field}=main -f head=fix`, "--input request.json", "-F head=fix", `--field=${field}=$UNKNOWN`]) {
      expect(run(bash(`${api} ${args}`), env)?.permissionDecision, args).toBe("deny");
      expect(run(bash(`${api} ${args}`)), args).toBeUndefined();
    }
    for (const args of ["", "-X GET -f ref=main", `-X ${method} -f ${field}=feature/docs`, `--raw-field=${field}=fix`]) {
      expect(run(bash(`${api} ${args}`), env), args).toBeUndefined();
    }
  }
  expect(run(bash("curl -X DELETE https://api.github.com/repos/o/r/contents/a.md"), env)?.permissionDecision).toBe("deny");
  expect(run(bash("curl https://api.github.com/repos/o/r/merges --json @request.json"), env)?.permissionDecision).toBe("deny");
  expect(run(bash("gh api repos/o/r/contents/a.md -X PUT -f branch=fix"), { ...env, PR_STATE: "closed", HEAD_BRANCH: "fix" })?.permissionDecision).toBe("deny");
});

test("curl can read repository contents with query parameters during a conversation", () => {
  const env = { REVIEW_SEPARATE_DISCUSSIONS: "true", AGENT: "true", DEFAULT_BRANCH: "main" };
  const request = (args: string) => run(bash(`curl ${args} https://api.github.com/repos/o/r/contents/a.md`), env);
  for (const args of ["-G --data-urlencode ref=main", "-G --data-urlencode=ref=main", "--get -d ref=main", "-fsSG -H 'Accept: application/json' --data ref=main"]) {
    expect(request(args), args).toBeUndefined();
  }
  for (const args of ["-d ref=main", "-G -X PUT -d ref=main", "--get --no-get -d ref=main", "-d --get", "-G -F ref=main", "--get -T file"]) {
    expect(request(args)?.permissionDecision, args).toBe("deny");
  }
});

test.each([" 2>&1", ">push.log", " > push.log", " 2>/dev/null", " < /dev/null", " -o notify", " --push-option notify", " --recurse-submodules check"])("push destinations are independent of %s", extra => {
  const issue = { REVIEW_SEPARATE_DISCUSSIONS: "true", AGENT: "true", DEFAULT_BRANCH: "main" };
  for (const [ref, decision] of [["", "deny"], [" HEAD:main", "deny"], [" HEAD:fix", undefined]]) {
    const command = `git -C work push origin${ref}${extra}`;
    expect(run(bash(command), issue)?.permissionDecision, command).toBe(decision);
    expect(run(bash(command)), command).toBeUndefined();
  }
});

test("an open PR can receive requested changes, a closed one can only use a new branch", () => {
  const pr = { REVIEW_SEPARATE_DISCUSSIONS: "true", AGENT: "true", DEFAULT_BRANCH: "main", HEAD_BRANCH: "feature", BASE: "main" };
  expect(run(bash("git push origin feature"), { ...pr, PR_STATE: "open" })?.permissionDecision).toBe("deny");
  for (const command of ["git push origin HEAD:$HEAD_BRANCH", "git push origin feature:feature", "git push origin HEAD:heads/feature", "gh api -X PATCH repos/o/r/git/refs/heads/feature -f sha=abc"]) {
    expect(run(bash(command), { ...pr, PR_STATE: "open" })).toBeUndefined();
    expect(run(bash(command), { ...pr, PR_STATE: "closed" })?.permissionDecision).toBe("deny");
  }
  expect(run(bash("git push origin HEAD:follow-up"), { ...pr, PR_STATE: "closed" })).toBeUndefined();
});

test("PR reviews and separate conversations register the prehook without changing legacy Actions tasks", () => {
  const configure = readFileSync(new URL("./configure-review.sh", import.meta.url), "utf8");
  const start = configure.indexOf('if [ "${REVIEW_HOSTED:-}" = true ] || [ "${REVIEW_SEPARATE_DISCUSSIONS:-}"');
  const end = configure.indexOf("\nfi\n", start) + 4;
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const fragment = configure.slice(start, end);
  for (const [number, agent, enabled, hosted, separate] of [["3178", "false", true], ["", "true", false], ["3178", "true", false], ["", "true", true, "true"], ["3178", "true", true, "", "true"]] as const) {
    const dir = mkdtempSync(join(tmpdir(), "review-merge-config-"));
    try {
      const config = join(dir, "config.toml");
      writeFileSync(config, 'model = "synthetic"\n');
      const action = join(dir, "trusted action");
      symlinkSync(join(import.meta.dir, ".."), action);
      const env = { PATH: process.env.PATH, CODEX_HOME: dir, GITHUB_ACTION_PATH: action, PR_NUMBER: number, AGENT: agent, REVIEW_HOSTED: hosted, REVIEW_SEPARATE_DISCUSSIONS: separate };
      const result = Bun.spawnSync(["/bin/bash", "-c", fragment], { env });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const parsed = Bun.TOML.parse(readFileSync(config, "utf8")) as { hooks?: { PreToolUse?: Array<{ matcher: string; hooks: Array<{ command: string; onFailure?: string }> }> } };
      const hook = parsed.hooks?.PreToolUse?.[0];
      expect(Boolean(hook)).toBe(enabled);
      if (enabled) {
        expect(hook?.matcher).toBe("Bash|mcp__gh__github_graphql");
        // Codex 0.180 HookMatcher::new treats only ASCII word/pipe patterns
        // as exact alternatives, not a regex substring. Reproduce its dispatch.
        const matchesPinned = (pattern: string, name: string) => !pattern || pattern === "*" || (/^[A-Za-z0-9_|]+$/.test(pattern) ? pattern.split("|").includes(name) : new RegExp(pattern).test(name));
        const input = { hook_event_name: "PreToolUse", tool_name: "mcp__gh__github_graphql", tool_input: { query: "mutation { mergePullRequest(input: {}) { clientMutationId }}" } };
        const selected = (pattern: string, payload: typeof input) => matchesPinned(pattern, payload.tool_name) ? run(payload)?.permissionDecision : undefined;
        expect(selected("Bash|github_graphql", input)).toBeUndefined();
        expect(selected(hook!.matcher, input)).toBe("deny");
        expect(selected(hook!.matcher, { ...input, tool_input: { query: "query { repository { name }}" } })).toBeUndefined();
        expect(selected(hook!.matcher, { ...input, tool_name: "mcp__unrelated__github_graphql" })).toBeUndefined();
        expect(matchesPinned(hook!.matcher, "Bash")).toBe(true);
        expect(matchesPinned(hook!.matcher, "github_graphql")).toBe(false);
        const guard = Bun.spawnSync(["/bin/bash", "-c", hook!.hooks[0].command], { env, stdin: Buffer.from(JSON.stringify(bash("gh pr merge 3178"))) });
        expect(guard.exitCode, guard.stderr.toString()).toBe(0);
        expect(JSON.parse(guard.stdout.toString()).hookSpecificOutput.permissionDecision).toBe("deny");
        // The pinned Codex 0.180 failure policy blocks a nonzero/invalid hook
        // result rather than passing the pending tool invocation through.
        expect(hook!.hooks[0].onFailure).toBe("block");
        const failed = Bun.spawnSync(["/bin/bash", "-c", hook!.hooks[0].command], { env, stdin: Buffer.from("{invalid") });
        expect(failed.exitCode).not.toBe(0);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
