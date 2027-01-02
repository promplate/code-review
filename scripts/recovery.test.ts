import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const steps = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")).runs.steps;
const expanded = new WeakSet();
const expandStep = (entry: any) => {
  if (entry?.run && !expanded.has(entry)) {
    entry.run = entry.run.replace(/^(?:bash|\.) "\$GITHUB_ACTION_PATH\/scripts\/([^"]+)"$/m, (_, file) => readFileSync(join(root, "scripts", file), "utf8"));
    expanded.add(entry);
  }
  return entry;
};
const step = (name: string) => expandStep(steps.find((entry: any) => entry.name === name));
const homes: string[] = [];
const writer = { login: "writer", type: "User" };
const comment = { action: "created", sender: writer, issue: { number: 7, pull_request: {} }, comment: { id: 1 } };
const delivery = new Bun.CryptoHasher("sha256").update("issue_comment:created:1::").digest("hex").slice(0, 40);

function fixture(event: object = comment) {
  const dir = mkdtempSync(join(tmpdir(), "review-recovery-"));
  homes.push(dir);
  mkdirSync(join(dir, "sessions"));
  for (const file of ["github-env", "sse.jsonl", "check-runs.jsonl"]) writeFileSync(join(dir, file), "");
  writeFileSync(join(dir, "event.json"), JSON.stringify(event));
  const env = { ...process.env, REVIEW_HOSTED: "", REVIEW_FIX_MODE: "", FORK_KEY: "", PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, CODEX_HOME: dir, GITHUB_ACTION_PATH: root,
    CODEX_AUTH: "", AUTH_FILE: "", CATALOG: "", CATALOG_FILE: "", CATALOG_OID: "",
    GITHUB_REPOSITORY: "owner/repo", GITHUB_REPOSITORY_ID: "23", GITHUB_ENV: join(dir, "github-env"), GITHUB_OUTPUT: join(dir, "github-output"), GITHUB_PATH: join(dir, "github-path"),
    GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_EVENT_NAME: "issue_comment", ACTIVITY_ID: "", MODEL_NAME: "deepseek-flash", SESSION_KEY: "pr-7",
    PR_NUMBER: "7", HEAD_SHA: "head", HEAD_BRANCH: "", CHECK_ID: "10", REVIEW_ACTIONS_TOKEN: "token", BOT_LOGIN: "reviewer[bot]", PR_AUTHOR: "writer", GITHUB_RUN_ID: "12", GITHUB_WORKFLOW: "review", GITHUB_SERVER_URL: "https://github.com",
    EYES_REACTION_ID: "", EYES_REACTION_PATH: "", EYES_BOT_ID: "", DEFAULT_BRANCH: "main", DETAILS_URL: "" };
  return { dir, env };
}

function executable(dir: string, name: string, source: string) {
  writeFileSync(join(dir, name), source);
  chmodSync(join(dir, name), 0o755);
}

function run(name: string, setup: ReturnType<typeof fixture>, extraEnv: Record<string, string> = {}, cwd = root, timeout = 3000) {
  const script = step(name).run.replaceAll("${{ github.repository }}", "owner/repo").replaceAll("${{ runner.temp }}", setup.dir)
    .replaceAll("${{ github.event.repository.default_branch }}", "main").replaceAll("${{ steps.check.outputs.id }}", "10").replaceAll("${{ github.token }}", "token").replace(/\$\{\{[^}]+\}\}/g, "");
  return Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], { env: { ...setup.env, ...extraEnv }, cwd, timeout });
}

// A checkout of the change under review, so the step can tell a file this branch adds from a path nothing has.
function checkout(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "review-checkout-"));
  homes.push(dir);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", ...args]);
  git("init", "-q");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
  git("commit", "-qm", "fixture", "--allow-empty");
  return dir;
}

function gate(setup: ReturnType<typeof fixture>, extraEnv: Record<string, string> = {}) {
  writeFileSync(join(setup.dir, "github-env"), "");
  expect(run("Identify and authorize the triggering activity", setup, extraEnv).exitCode).toBe(0);
  const result = run("Skip activity another review already handled", setup, extraEnv);
  expect(result.exitCode).toBe(0);
  return readFileSync(join(setup.dir, "github-env"), "utf8");
}

afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test.each(["valid", "other", "missing", "invalid"])("only the App's eyes response can supply the git identity (%s)", mode => {
  const setup = fixture();
  Object.assign(setup.env, { AGENT: "false", ISSUE_NUMBER: "" });
  const user = mode === "missing" ? null : { login: mode === "other" ? "other[bot]" : "reviewer[bot]", type: "User", id: mode === "invalid" ? "999" : 456 };
  executable(setup.dir, "gh", `#!/bin/bash
echo "$2" >> "$RUNNER_TEMP/requests"
case "$2" in
  */issues/comments/1) printf 'HTTP/2 200\\n\\n{"id":1,"issue_url":"https://api.github.com/repos/owner/repo/issues/7"}' ;;
  */reactions) printf 'HTTP/2 201\\n\\n%s' '${JSON.stringify({ id: 7, content: "eyes", user })}' ;;
  */check-runs/10) exit 0 ;;
  'users/reviewer[bot]') echo 123 ;;
  *) exit 1 ;;
esac`);
  expect(run("Mark PR as reviewing", setup).exitCode).toBe(0);
  const output = () => existsSync(setup.env.GITHUB_OUTPUT) ? readFileSync(setup.env.GITHUB_OUTPUT, "utf8") : "";
  const EYES_BOT_ID = /^bot-id=(\d+)$/m.exec(output())?.[1] ?? "";
  expect(EYES_BOT_ID).toBe(mode === "valid" ? "456" : "");
  for (const name of ["Fetch config files", "Configure codex"]) expect(step(name).env.EYES_BOT_ID).toBe("${{ steps.mark.outputs.bot-id }}");
  writeFileSync(setup.env.GITHUB_OUTPUT, "");
  expect(run("Fetch config files", setup, { EYES_BOT_ID, AGENT: "false" }).exitCode).toBe(0);
  const requests = readFileSync(join(setup.dir, "requests"), "utf8");
  expect(requests).toContain("check-runs/10");
  expect(requests.includes("users/reviewer[bot]")).toBe(mode !== "valid");
  expect(output()).toContain("bot-id=" + (mode === "valid" ? 456 : 123));
});

function configApi(dir: string, files: string) {
  executable(dir, "gh", `#!/bin/sh
case "$2" in
  'users/reviewer[bot]') echo 12345; exit 0 ;;
  repos/owner/repo/check-runs/10) exit 0 ;;
esac
${files}`);
}

test.each(["", "auth", "catalog", "identity", "check"])("configuration requests overlap and fail together (failed request: %s)", failed => {
  const setup = fixture();
  executable(setup.dir, "gh", `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
const dir = process.env.RUNNER_TEMP + "/", endpoint = process.argv[3];
const name = endpoint.startsWith("users/") ? "identity" : endpoint.includes("check-runs/") ? "check" : endpoint.split("/").pop();
writeFileSync(dir + name, "");
const ready = () => ["auth", "catalog", "identity", "check"].every(key => existsSync(dir + key));
for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
if (!ready() || process.env.FAIL_REQUEST === name) process.exit(1);
console.log(name === "identity" ? "12345" : "{}");
`);
  const result = run("Fetch config files", setup, { AGENT: "false", AUTH_FILE: "auth", CATALOG_FILE: "catalog", FAIL_REQUEST: failed });
  expect(result.exitCode).toBe(failed ? 1 : 0);
  expect(existsSync(setup.env.GITHUB_OUTPUT)).toBe(!failed);
  expect(existsSync(join(setup.dir, "models.json"))).toBe(!failed);
});

test.each(["present", "missing", "corrupt"])("only the verified default-branch blob can replace a catalog download (%s)", mode => {
  const setup = fixture(), path = ".github/models.json", trusted = '{"models":[]}\n';
  const dir = checkout({ [path]: "from the PR", trusted, "auth.json": "untrusted" });
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, ...args]);
  const oid = git("rev-parse", "HEAD:trusted").stdout.toString().trim(), other = git("rev-parse", "HEAD:" + path).stdout.toString().trim();
  if (mode === "present") expect(git("replace", oid, other).exitCode).toBe(0);
  if (mode === "corrupt") {
    const object = (id: string) => join(dir, ".git/objects", id.slice(0, 2), id.slice(2));
    rmSync(object(oid));
    cpSync(object(other), object(oid));
  }
  configApi(setup.dir, `
echo "$2" >> "$RUNNER_TEMP/reads"
case "$2" in
  */contents/auth.json) printf 'remote auth' ;;
  */contents/.github/models.json) printf 'remote catalog' ;;
  *) exit 1 ;;
esac`);
  const result = run("Fetch config files", setup, { AUTH_FILE: "auth.json", CATALOG_FILE: path, CATALOG_OID: mode === "missing" ? "f".repeat(40) : oid }, dir);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(join(setup.dir, "auth.json"), "utf8")).toBe("remote auth");
  // Git before 2.45 rejects --no-lazy-fetch, so even a local hit goes through the Contents API.
  const local = mode === "present" && git("--no-lazy-fetch", "--version").exitCode === 0;
  expect(readFileSync(join(setup.dir, "models.json"), "utf8")).toBe(local ? trusted : "remote catalog");
  expect(readFileSync(join(setup.dir, "reads"), "utf8").includes(path)).toBe(!local);
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toContain("loaded=true");
});

test("a model catalog download discards a failed attempt's response", () => {
  const setup = fixture();
  configApi(setup.dir, `
[ "$*" = "api repos/owner/repo/contents/.github/models.json -H Accept: application/vnd.github.raw" ] || exit 1
if [ ! -f "$RUNNER_TEMP/attempt" ]; then
  touch "$RUNNER_TEMP/attempt"
  printf '%s' '{"message":"Service Unavailable"}'
  echo 'gh: HTTP 503' >&2
  exit 1
fi
printf '%s' '{"models":[{"slug":"review-model"}]}'
`);
  expect(run("Fetch config files", setup, { CATALOG_FILE: ".github/models.json" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "models.json"), "utf8"))).toEqual({ models: [{ slug: "review-model" }] });
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toBe("bot-id=12345\nloaded=true\n");
});

test.each([false, true])("a missing model catalog preserves supplied configuration (existing catalog: %s)", (existing) => {
  const setup = fixture();
  const catalog = join(setup.dir, "models.json"), contents = '{"models":[{"slug":"setup-model"}]}';
  if (existing) writeFileSync(catalog, contents);
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  configApi(setup.dir, `
echo "$*" >> "$RUNNER_TEMP/requests"
echo 'gh: Not Found (HTTP 404)' >&2
exit 1
`);
  const branch = checkout({ ".github/codex-models.json": '{"models":[]}' });
  const fetch = run("Fetch config files", setup, { CATALOG_FILE: ".github/codex-models.json" }, branch);
  expect(fetch.exitCode).toBe(0);
  expect(fetch.stdout.toString()).toContain("::warning::The model-catalog-file is only on this branch");
  expect(readFileSync(join(setup.dir, "requests"), "utf8")).toBe("api repos/owner/repo/contents/.github/codex-models.json -H Accept: application/vnd.github.raw\n");
  expect(existsSync(catalog)).toBe(existing);
  if (existing) expect(readFileSync(catalog, "utf8")).toBe(contents);
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toBe("bot-id=12345\n");
  // The config keeps whatever catalog it names, since nothing points Codex at a file that never landed.
  expect(step("Fetch config files").id).toBe("catalog");
  expect(step("Resolve the review target").id).toBe("target");
  expect(step("Fetch config files").env.CATALOG_OID).toBe("${{ steps.target.outputs.catalog-oid }}");
  expect(step("Configure codex").env.MODEL_CATALOG).toBe("${{ inputs.model-catalog || steps.catalog.outputs.loaded }}");
  const output = existsSync(setup.env.GITHUB_OUTPUT) ? readFileSync(setup.env.GITHUB_OUTPUT, "utf8") : "";
  const loaded = /^loaded=(.*)$/m.exec(output)?.[1] ?? "";
  const region = step("Configure codex").run.match(/printf '%s\\n' "\$CODEX_CONFIG"[\s\S]*?\n' "\$CODEX_HOME\/config\.toml"\n/)![0];
  for (const config of ['model = "m"\n', 'model_catalog_json = "/existing/models.json"\n', `model_catalog_json = "${catalog}"\n`]) {
    const configured = Bun.spawnSync(["bash", "-ec", region], { env: { ...setup.env, CODEX_CONFIG: config, CATALOG: "", MODEL_CATALOG: loaded, CODEX_AUTH: "", CODEX_AUTH_FILE: "" } });
    expect(configured.exitCode).toBe(0);
    expect(Bun.TOML.parse(readFileSync(join(setup.dir, "config.toml"), "utf8")).model_catalog_json).toBe(Bun.TOML.parse(config).model_catalog_json);
  }
});

test("fetching credentials does not enable an existing model catalog", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "models.json"), '{"models":[]}');
  configApi(setup.dir, `printf '%s' '{"token":"file"}'\n`);
  expect(run("Fetch config files", setup, { AUTH_FILE: ".github/auth.json", CATALOG_FILE: "", CATALOG: "", CODEX_AUTH: "" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "auth.json"), "utf8"))).toEqual({ token: "file" });
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toBe("bot-id=12345\n");
});

test("a catalog path that neither the default branch nor this one has still fails", () => {
  const setup = fixture();
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  configApi(setup.dir, `
echo "$*" >> "$RUNNER_TEMP/requests"
echo 'gh: Not Found (HTTP 404)' >&2
exit 1
`);
  const branch = checkout({});
  const result = run("Fetch config files", setup, { CATALOG_FILE: ".github/codex-model.json" }, branch);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Failed to fetch repos/owner/repo/contents/.github/codex-model.json");
  expect(readFileSync(join(setup.dir, "requests"), "utf8").trim().split("\n").length).toBe(1);
  expect(existsSync(join(setup.dir, "models.json"))).toBe(false);
});

test("model catalog fetches retry server errors but fail fast on permission errors", () => {
  for (const status of [403, 503]) {
    const setup = fixture();
    executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
    configApi(setup.dir, `
echo "$*" >> "$RUNNER_TEMP/requests"
echo 'gh: HTTP ${status}' >&2
exit 1
`);
    expect(run("Fetch config files", setup, { CATALOG_FILE: ".github/codex-models.json" }).exitCode).toBe(1);
    expect(readFileSync(join(setup.dir, "requests"), "utf8").trim().split("\n").length).toBe(status === 503 ? 8 : 1);
    expect(existsSync(join(setup.dir, "models.json"))).toBe(false);
  }
});

test.each([
  ["install", 17, "install @openai/codex with Bun"],
  ["missing", 1, "find codex on PATH after installation"],
  ["version", 29, "run codex --version"],
] as const)("a silent Codex setup failure reaches the check (%s)", (mode, code, operation) => {
  const parent = mkdtempSync(join(tmpdir(), "review-parent-")); homes.push(parent);
  const parentPath = join(parent, "path"), ambientPath = process.env.GITHUB_PATH;
  writeFileSync(parentPath, "parent sentinel\n");
  // Exercise the same inherited Actions environment as an actual review job.
  const setup = (() => {
    try { process.env.GITHUB_PATH = parentPath; return fixture(); }
    finally {
      if (ambientPath === undefined) delete process.env.GITHUB_PATH;
      else process.env.GITHUB_PATH = ambientPath;
    }
  })();
  const script = `
    PATH=/no/tools
    git() { :; }; bash() { :; }; mkdir() { :; }; file() { :; }
    bun() { [ "$MODE" != install ] || { echo "$CODEX_VERSION" >&2; return 17; }; }
    if [ "$MODE" = version ]; then codex() { echo "$CODEX_VERSION"; return 29; }; fi
  `;
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script + step("Configure codex").run], { env: { ...setup.env, MODE: mode, CODEX_VERSION: "private-input" } });
  const summary = `Could not ${operation} (exit ${code}).`;
  expect(result.exitCode).toBe(code);
  expect(result.stderr.toString().trim()).toBe(`::error::${summary}`);
  expect(result.stdout.toString()).toBe("");
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toBe(`error=${summary}\n`);
  expect(readFileSync(parentPath, "utf8")).toBe("parent sentinel\n");
  if (mode === "missing") expect(readFileSync(join(setup.dir, "github-path"), "utf8")).toBe(join(setup.dir, "codex/node_modules/.bin") + "\n");
  else expect(existsSync(join(setup.dir, "github-path"))).toBe(false);
  executable(setup.dir, "gh", '#!/bin/sh\ncat > "$RUNNER_TEMP/closed.json"\n');
  const close = "Close check run on failure or cancellation";
  expect(step(close).env.CONFIGURE_ERROR).toBe(`\${{ steps.${step("Configure codex").id}.outputs.error }}`);
  expect(run(close, setup, { CONFIGURE_ERROR: summary }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "closed.json"), "utf8"))).toMatchObject({ conclusion: "neutral", output: { summary } });
});

test("only a failed review step can report the fixed login hint on the check", () => {
  const setup = fixture(), close = "Close check run on failure or cancellation";
  executable(setup.dir, "gh", '#!/bin/sh\ncat > "$RUNNER_TEMP/closed.json"\n');
  expect(step(close).env.REVIEW_OUTCOME).toBe(`\${{ steps.${step("Run codex review").id}.outcome }}`);
  writeFileSync(join(setup.dir, "codex-reauth"), "private-input");
  for (const REVIEW_OUTCOME of ["failure", "success", "skipped"]) {
    expect(run(close, setup, { REVIEW_OUTCOME }).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(setup.dir, "closed.json"), "utf8")).output.summary).toBe(REVIEW_OUTCOME === "failure"
      ? "Codex could not refresh the access token because the refresh token was already used. Sign in again and update the review credentials." : "Codex failed before posting a verdict.");
  }
});

test.each([false, true])("config files preserve the model's session identity and reach Codex (literal override: %s)", (override) => {
  const setup = fixture({});
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "git", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "codex", "#!/bin/sh\necho codex-cli\n");
  executable(setup.dir, "gh", `#!/bin/sh
if [ "$*" = 'api users/reviewer[bot] --jq .id' ]; then mkdir "$RUNNER_TEMP/identity" || exit 1; echo 12345; exit 0; fi
echo "$*" >> "$RUNNER_TEMP/requests"
[ "$OVERRIDE" != true ] || exit 1
case "$*" in
  'api repos/owner/repo/contents/.github/config.toml -H Accept: application/vnd.github.raw')
    if [ ! -f "$RUNNER_TEMP/attempt" ]; then
      touch "$RUNNER_TEMP/attempt"
      printf '%s' '{"message":"Service Unavailable"}'
      echo 'gh: HTTP 503' >&2
      exit 1
    fi
    printf 'model = "file-model"\\n' ;;
  'api repos/owner/repo/contents/.github/auth.json -H Accept: application/vnd.github.raw') printf '%s' '{"token":"file"}' ;;
  'api repos/owner/repo/contents/.github/models.json -H Accept: application/vnd.github.raw') printf '%s' '{"models":[]}' ;;
  *) exit 1 ;;
esac
`);
  const inputs = {
    CONFIG_FILE: ".github/config.toml", AUTH_FILE: ".github/auth.json", CATALOG_FILE: ".github/models.json",
    CODEX_CONFIG: override ? 'model = "literal-model"' : "", CODEX_AUTH: override ? '{"token":"literal"}' : "",
    CATALOG: override ? '{"models":[{"slug":"literal-model"}]}' : "", MODEL_CATALOG: ".github/models.json",
    CODEX_CONFIG_FILE: "", CODEX_AUTH_FILE: "", OVERRIDE: String(override), LANGFUSE_PUBLIC_KEY: "",
    GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main", AGENT: "true",
  };
  const emitted = () => Object.fromEntries(readFileSync(join(setup.dir, "github-env"), "utf8").trim().split("\n").map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  expect(run("Resolve the review target", setup, inputs).exitCode).toBe(0);
  expect(emitted().MODEL_NAME).toBe(override ? "literal-model" : "file-model");
  expect(run("Fetch config files", setup, { ...inputs, ...emitted() }).exitCode).toBe(0);
  expect(step("Configure codex").env.REVIEW_BOT_ID).toBe("${{ steps.catalog.outputs.bot-id }}");
  const REVIEW_BOT_ID = /^bot-id=(.*)$/m.exec(readFileSync(setup.env.GITHUB_OUTPUT, "utf8"))![1];
  expect(run("Configure codex", setup, { ...inputs, ...emitted(), REVIEW_BOT_ID }).exitCode).toBe(0);
  const home = emitted().CODEX_HOME;
  const config = Bun.TOML.parse(readFileSync(join(home, "config.toml"), "utf8"));
  expect(config.model).toBe(override ? "literal-model" : "file-model");
  expect(config.model_catalog_json).toBe(join(home, "models.json"));
  expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))).toEqual({ token: override ? "literal" : "file" });
  expect(JSON.parse(readFileSync(config.model_catalog_json as string, "utf8"))).toEqual({ models: override ? [{ slug: "literal-model" }] : [] });
  if (override) expect(existsSync(join(setup.dir, "requests"))).toBe(false);
});

test("separate discussions are opt-in, serialized with PR reviews, and never publish a verdict", () => {
  const action = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8"));
  const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/review.yml"), "utf8"));
  expect(action.inputs["separate-discussions"].default).toBe("false");
  expect(workflow.on.workflow_call.inputs["exclude-bots"]).toMatchObject({ type: "boolean", default: false });
  expect(workflow.jobs.agent.if).toContain("!inputs.exclude-bots || github.event.sender.type != 'Bot'");
  expect(workflow.jobs.agent.env.REVIEW_EXCLUDE_BOTS).toBe("${{ inputs.exclude-bots }}");
  expect(workflow.jobs.agent.env.REVIEW_SEPARATE_ISSUES).toBe("${{ inputs.separate-issues }}");
  expect(workflow.on.workflow_call.inputs["separate-discussions"]).toMatchObject({ type: "boolean", default: false });
  expect(workflow.jobs.agent.steps[0].with["separate-discussions"]).toBe("${{ inputs.separate-discussions }}");
  expect(workflow.jobs.agent.concurrency.group).not.toContain("discussion-");
  expect(step("Resolve the review target").env.SEPARATE_DISCUSSIONS).toBe("${{ inputs.separate-discussions }}");
  expect(step("Run codex review").env.DEFAULT_BRANCH).toBe("${{ github.event.repository.default_branch }}");
  expect(step("Run codex review").env.EXTRA_INSTRUCTIONS).toContain("env.AGENT != 'true'");
  for (const name of ["Open check run", "Publish check run", "Publish other commit verdicts", "Publish PR review", "Finish PR reactions", "Merge PR"]) {
    expect(step(name).if).toContain("env.AGENT != 'true'");
  }
});

test.each([
  ["issue_comment", "discussion-7"], ["pull_request_review", "discussion-7"], ["pull_request_review_comment", "discussion-7"],
  ["issue_comment", "issue-7"], ["issues", "issue-7"],
  ["issue_comment", "discussion-key-comments-7", "comments-7"], ["pull_request_review_comment", "discussion-key-inline-7", "inline-7"],
])("separate discussions route %s to %s and consume only the trigger", (event, key, sessionKey = "") => {
  const issue = key === "issue-7", draft = event === "pull_request_review_comment";
  const setup = fixture(issue ? { ...comment, issue: { number: 7 } } : event === "issue_comment" ? comment : { sender: writer, pull_request: { number: 7 } });
  executable(setup.dir, "curl", '#!/bin/sh\ntouch "$RUNNER_TEMP/subscribed"\nexit 1');
  executable(setup.dir, "gh", `#!/bin/sh
[ "$2" != repos/owner/repo/git/ref/heads/feature ] || { echo '{"object":{"sha":"old"}}'; exit 0; }
[ "$2" = repos/owner/repo/pulls/7 ] || exit 1
echo '{"number":7,"state":"${draft ? "open" : "closed"}","draft":${draft},"head":{"ref":"feature","sha":"old","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"},"user":{"login":"${draft ? setup.env.BOT_LOGIN : "writer"}"}}'`);
  const inputs = { GITHUB_EVENT_NAME: event, SESSION_KEY: sessionKey, PR_NUMBER: "", GITHUB_REF_NAME: "main", GITHUB_SHA: "main-sha", SEPARATE_DISCUSSIONS: "true", EVENTS_URL: "https://example.test/events" };
  const result = run("Resolve the review target", setup, inputs, root, 15000);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const env = Object.fromEntries(readFileSync(setup.env.GITHUB_ENV, "utf8").trimEnd().split("\n").map(line => line.split("=")));
  expect(env).toMatchObject({ AGENT: "true", REVIEW_SEPARATE_DISCUSSIONS: "true", EVENTS_URL: "", SESSION_KEY: key, ISSUE_NUMBER: issue ? "7" : "", HEAD_SHA: issue ? "main-sha" : "old" });
  expect(env.SKIP).not.toBe("true");
  if (!issue) expect(env).toMatchObject({ PR_NUMBER: "7", PR_STATE: draft ? "open" : "closed" });
  expect(run("Subscribe PR updates via SSE", setup, { ...inputs, ...env, ACTIVITY_ID: delivery, ACTIVITY_WRITER: "true" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "sse.jsonl"), "utf8")).toContain("id: " + delivery);
  expect(readFileSync(setup.env.GITHUB_ENV, "utf8")).not.toContain("SSE_PID=");
  expect(existsSync(join(setup.dir, "subscribed"))).toBe(false);
});

test("queued PR webhooks resolve the current head while retaining their original activity", () => {
  for (const kind of ["pull_request_target", "pull_request_review"]) {
    const setup = fixture({ action: "synchronize", sender: writer, pull_request: { number: 7, head: { sha: "old" } } });
    const fresh = { number: 7, head: { sha: "new", ref: "feature", repo: { full_name: "owner/repo" } }, base: { ref: "main" }, user: writer };
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  "api repos/owner/repo/pulls/7") printf '%s' '${JSON.stringify(fresh)}' ;;
  "api repos/owner/repo/git/ref/heads/feature") printf '%s' '{"object":{"sha":"new"}}' ;;
  *) exit 1 ;;
esac`);
    const before = readFileSync(join(setup.dir, "event.json"), "utf8");
    const separate = kind === "pull_request_target";
    expect(run("Resolve the review target", setup, { GITHUB_EVENT_NAME: kind, SEPARATE_DISCUSSIONS: String(separate), CODEX_CONFIG: 'model = "deepseek-flash"' }).exitCode).toBe(0);
    const env = readFileSync(setup.env.GITHUB_ENV, "utf8");
    expect(env.includes("REVIEW_SEPARATE_DISCUSSIONS=true")).toBe(separate);
    expect(env).not.toMatch(/AGENT=true|EVENTS_URL=/);
    expect(env).toContain("SESSION_KEY=pr-7\n");
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toContain("HEAD_SHA=new\n");
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toContain("MODEL_NAME=deepseek-flash\n");
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).not.toContain("SKIP=true");
    expect(readFileSync(join(setup.dir, "event.json"), "utf8")).toBe(before);
  }
});

test.each(["complete", "absent", "symlink", "wrong-path", "invalid-oid", "partial", "failed", "wrong-ref", "missing-ref", "fork"])("the review target uses one live branch query and falls back on incomplete responses (%s)", mode => {
  const tip = "a".repeat(40), ref = { name: "topic/x", prefix: "refs/heads/", target: { __typename: "Commit", oid: tip } };
  const pr = { number: 7, state: "OPEN", isDraft: true, author: { __typename: "Bot", login: "reviewer" }, baseRefName: "main", headRefName: ref.name, headRef: ref, headRepository: { nameWithOwner: "owner/repo" } };
  const setup = fixture(), headRef = mode === "wrong-ref" ? { ...ref, name: "other" } : mode === "missing-ref" ? null : ref;
  const pullRequest = { ...pr, headRef, headRepository: mode === "fork" ? { nameWithOwner: "fork/repo" } : pr.headRepository };
  const file = { type: "blob", mode: mode === "symlink" ? 40960 : 33188, path: mode === "wrong-path" ? "other" : "models.json", oid: mode === "invalid-oid" ? "HEAD:models.json" : "b".repeat(40) };
  const defaultBranchRef = mode === "absent" ? null : { name: "main", prefix: "refs/heads/", target: { __typename: "Commit", file } };
  const response = { data: { repository: { nameWithOwner: "owner/repo", pullRequest, defaultBranchRef } }, errors: mode === "partial" ? [{}] : undefined };
  executable(setup.dir, "gh", `#!/bin/sh
echo "$2" >> "$RUNNER_TEMP/reads"
case "$*" in
  "api graphql "*"number=7"*"catalog=models.json"*"defaultBranchRef "*"headRef {"*) echo '${JSON.stringify(response)}'; exit ${mode === "failed" ? 1 : 0} ;;
  "api repos/owner/repo/pulls/7") echo '{"number":7,"state":"open","head":{"ref":"feature","sha":"old","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"},"user":{"login":"writer"}}' ;;
  "api repos/owner/repo/git/ref/heads/feature") echo '{"object":{"sha":"new"}}' ;;
  *) exit 1 ;;
esac`);
  const result = run("Resolve the review target", setup, { CODEX_CONFIG: 'model = "deepseek-flash"', CATALOG_FILE: "models.json" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const env = readFileSync(setup.env.GITHUB_ENV, "utf8"), fast = ["complete", "absent", "symlink", "wrong-path", "invalid-oid"].includes(mode);
  const output = existsSync(setup.env.GITHUB_OUTPUT) ? readFileSync(setup.env.GITHUB_OUTPUT, "utf8") : "";
  expect(output).toBe(mode === "complete" ? `catalog-oid=${file.oid}\n` : "");
  expect(readFileSync(join(setup.dir, "reads"), "utf8").trim().split("\n")).toEqual(fast ? ["graphql"] : ["graphql", "repos/owner/repo/pulls/7", "repos/owner/repo/git/ref/heads/feature"]);
  expect(env).toContain(fast ? `HEAD_SHA=${tip}\nHEAD_BRANCH=topic/x\nBASE=main\nPR_AUTHOR=reviewer[bot]\n` : "HEAD_SHA=new\n");
  expect(env.includes("SKIP=true")).toBe(fast);
});

test("target resolution preserves JSON escapes in a closed PR with a multiline body", () => {
  const setup = fixture();
  executable(setup.dir, "gh", `#!/bin/sh
[ "$2" = repos/owner/repo/pulls/7 ] || exit 1
printf '%s' '{"number":7,"state":"closed","body":"first\\nsecond","head":{"ref":"deleted","sha":"old","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"},"user":{"login":"writer"}}'`);
  const result = run("Resolve the review target", setup, { BASHOPTS: "xpg_echo", CODEX_CONFIG: 'model = "deepseek-flash"' });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(setup.env.GITHUB_ENV, "utf8")).toContain("PR_STATE=closed\nHEAD_SHA=old\n");
});

test("target resolution follows the live branch ref while the PR API still reports the previous head", () => {
  const setup = fixture({ action: "synchronize", sender: writer, pull_request: { number: 7, head: { sha: "old" } } });
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  "api repos/owner/repo/pulls/7") printf '%s' '{"number":7,"state":"open","head":{"sha":"old","ref":"fix/{owner}#12%2F","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"},"user":{"login":"writer"}}' ;;
  "api repos/owner/repo/git/ref/heads/fix/%7Bowner%7D%2312%252F") printf '%s' '{"object":{"sha":"new"}}' ;;
  *) exit 1 ;;
esac`);
  expect(run("Resolve the review target", setup, { GITHUB_EVENT_NAME: "pull_request_target", CODEX_CONFIG: 'model = "deepseek-flash"' }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toContain("HEAD_SHA=new\n");
});

test("a dispatch names its target, and an issue stays in the issue session group", () => {
  const setup = fixture({});
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  "api repos/owner/repo/issues/9"*) printf '%s' false ;;
  "api repos/owner/repo/commits/main"*) printf '%s' 'basesha' ;;
  *) exit 1 ;;
esac`);
  const dispatch = (env: Record<string, string>) => run("Resolve the review target", setup, { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF_NAME: "feature", CODEX_CONFIG: 'model = "deepseek-flash"', SESSION_KEY: "", ...env });
  expect(dispatch({ DISPATCHED_ISSUE: "9" }).exitCode).toBe(0);
  const env = readFileSync(join(setup.dir, "github-env"), "utf8");
  expect(env).toContain("AGENT=true\nISSUE_NUMBER=9\n");
  expect(env).toContain("SESSION_KEY=issue-9\n");
  // The agent works on the default branch, whatever ref the dispatch ran on.
  expect(env).toContain("HEAD_SHA=basesha\nHEAD_BRANCH=main\nBASE=main\n");
  // Keep a valid issue response here so removing the two-target guard makes this fail.
  expect(dispatch({ DISPATCHED_PR: "7", DISPATCHED_ISSUE: "9" }).exitCode).not.toBe(0);
  // A pull request reaches its own group, so the issue input refuses one instead of forking the session.
  writeFileSync(join(setup.dir, "github-env"), "");
  executable(setup.dir, "gh", `#!/bin/sh\nprintf '%s' true`);
  expect(dispatch({ DISPATCHED_ISSUE: "9" }).exitCode).not.toBe(0);
  expect(readFileSync(join(setup.dir, "github-env"), "utf8")).not.toContain("AGENT=true");
});

test.each(["DISPATCHED_PR", "DISPATCHED_ISSUE"])("%s rejects noncanonical numbers before querying the API", (input) => {
  const setup = fixture({});
  executable(setup.dir, "gh", `#!/bin/sh\necho called >> "$RUNNER_TEMP/api-called"\nprintf '%s' '{"number":7,"head":{"sha":"head","ref":"feature","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"},"user":{"login":"writer"}}'`);
  for (const number of ["07", "0", "-7", "7 ", "7\n"]) {
    const result = run("Resolve the review target", setup, { GITHUB_EVENT_NAME: "workflow_dispatch", SESSION_KEY: "", DISPATCHED_PR: "", DISPATCHED_ISSUE: "", [input]: number });
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(join(setup.dir, "api-called"))).toBe(false);
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toBe("");
  }
});

test("identity and seeding follow the webhook event, not the workflow event", () => {
  for (const [event, expected] of [["pull_request_target", "pull_request"], ["pull_request_review", "pull_request_review"]]) {
    const setup = fixture({ action: "submitted", review: { id: 5, submitted_at: "now" }, pull_request: { number: 7, head: { sha: "head" } } });
    expect(gate(setup, { GITHUB_EVENT_NAME: event })).toContain(`EVENT_NAME=${expected}\n`);
  }
});

test("successive edits on an unchanged head get distinct activity ids", () => {
  const idFor = (body: string, updated: string) => {
    const setup = fixture({ action: "edited", sender: writer, number: 7, pull_request: { number: 7, title: "Title", body, updated_at: updated, head: { sha: "head" } } });
    return /ACTIVITY_ID=(.+)/.exec(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" }))![1];
  };
  expect(idFor("A", "T1")).not.toBe(idFor("B", "T2"));
  // Restoring earlier text is still a later edit, not the original activity.
  expect(idFor("A", "T3")).not.toBe(idFor("A", "T1"));
  expect(idFor("A", "T1")).toBe(idFor("A", "T1"));
});

test("a queued ready workflow recognizes a published live transition even after the PR returns to draft", () => {
  const setup = fixture(), path = (file: string) => join(setup.dir, file);
  const change = (action: string, second: number) => ({ action, sender: writer, pull_request: { number: 7, head: { sha: "head" }, draft: action === "converted_to_draft", updated_at: `2026-12-10T00:00:0${second}Z` } });
  const ready = change("ready_for_review", 1), draft = change("converted_to_draft", 2), again = change("ready_for_review", 3);
  const frame = (payload: object, id: string) => "data: " + JSON.stringify({ event: "pull_request", delivery: "webhook:" + id, body: JSON.stringify({ installation: { id: 1 }, ...payload }) }) + "\n\n";
  const inject = (frames: string) => {
    writeFileSync(path("sse.jsonl"), frames, { flag: "a" });
    const hook = Bun.spawnSync(["bash", join(root, "scripts/review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
    expect(hook.exitCode, hook.stderr.toString()).toBe(0);
    return JSON.parse(hook.stdout.toString()).reason.split("\n").slice(1, -1).map((line: string) => JSON.parse(line).action);
  };
  const queued = (payload: object, head = "head", runId = "12") => {
    writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify(payload));
    return gate(setup, { GITHUB_EVENT_NAME: "pull_request_target", HEAD_SHA: head, GITHUB_RUN_ID: runId });
  };
  const first = frame(ready, "first");
  expect(inject(first + frame(draft, "draft") + first)).toEqual(["ready_for_review", "converted_to_draft"]);
  expect(queued(ready)).not.toContain("SKIP=true");
  writeFileSync(path("published-head"), "head\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(queued(ready)).toContain("SKIP=true");
  expect(queued(ready, "next")).not.toContain("SKIP=true");
  expect(queued(again)).not.toContain("SKIP=true");
  expect(inject(frame(again, "again"))).toEqual(["ready_for_review"]);
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(queued(again)).toContain("SKIP=true");
  expect(queued(ready)).toContain("SKIP=true");
  // A workflow can be the only witness to an intervening change, even without a timestamp.
  const undated = { ...draft, pull_request: { number: 7, draft: true } };
  const id = /ACTIVITY_ID=(.+)/.exec(queued(undated, "head", "13"))![1];
  writeFileSync(path("injected-deliveries.log"), id + "\n", { flag: "a" });
  expect(run("Checkpoint published review", setup, { ACTIVITY_ID: id }).exitCode).toBe(0);
  expect(queued(undated, "head", "13")).toContain("SKIP=true");
  expect(queued(again, "head", "14")).not.toContain("SKIP=true");
});

test("a synchronize retry requires a published checkpoint, including for older caches", () => {
  const setup = fixture({ action: "synchronize", pull_request: { number: 7, head: { sha: "old" } } });
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).toContain("SKIP=true");
});

test("a synchronize for the reviewed live head skips even while the PR API still reports the prior head", () => {
  const setup = fixture({ action: "synchronize", sender: writer, pull_request: { number: 7, head: { sha: "old" } } });
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  "api repos/owner/repo/pulls/7") printf '%s' '{"number":7,"state":"open","head":{"sha":"old","ref":"feature","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"},"user":{"login":"writer"}}' ;;
  "api repos/owner/repo/git/ref/heads/feature") printf '%s' '{"object":{"sha":"reviewed"}}' ;;
  *) exit 1 ;;
esac`);
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "reviewed\n");
  expect(run("Resolve the review target", setup, { GITHUB_EVENT_NAME: "pull_request_target", CODEX_CONFIG: 'model = "deepseek-flash"' }).exitCode).toBe(0);
  const resolved = /^HEAD_SHA=(.*)$/m.exec(readFileSync(join(setup.dir, "github-env"), "utf8"))![1];
  expect(resolved).toBe("reviewed");
  expect(gate(setup, { HEAD_SHA: resolved, GITHUB_EVENT_NAME: "pull_request_target" })).toContain("SKIP=true");
});

test("every publication precedes checkpointing and snapshot upload, while merge waits follow it", () => {
  const index = (name: string) => steps.indexOf(step(name));
  const checkpoint = index("Checkpoint published review"), save = index("Save codex session");
  for (const name of ["Publish check run", "Publish other commit verdicts", "Publish PR review", "Finish PR reactions", "Write review summary"]) expect(index(name)).toBeLessThan(checkpoint);
  expect(checkpoint).toBeLessThan(save);
  expect(save).toBeLessThan(index("Merge PR"));
  expect(step("Publish PR review").env.REVIEW_ACTIONS_TOKEN).toBe("${{ github.token }}");
  expect(step("Checkpoint published review").if).not.toMatch(/always\(|failure\(/);
  expect(step("Save codex session").if).not.toMatch(/always\(|failure\(/);
  expect(step("Save codex session")["continue-on-error"]).toBe(true);
  expect(step("Save the session snapshot to its ref")["continue-on-error"]).toBe(true);
  const restored = step("Restore the session snapshot from its ref");
  const subscribe = index("Subscribe PR updates via SSE");
  expect(index("Identify and authorize the triggering activity")).toBeLessThan(subscribe);
  expect(subscribe).toBeLessThan(index("Find the session snapshot ref"));
  expect(index("Restore the session snapshot from its ref")).toBeLessThan(index("Skip activity another review already handled"));
  expect(step("Save the session snapshot to its ref").env.SESSION_REF_BASE).toBe(`\${{ steps.${restored.id}.outputs.commit }}`);
  expect(step("Save the session snapshot to its ref").env.SESSION_REF_PREFIXES).toBe(`\${{ steps.${restored.id}.outputs.prefixes }}`);
  expect(index("Restore the session snapshot from its ref")).toBeLessThan(index("Run codex review"));
  expect(index("Restore the session to fork from its ref")).toBeLessThan(index("Run codex review"));
  expect(restored["continue-on-error"]).not.toBe(true);
  expect(step("Restore the session to fork from its ref")["continue-on-error"]).toBe(true);
  expect(index("Checkpoint published review")).toBeLessThan(index("Save the session snapshot to its ref"));
  expect(index("Save the session snapshot to its ref")).toBeLessThan(index("Mark forked PRs ready"));
  expect(index("Mark forked PRs ready")).toBeLessThan(index("Merge PR"));
  expect(step("Drop older session snapshots").if).toBe("steps.app-token.outputs.skip != 'true' && (steps.storage.outputs.type == 'workflow-artifacts' && steps.save-session.outputs.artifact-id)");
  // A failed publication skips the snapshot, but earlier saved drafts can still be released.
  expect(step("Mark forked PRs ready").if).toBe("steps.app-token.outputs.skip != 'true' && (always() && inputs.override-instructions == '')");
});

test("Git snapshot objects and encryption settings stay in storage steps, outside the agent environment", () => {
  const transfers = ["Restore the session snapshot from its ref", "Restore the session to fork from its ref", "Save the session snapshot to its ref"];
  for (const name of transfers) {
    expect(step(name).env.SESSION_REF_CACHE).toBe("${{ steps.ref-snapshot.outputs.cache }}");
    expect(step(name).env.BROKER).toBe("${{ inputs.broker }}");
    expect(step(name).env.ENCRYPT_SNAPSHOTS).toBe("${{ steps.storage.outputs.encryption }}");
  }
  const gitSteps = [...transfers, "Find the session snapshot ref", "Find the session to fork in refs"];
  expect(step("Find the session to fork in refs").env.SESSION_REF_CACHE).toBe("${{ steps.ref-snapshot.outputs.cache }}");
  for (const entry of steps) {
    if (!gitSteps.includes(entry.name)) expect(Object.keys(entry.env ?? {}).some(key => key.startsWith("SESSION_REF_"))).toBe(false);
    // Step exports are the only way these storage settings could reach a later Codex process.
    for (const line of (entry.run ?? "").split("\n")) {
      if (line.includes("$GITHUB_ENV")) expect(line).not.toMatch(/SESSION_REF_|ENCRYPT_SNAPSHOTS|SNAPSHOT_KEY/);
    }
  }
  for (const name of ["SESSION_REF_CACHE", "SESSION_REF_PREFIX", "SESSION_REF_BASE", "SESSION_REF_PREFIXES", "BROKER", "ENCRYPT_SNAPSHOTS"]) {
    expect(step("Run codex review").env[name]).toBeUndefined();
  }
});

test.each([
  ["true", "public", true],
  ["true", "unavailable", true],
  ["false", "private", true],
  ["false", "public", false],
  ["false", "unavailable", false],
])("Git saves recheck private visibility only for plaintext (encryption: %s, visibility: %s)", (encryption, visibility, saved) => {
  const setup = fixture();
  // Neither read can finish first in a serial implementation.
  executable(setup.dir, "gh", `#!/bin/bash
echo checked >> "$RUNNER_TEMP/visibility-check"
for i in {1..100}; do [ -e "$RUNNER_TEMP/lookup" ] && break; sleep 0.01; done
[ -e "$RUNNER_TEMP/lookup" ] || exit 1
[ "$SESSION_TEST_VISIBILITY" != unavailable ] || exit 1
printf '%s\\n' "$SESSION_TEST_VISIBILITY"
`);
  executable(setup.dir, "git", `#!/bin/bash
case " $* " in
  *" ls-remote --get-url "*|*" remote get-url "*) echo https://github.com/owner/repo.git ;;
  *" ls-remote "*)
    touch "$RUNNER_TEMP/lookup"
    if [ "$ENCRYPT_SNAPSHOTS" = false ]; then
      for i in {1..100}; do [ -e "$RUNNER_TEMP/visibility-check" ] && break; sleep 0.01; done
      [ -e "$RUNNER_TEMP/visibility-check" ] || exit 1
    fi ;;
  *" push "*) touch "$RUNNER_TEMP/saved" ;;
  *) exec "$REAL_GIT" "$@" ;;
esac
`);
  executable(setup.dir, "bun", `#!/bin/sh
[ "$SESSION_REF_CACHE" = "$RUNNER_TEMP/session-ref-cache" ] || exit 1
[ "$SESSION_REF_BASE" = restored-commit ] || exit 1
[ "$BROKER" = https://broker.example ] || exit 1
touch "$RUNNER_TEMP/staged" tree/manifest.json
`);
  const result = run("Save the session snapshot to its ref", setup, {
    REAL_GIT: Bun.which("git")!, SESSION_REF_PREFIX: "sessions", ENCRYPT_SNAPSHOTS: encryption as string, SESSION_TEST_VISIBILITY: visibility as string,
    SESSION_REF_CACHE: join(setup.dir, "session-ref-cache"), SESSION_REF_BASE: "restored-commit", BROKER: "https://broker.example",
  }, root, 10_000);
  expect(result.exitCode).toBe(saved ? 0 : 1);
  if (!saved) expect(result.stderr.toString()).toContain("verified private repository");
  expect(existsSync(join(setup.dir, "lookup"))).toBe(true);
  expect(existsSync(join(setup.dir, "staged"))).toBe(saved);
  expect(existsSync(join(setup.dir, "saved"))).toBe(saved);
  expect(existsSync(join(setup.dir, "visibility-check"))).toBe(encryption === "false");
  expect(readFileSync(setup.env.GITHUB_ENV, "utf8")).toBe("");
}, 15_000);

test("final cache cleanup also runs after failure or skip and preserves the agent's session files", () => {
  const setup = fixture(), callerDir = join(setup.dir, "session-ref-cache");
  mkdirSync(callerDir);
  writeFileSync(join(callerDir, "caller-file"), "keep");
  expect(run("Drop the session ref cache", setup, { CACHE_DIR: "" }).exitCode).toBe(0);
  expect(readFileSync(join(callerDir, "caller-file"), "utf8")).toBe("keep");

  const scripts = join(setup.dir, "scripts");
  mkdirSync(scripts);
  executable(scripts, "session-ref.sh", '#!/bin/sh\n[ "$*" = "find pr-7" ] && [ "cache=$SESSION_REF_CACHE" = "$(cat "$GITHUB_OUTPUT")" ]\n');
  expect(run("Find the session snapshot ref", setup, { GITHUB_ACTION_PATH: setup.dir }).exitCode).toBe(0);
  const cache = readFileSync(setup.env.GITHUB_OUTPUT, "utf8").trim().match(/^cache=(.+)$/)![1];
  expect(dirname(cache)).toBe(setup.dir);
  mkdirSync(join(cache, "objects"));
  writeFileSync(join(cache, "objects", "blob"), "Git storage object");
  writeFileSync(join(setup.dir, "sessions", "thread.jsonl"), '{"tool_output":"complete"}\n');
  const cleanup = step("Drop the session ref cache");
  expect(cleanup.if).toBe("always()");
  expect(cleanup.env.CACHE_DIR).toBe("${{ steps.ref-snapshot.outputs.cache }}");
  expect(steps.indexOf(cleanup)).toBe(steps.length - 1);
  expect(run("Drop the session ref cache", setup, { SKIP: "true", CODEX_HOME: "", CACHE_DIR: cache }).exitCode).toBe(0);
  expect(existsSync(cache)).toBe(false);
  expect(readFileSync(join(setup.dir, "sessions", "thread.jsonl"), "utf8")).toBe('{"tool_output":"complete"}\n');
  expect(run("Drop the session ref cache", setup, { CACHE_DIR: cache }).exitCode).toBe(0);
  expect(readFileSync(join(callerDir, "caller-file"), "utf8")).toBe("keep");
});

function sessionSnapshots() {
  const setup = fixture(), artifacts = join(setup.dir, "artifacts.json"), output = join(setup.dir, "github-output");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!${process.execPath}
const [command, endpoint, ...args] = process.argv.slice(2);
if (endpoint.includes("collaborators")) { console.log("write"); process.exit(0); }
const path = process.env.RUNNER_TEMP + "/artifacts.json", artifacts = await Bun.file(path).json();
if (command !== "api" || process.env.GH_TOKEN !== "token" || !endpoint.startsWith("repos/owner/repo/actions/artifacts")) process.exit(1);
if (args.includes("GET")) {
  const name = args.find(arg => arg.startsWith("name=")).slice(5);
  if (process.env.FAIL_LIST === name) process.exit(1);
  if (process.env.MISS_ONCE === name && !await Bun.file(path + name).exists()) {
    await Bun.write(path + name, "");
    console.log('{"artifacts":[]}');
    process.exit(0);
  }
  if (process.env.SYNC_SLOTS) {
    const peer = name.endsWith("-next") ? name.slice(0, -5) : name + "-next";
    await Bun.write(path + name, "");
    const started = Bun.file(path + peer);
    for (let i = 0; i < 100 && !await started.exists(); i++) await Bun.sleep(10);
    if (!await started.exists()) process.exit(1);
  }
  console.log(JSON.stringify({ artifacts: artifacts.filter(artifact => artifact.name === name) }));
} else {
  const id = Number(endpoint.split("/").at(-1)), found = artifacts.find(artifact => artifact.id === id);
  if (!found) process.exit(1);
  if (args.includes("DELETE")) process.exit(1);
  console.log(JSON.stringify(found));
}
`);
  executable(setup.dir, "curl", `#!${process.execPath}
const args = process.argv.slice(2), url = args.at(-1);
if (url === "https://oidc?test=1&audience=https://broker") { console.log('{"value":"oidc"}'); process.exit(0); }
if (url !== "https://broker/prune-snapshots" || !args.includes("Authorization: Bearer oidc")) process.exit(1);
const { saved, older } = await Bun.stdin.json(), path = process.env.RUNNER_TEMP + "/artifacts.json", artifacts = await Bun.file(path).json();
if (!artifacts.some(artifact => artifact.id === saved) || older.includes(saved)) process.exit(1);
await Bun.write(path, JSON.stringify(artifacts.filter(artifact => !older.includes(artifact.id))));
`);
  writeFileSync(artifacts, "[]");
  const lookup = (runId: string, extraEnv: Record<string, string> = {}) => {
    writeFileSync(output, "");
    expect(run("Find codex session snapshot", setup, { GH_TOKEN: "token", GITHUB_RUN_ID: runId, ...extraEnv }).exitCode).toBe(0);
    return Object.fromEntries(readFileSync(output, "utf8").trimEnd().split("\n").map(line => line.split("=")));
  };
  const cleanup = (id: number, extraEnv: Record<string, string> = {}) => run("Drop older session snapshots", setup, {
    GH_TOKEN: "token", SNAPSHOT_ID: String(id), BROKER: "https://broker", ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc?test=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner", ...extraEnv,
  });
  const artifact = (id: number, name: string, runId: number, second: number, repo = 23, expired = false) =>
    ({ id, name, expired, created_at: `2026-11-13T00:00:${String(second).padStart(2, "0")}Z`, workflow_run: { id: runId, head_repository_id: repo } });
  return { setup, lookup, cleanup, artifact,
    write: (entries: ReturnType<typeof artifact>[]) => writeFileSync(artifacts, JSON.stringify(entries)),
    read: () => JSON.parse(readFileSync(artifacts, "utf8")) };
}

test("main → merge ref → main restores the latest complete snapshot before deduplication", () => {
  const { setup, lookup, cleanup, artifact, write, read } = sessionSnapshots();
  const restore = "Restore codex session";
  // The upload carries the session files in a single archive.
  expect(step("Save codex session").with.path).toBe("${{ runner.temp }}/snapshot.bin");
  expect(step("Archive codex session").run).toContain("scripts/snapshot.sh");
  expect(steps.indexOf(step("Archive codex session"))).toBeLessThan(steps.indexOf(step("Save codex session")));
  // Extracting the archive needs Bun, so its install moves ahead of the first restore.
  expect(steps.indexOf(step("Reuse the runner's Bun"))).toBeLessThan(steps.indexOf(step(restore)));
  expect(steps.indexOf(step(restore))).toBeLessThan(steps.indexOf(step("Extract codex session")));
  expect(steps.indexOf(step("Extract codex session"))).toBeLessThan(steps.indexOf(step("Skip activity another review already handled")));
  expect(step(restore).with["artifact-ids"]).toBe("${{ steps.snapshot.outputs.id }}");
  expect(step("Restore legacy session cache").if).toContain("!steps.snapshot.outputs.id");
  expect(steps.indexOf(step(restore))).toBeLessThan(steps.indexOf(step("Skip activity another review already handled")));
  const main = { GITHUB_REF: "refs/heads/main" }, merge = { GITHUB_REF: "refs/pull/7/merge" };
  const first = lookup("10", main);
  expect(first.id).toBe("");
  expect(run("Find codex session snapshot", setup, { GH_TOKEN: "token", FAIL_LIST: first.name }).exitCode).not.toBe(0);
  const initial = artifact(20, first.name, 10, 10), orphan = artifact(19, first.name + "-next", 9, 9), review = artifact(11, first.name, 11, 11);
  const other = artifact(12, first.name + "-other", 12, 10), fork = artifact(13, first.name, 13, 10, 24), expired = artifact(14, first.name, 14, 10, 23, true);
  write([initial, orphan, other]);
  expect(lookup("11", merge)).toEqual({ id: "20", "run-id": "10", name: first.name });
  expect(cleanup(11).exitCode).not.toBe(0);
  expect(read()).toEqual([initial, orphan, other]);
  write([initial, orphan, review, other, fork, expired]);
  expect(cleanup(11, { FAIL_LIST: first.name + "-next" }).exitCode).not.toBe(0);
  expect(read()).toEqual([initial, orphan, review, other, fork, expired]);
  expect(cleanup(11).exitCode).toBe(0);
  expect(read()).toEqual([review, other, fork, expired]);
  expect(lookup("12", main)).toEqual({ id: "11", "run-id": "11", name: first.name });
  expect(lookup("12", { ...main, SESSION_KEY: "pr-8" }).id).toBe("");
  expect(lookup("12", { ...main, MODEL_NAME: "another-model" }).id).toBe("");

  // Emulate the download of the selected snapshot into a fresh runner home.
  writeFileSync(join(setup.dir, "last-thread-id"), "shared-thread\n");
  writeFileSync(join(setup.dir, "check-runs.jsonl"), '{"sha":"head"}\n');
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), JSON.stringify([delivery]));
  expect(gate(setup, main)).toContain("SKIP=true");
});

test("both slots start together, with legacy names queried only on a miss", () => {
  const { lookup, artifact, write } = sessionSnapshots();
  const primary = lookup("10").name, legacy = primary.replace(/^agent-session-/, "code-review-session-");
  const previous = artifact(11, legacy + "-next", 9, 11);
  write([previous]);
  expect(lookup("10", { SYNC_SLOTS: "1" }).id).toBe("11");
  write([previous, artifact(12, primary, 10, 10)]);
  expect(lookup("11", { FAIL_LIST: legacy }).id).toBe("12");
});

test("attempts 2 and 3 alternate slots and keep the last snapshot until its replacement is visible", () => {
  const { lookup, cleanup, artifact, write, read } = sessionSnapshots();
  const runId = "10", primary = lookup(runId).name, alternate = primary + "-next";
  const first = artifact(20, primary, 10, 10), second = artifact(19, alternate, 10, 11), third = artifact(18, primary, 10, 12);
  expect(step("Save codex session").with).toMatchObject({ name: "${{ steps.snapshot.outputs.name }}", overwrite: true });
  write([first]);
  expect(lookup(runId, { GITHUB_RUN_ATTEMPT: "2" })).toEqual({ id: "20", "run-id": runId, name: alternate });
  expect(cleanup(second.id).exitCode).not.toBe(0);
  expect(read()).toEqual([first]);
  write([first, second]);
  expect(cleanup(second.id).exitCode).toBe(0);
  expect(read()).toEqual([second]);
  expect(lookup(runId, { GITHUB_RUN_ATTEMPT: "3" })).toEqual({ id: "19", "run-id": runId, name: primary });
  expect(cleanup(third.id).exitCode).not.toBe(0);
  expect(read()).toEqual([second]);
  write([second, third]);
  expect(cleanup(third.id).exitCode).toBe(0);
  expect(read()).toEqual([third]);
  expect(lookup("11").id).toBe("18");
});

test("a fork ref that reports a commit but cannot be restored is treated as missing", () => {
  const find = step("Find the session to fork");
  expect(find.if).toContain("!steps.verify-fork-ref.outputs.restored");
  expect(find.if).not.toContain("!steps.fork-ref-snapshot.outputs.commit");

  const { setup } = sessionSnapshots(), fork = join(setup.dir, "fork");
  // A failed copy out of ref staging can leave a directory that run-review.sh prefers over the legacy cache.
  mkdirSync(fork);
  writeFileSync(join(fork, "last-thread-id"), "partial-ref");
  expect(run(find.name, setup, { GH_TOKEN: "token", FORK_KEY: "pr-6" }).exitCode).toBe(0);
  expect(existsSync(fork)).toBe(false);
});

test("a fork rechecks an empty listing when the opener switches slots between reads", () => {
  const { setup, lookup, artifact, write } = sessionSnapshots();
  const primary = lookup("10", { SESSION_KEY: "pr-6" }).name;
  for (const name of [primary, primary + "-next"]) {
    write([artifact(21, name, 10, 11)]);
    writeFileSync(setup.env.GITHUB_OUTPUT, "");
    expect(run("Find the session to fork", setup, { GH_TOKEN: "token", FORK_KEY: "pr-6", MISS_ONCE: name }).exitCode).toBe(0);
    expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toContain("id=21\nrun-id=10\n");
  }
});

test("a fork retries the download only after the opener prunes its selected snapshot", () => {
  const { setup, lookup, cleanup, artifact, write, read } = sessionSnapshots();
  const find = "Find a replacement session to fork", restore = "Restore the replacement session to fork";
  const source = { SESSION_KEY: "pr-6" };
  const name = lookup("10", source).name;
  const old = artifact(20, name, 10, 10), next = artifact(19, name + "-next", 11, 11);
  const output = join(setup.dir, "github-output");
  expect(step("Restore the session to fork")["continue-on-error"]).toBe(true);
  expect(step(find).if).toBe("steps.app-token.outputs.skip != 'true' && (steps.restore-fork.outcome == 'failure')");
  expect(step(restore).with).toMatchObject({
    "artifact-ids": "${{ steps.fork-replacement.outputs.id }}", "run-id": "${{ steps.fork-replacement.outputs.run-id }}",
    path: "${{ env.CODEX_HOME }}/fork",
  });
  expect(step("Extract the session to fork").if).toContain("steps.restore-fork-replacement.outcome == 'success'");
  write([old]);
  expect(lookup("12", source).id).toBe("20");
  const retry = () => {
    writeFileSync(output, "");
    return run(find, setup, { GH_TOKEN: "token", FORK_KEY: "pr-6", REPLACE_SNAPSHOT_ID: "20" });
  };
  expect(retry().exitCode).not.toBe(0);
  write([old, next]);
  expect(retry().exitCode).not.toBe(0);
  expect(read()).toEqual([old, next]);
  expect(cleanup(next.id, source).exitCode).toBe(0);
  expect(read()).toEqual([next]);
  mkdirSync(join(setup.dir, "fork"));
  expect(retry().exitCode).toBe(0);
  expect(readFileSync(output, "utf8")).toContain("id=19\nrun-id=11\n");
  expect(existsSync(join(setup.dir, "fork"))).toBe(false);
});

test("a child only forks a downloaded session after it unpacks", () => {
  const setup = fixture(), decrypt = step("Extract the session to fork");
  const output = join(setup.dir, "github-output"), fork = join(setup.dir, "fork");
  const key = step("Run codex review").env.FORK_KEY;
  expect(key).toBe(`\${{ ((steps.${decrypt.id}.outputs.restored == 'true' || steps.verify-fork.outputs.restored == 'true' || steps.verify-fork-ref.outputs.restored == 'true') && steps.check.outputs.fork-key) || '' }}`);
  writeFileSync(output, "");
  mkdirSync(fork);
  writeFileSync(join(fork, "snapshot.bin"), "unreadable archive");
  expect(run(decrypt.name, setup).exitCode).toBe(0);
  expect(existsSync(fork)).toBe(false);
  expect(readFileSync(output, "utf8")).toBe("");
  mkdirSync(fork);
  writeFileSync(join(fork, "check-runs.jsonl"), "");
  expect(run(decrypt.name, setup).exitCode).toBe(0);
  expect(existsSync(fork)).toBe(false);
  expect(readFileSync(output, "utf8")).toBe("");
  mkdirSync(join(fork, "sessions"), { recursive: true });
  writeFileSync(join(fork, "last-thread-id"), "legacy-thread");
  expect(run(decrypt.name, setup).exitCode).toBe(0);
  expect(readFileSync(output, "utf8")).toBe("restored=true\n");
});

test("a cached session without a conversation does not become a fork", () => {
  const setup = fixture(), verify = step("Verify the legacy session to fork");
  const source = "ref-$release";
  const output = join(setup.dir, "github-output"), fork = join(setup.dir, "code-review-homes/owner/repo", source);
  expect(verify.env?.FORK_KEY).toBe("${{ steps.check.outputs.fork-key }}");
  const runVerify = () => {
    writeFileSync(output, "");
    return run(verify.name, setup, { FORK_KEY: source, release: "v1" });
  };
  // A covered-push save left only the check history, and `cp -R` would fail the child review on it.
  mkdirSync(fork, { recursive: true });
  writeFileSync(join(fork, "check-runs.jsonl"), "");
  writeFileSync(join(fork, "config.toml"), "profile = 'review'");
  expect(runVerify().exitCode).toBe(0);
  expect(readFileSync(output, "utf8")).toBe("");
  expect(readFileSync(join(fork, "config.toml"), "utf8")).toBe("profile = 'review'");

  mkdirSync(join(fork, "sessions"), { recursive: true });
  writeFileSync(join(fork, "last-thread-id"), "thread-1\n");
  expect(runVerify().exitCode).toBe(0);
  expect(readFileSync(output, "utf8")).toBe("restored=true\n");
  expect(existsSync(join(fork, "sessions"))).toBe(true);
});

test("hook receipts survive publication and restore from the cached JSON format", () => {
  const setup = fixture();
  executable(setup.dir, "gh", "#!/bin/sh\nprintf 'write\\n'\n");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), JSON.stringify(["cached-event"]));
  const frame = (id: string, body: string) => `data: ${JSON.stringify({ event: "issue_comment", delivery: id, writer: true, body: JSON.stringify({ ...comment, comment: { body } }) })}\n\n`;
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("cached-event", "already handled") + frame(delivery, "fresh activity"));
  const review = step("Run codex review").run;
  const restore = review.slice(review.indexOf("# Seed the hook receipts"), review.indexOf("MERGE_CONTEXT="));
  const initialize = () => Bun.spawnSync(["bash", "-ec", restore], { env: setup.env });
  expect(initialize().exitCode).toBe(0);
  const hook = () => Bun.spawnSync(["bash", join(root, "scripts/review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
  const output = hook();
  expect(output.exitCode).toBe(0);
  expect(output.stdout.toString()).not.toContain("already handled");
  expect(output.stdout.toString()).toContain("fresh activity");
  // Parallel rounds may append duplicate receipts; the cache retains distinct deliveries.
  const receipts = join(setup.dir, "injected-deliveries.log");
  writeFileSync(receipts, readFileSync(receipts, "utf8") + delivery + "\n");
  writeFileSync(join(setup.dir, "published-head"), "head\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "utf8"))).toEqual(["cached-event", delivery]);
  expect(gate(setup)).toContain("SKIP=true");
  rmSync(receipts);
  expect(initialize().exitCode).toBe(0);
  expect(hook().stdout.toString()).toBe("");
});

test("live activity and queued workflows agree across delivery IDs and an artifact round trip", () => {
  const setup = fixture(), path = (file: string) => join(setup.dir, file);
  executable(setup.dir, "gh", "#!/bin/sh\necho write\n");
  const updated_at = "2026-12-10T00:00:00Z", pull_request = { number: 7, head: { sha: "head" }, updated_at };
  const edit = { action: "edited", pull_request, changes: { body: { from: "previous" } } };
  const events = [
    ["pull_request", { ...edit, pull_request: { ...pull_request, body: "x".repeat(2000) + "A" } }],
    ["pull_request_review", { action: "submitted", pull_request, review: { id: 5, submitted_at: updated_at, body: "original review" } }],
    ["pull_request_review", { ...edit, review: { id: 5, submitted_at: updated_at, body: "review" } }],
    ["pull_request_review_comment", { ...edit, comment: { id: 5, updated_at, body: "inline" } }],
    ["issue_comment", { ...comment, action: "deleted" }],
    ["status", { id: 5, state: "success", sha: "head" }],
    ["workflow_run", { action: "completed", workflow_run: { id: 5, head_sha: "head", run_attempt: 2 } }],
    ["deployment_status", { action: "created", deployment: { sha: "head" }, deployment_status: { id: 5, state: "success" } }],
  ] as const;
  const frames = (prefix: string) => events.map(([event, data], i) => "data: " + JSON.stringify({
    event, delivery: prefix + i, writer: true, body: JSON.stringify({ sender: writer, ...data }),
  }) + "\n\n").join("");
  writeFileSync(path("sse.jsonl"), frames("webhook:") + frames("replay:"));
  const hook = Bun.spawnSync(["bash", join(root, "scripts/review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
  expect(hook.exitCode, hook.stderr.toString()).toBe(0);
  expect(JSON.parse(hook.stdout.toString()).reason.split("\n").slice(1, -1).map((line: string) => JSON.parse(line).event)).toEqual(events.map(([event]) => event));
  expect(hook.stdout.toString()).not.toContain("previous");
  writeFileSync(path("published-head"), "head\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(run("Archive codex session", setup, { ENCRYPT_SNAPSHOTS: "false" }).exitCode).toBe(0);
  rmSync(path("sessions"), { recursive: true });
  expect(run("Extract codex session", setup, { ENCRYPT_SNAPSHOTS: "false" }).exitCode).toBe(0);
  for (const [event, data] of events) {
    writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({ ...data, sender: writer }, null, 2));
    const env = { GITHUB_EVENT_NAME: event === "pull_request" ? "pull_request_target" : event, FORCE_COLOR: "1" };
    expect(gate(setup, env), event).toContain("SKIP=true");
    expect(gate(setup, { ...env, HEAD_SHA: "new" }), event).not.toContain("SKIP=true");
  }
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({ ...edit, sender: writer, pull_request: { ...pull_request, body: "x".repeat(2000) + "B" } }));
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).not.toContain("SKIP=true");
});

test("the checkpoint keeps the trigger among the last 200 distinct receipts", () => {
  const setup = fixture(), ids = Array.from({ length: 200 }, (_, i) => String(i));
  writeFileSync(join(setup.dir, "injected-deliveries.log"), [delivery, ...ids, ids[1], ""].join("\n"));
  expect(run("Checkpoint published review", setup, { AGENT: "true", PR_NUMBER: "", ACTIVITY_ID: delivery }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "utf8"))).toEqual([delivery, ...ids.slice(2), ids[1]]);
});

test("consumed issue comments do not restart the agent after the default branch moves", () => {
  const setup = fixture();
  const env = { AGENT: "true", PR_NUMBER: "", ISSUE_NUMBER: "7" };
  const receipts = join(setup.dir, "sessions/.github-deliveries.json"), path = join(setup.dir, "event.json");
  const event = { ...comment, issue: { number: 7 } };
  executable(setup.dir, "gh", "#!/bin/sh\necho write\n");
  writeFileSync(path, JSON.stringify(event));
  writeFileSync(receipts, JSON.stringify([delivery]));
  expect(gate(setup, env)).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  expect(gate(setup, { ...env, HEAD_SHA: "new" })).toContain("SKIP=true");
  writeFileSync(path, JSON.stringify({ ...event, comment: { id: 2 } }));
  expect(gate(setup, env)).not.toContain("SKIP=true");

  writeFileSync(path, JSON.stringify({ ...event, action: "edited", comment: { id: 1, updated_at: "2026-12-10T00:00:00Z", body: "Edited" } }));
  const edited = gate(setup, env).match(/ACTIVITY_ID=(.+)/)![1];
  writeFileSync(receipts, JSON.stringify([edited]));
  expect(gate(setup, env)).toContain("SKIP=true");
});

for (const failed of ["Publish check run", "Publish other commit verdicts", "Publish PR review", ""]) {
  test(`publication ${failed ? `failure in ${failed} stays replayable` : "success checkpoints consumed activity"}`, () => {
    const setup = fixture();
    const path = (file: string) => join(setup.dir, file);
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in *'pulls/7 --jq .state'*) printf 'open head\\n'; exit 0 ;; *) if [ "$FAIL_STAGE" = "$STAGE" ] && [ -n "$STAGE" ]; then exit 1; fi ;; esac
case "$*" in
  *collaborators*) printf 'write\\n' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews?'*|*'/files?'*) printf '[]\\n' ;;
  *'check-runs?check_name=code-review'*) printf '{"check_runs":[]}\\n' ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
    writeFileSync(path("review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }, { sha: "child", conclusion: "success" }], annotations: [] }));
    writeFileSync(path("injected-deliveries.log"), delivery + "\n");
    let completed = true;
    for (const stage of ["Publish check run", "Publish other commit verdicts", "Publish PR review"]) {
      const result = run(stage, setup, { STAGE: stage, FAIL_STAGE: failed });
      if (result.exitCode !== 0) { expect(stage).toBe(failed); completed = false; break; }
    }
    if (completed) expect(run("Checkpoint published review", setup).exitCode).toBe(0);
    expect(completed).toBe(!failed);
    expect(existsSync(path("sessions/.github-deliveries.json"))).toBe(!failed);
    expect(gate(setup).includes("SKIP=true")).toBe(!failed);
    if (!failed) {
      expect(existsSync(path("sessions/.github-cursor"))).toBe(false);
      expect(gate(setup, { HEAD_SHA: "new" })).not.toContain("SKIP=true");
    }
  });
}

test("both publishers accept one large verdict and reject a second verdict in the file", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\necho head\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) echo open head ;;
  *'/check-runs/10 -X PATCH --input -'*) cat > "$RUNNER_TEMP/check.json" ;;
  *'/reviews?'*) echo '[]' ;;
  *'/reviews --input '*) cp "$4" "$RUNNER_TEMP/submitted.json" ;;
  *) exit 2 ;;
esac`);
  const annotations = Array.from({ length: 50 }, (_, i) => ({ path: "a.py", line: i + 1, level: "warning", message: "x".repeat(3000) }));
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "", commits: [{ sha: "head", conclusion: "success" }], annotations }));
  expect(run("Publish check run", setup).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "check.json"), "utf8")).output.annotations).toHaveLength(50);
  expect(run("Publish PR review", setup).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "submitted.json"), "utf8"))).toEqual({ event: "APPROVE", commit_id: "head", body: "<!-- code-review:reviewed-head=head -->" });

  // Recovery can copy a failed run's last message verbatim into review.json.
  const blocking = { conclusion: "failure", summary: "Fix this", commits: [{ sha: "head", conclusion: "failure" }], annotations: [] };
  writeFileSync(join(setup.dir, "review.json"), "\n" + JSON.stringify(blocking), { flag: "a" });
  rmSync(join(setup.dir, "submitted.json"));
  rmSync(join(setup.dir, "check.json"));
  expect(run("Publish check run", setup).exitCode).not.toBe(0);
  expect(existsSync(join(setup.dir, "check.json"))).toBe(false);
  expect(run("Publish PR review", setup).exitCode).not.toBe(0);
  expect(existsSync(join(setup.dir, "submitted.json"))).toBe(false);

  // A summary-only change request has no findings to place or deduplicate.
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify(blocking));
  expect(run("Publish PR review", setup).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "submitted.json"), "utf8"))).toMatchObject({ event: "REQUEST_CHANGES", comments: [] });
});

test("success reviews keep useful text and omit empty comments", () => {
  const text = "Disabling built-in filtering also disables DOM sorting for custom items.";
  const marker = "<!-- code-review:reviewed-head=head -->";
  const approved = (commit_id: string, body: string, state = "APPROVED") => ({ user: { login: "reviewer[bot]" }, state, commit_id, body });
  const oldMarker = "<!-- code-review:reviewed-head=old -->";
  const earlier = [{ user: { login: "reviewer[bot]" }, state: "COMMENTED", body: text }];
  for (const [author, reviews, summary, expected] of [
    ["writer", [], text, { event: "APPROVE", body: `${text}\n\n${marker}` }],
    ["writer", [], "", { event: "APPROVE", body: marker }],
    ["writer", [], " \n", { event: "APPROVE", body: marker }],
    ["reviewer[bot]", [], text, { event: "COMMENT", body: text }],
    ["reviewer[bot]", earlier, text, null],
    ["reviewer[bot]", [], "", null],
    ["reviewer[bot]", earlier, " \n", null],
    ["writer", [approved("head", marker)], "", null],
    ["writer", [approved("head", `${text}\n\n${marker}`), ...earlier], text, null],
    ["writer", [approved("old", oldMarker)], " \n", { event: "APPROVE", body: marker }],
    ["writer", [approved("old", "")], "", { event: "APPROVE", body: marker }],
    ["writer", [approved("old", marker)], "", { event: "APPROVE", body: marker }],
    ["writer", [approved("head", oldMarker)], "", { event: "APPROVE", body: marker }], // GitHub once attached a review to the wrong commit.
    ["writer", [approved("old", `${text}\n\n${oldMarker}`), ...earlier], text, { event: "APPROVE", body: `${text}\n\n${marker}` }],
    ["writer", [approved("old", oldMarker)], text, { event: "APPROVE", body: `${text}\n\n${marker}` }],
    ["writer", [approved("older", ""), approved("old", oldMarker, "DISMISSED")], "", { event: "APPROVE", body: marker }],
    ["writer", [approved("old", oldMarker, "CHANGES_REQUESTED")], "", { event: "APPROVE", body: marker }],
  ] as const) {
    const setup = fixture();
    // A busy PR can place the bot's latest review on the next page.
    const firstPage = reviews.length ? Array(100).fill({ user: { login: "writer" }, state: "COMMENTED" }) : [];
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open head\\n' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews?'*'--paginate'*) printf '%s\\n' '${JSON.stringify(firstPage)}' '${JSON.stringify(reviews)}' ;;
  *'/reviews?'*) printf '%s\\n' '${JSON.stringify(firstPage)}' ;;
  *'/files?'*) printf '[]\\n' ;;
  *'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary, annotations: [], commits: [{ sha: "head", conclusion: "success" }] }));
    expect(run("Publish PR review", setup, { PR_AUTHOR: author }).exitCode).toBe(0);
    const posted = existsSync(join(setup.dir, "posted.json")) ? JSON.parse(readFileSync(join(setup.dir, "posted.json"), "utf8")) : null;
    expect(posted).toEqual(expected && { ...expected, commit_id: "head" });
    expect(readFileSync(join(setup.dir, "published-head"), "utf8")).toBe("head\n");
  }
}, 20_000);

test("a failure review does not reopen a thread an unresolved review already covers", () => {
  for (const row of [
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0],
    [false, null, "reviewer", "CHANGES_REQUESTED", false, 0],
    [true, 12, "reviewer", "CHANGES_REQUESTED", true, 1],
    [false, 13, "reviewer", "CHANGES_REQUESTED", true, 1],
    [false, 12, "another-reviewer", "CHANGES_REQUESTED", true, 1],
    // A standing approval says nothing about the open finding, so the change request is restated.
    [false, 12, "reviewer", "APPROVED", true, 0],
    // With no new thread, only changed review text warrants another change request.
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0, "Boom", "head", "head", "Boom"],
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0, "Boom", "head", "before-ci", "Boom"],
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0, "Boom", "before-ci", "before-ci", "Boom"],
    [false, 12, "reviewer", "CHANGES_REQUESTED", true, 0, "Boom", "before-ci", "before-ci", "Different blocker summary"],
    [true, 12, "reviewer", "CHANGES_REQUESTED", true, 1, "Boom", "before-ci", "before-ci", "Boom"],
    // Out-of-diff findings live in the body. A new SHA alone does not change them, but a new line does.
    [true, 12, "reviewer", "CHANGES_REQUESTED", false, 0, "", "old", "old", "Boom\nhttps://github.com/owner/repo/blob/old/a.py#L20", 20],
    [true, 12, "reviewer", "CHANGES_REQUESTED", true, 0, "", "old", "old", "Boom\nhttps://github.com/owner/repo/blob/old/a.py#L20", 21],
  ] as const) {
    const [resolved, line, login, last, posted, comments, summary = "", commit = "", original = "head", previousSummary = "", findingLine = 12] = row;
    const previousBody = [previousSummary, commit && `<!-- code-review:reviewed-head=${commit} -->`].filter(Boolean).join("\n\n");
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/actions/runs?head_sha='*) echo '{"workflow_runs":[]}' ;;
  *'/pulls/7 --jq .state'*) printf 'open head\\n' ;;
  *'/reviews?'*) printf '%s\\n' '${JSON.stringify([{ user: { login: "reviewer[bot]" }, state: last, body: previousBody, commit_id: commit }])}' ;;
  *'/files?'*) printf '%s\\n' '{"a.py":[[10,14]]}' ;;
  *'api graphql'*) printf '%s\\n' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"isResolved":${resolved},"path":"a.py","line":${line},"comments":{"nodes":[{"author":{"login":"${login}"},"body":"Boom"}]}}]}}}}}' ;;
  *'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
    const commits = [{ sha: "head", conclusion: "failure" }];
    if (original !== "head") commits.unshift({ sha: original, conclusion: "success" });
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "failure", summary, annotations: [{ path: "a.py", line: findingLine, level: "failure", message: "Boom" }], commits }));
    expect(run("Publish PR review", setup, { HEAD_SHA: original, GITHUB_EVENT_NAME: "pull_request_target" }).exitCode).toBe(0);
    const published = join(setup.dir, "posted.json");
    expect(existsSync(published)).toBe(posted);
    if (posted) {
      const review = JSON.parse(readFileSync(published, "utf8"));
      expect(review.comments).toHaveLength(comments);
      if (!comments) {
        const body = findingLine === 12 ? "Boom" : `\n\nBoom\nhttps://github.com/owner/repo/blob/head/a.py#L${findingLine}`;
        expect(review).toEqual({ event: "REQUEST_CHANGES", body: `${body}\n\n<!-- code-review:reviewed-head=head -->`, comments: [], commit_id: "head" });
      }
    }
  }
}, 20_000);

test.each([
  ["known", false, ["Independent defect"]],
  ["known", true, ["Reworded defect", "Independent defect"]],
  ["unknown", false, ["Reworded defect", "Independent defect"]],
  [null, false, ["Reworded defect", "Independent defect"]],
] as const)("finding thread reference %j, resolved=%s", (thread_id, isResolved, expected) => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\necho head\n");
  const thread = { id: "known", isResolved, path: "old.py", line: 5, comments: { nodes: [{ author: { login: "another-reviewer" }, body: "Original wording" }] } };
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) echo open head ;;
  *'/reviews?'*) echo '[{"user":{"login":"reviewer[bot]"},"state":"CHANGES_REQUESTED","commit_id":"head"}]' ;;
  *'/files?'*) echo '{"a.py":[[10,14]]}' ;;
  *'api graphql'*) echo '${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [thread] } } } } })}' ;;
  *'/reviews --input'*) cp "$4" "$RUNNER_TEMP/posted.json" ;;
  *) exit 1 ;;
esac
`);
  const annotations = [
    { path: "a.py", line: 12, level: "failure", message: "Reworded defect", thread_id },
    { path: "a.py", line: 12, level: "failure", message: "Independent defect", thread_id: null },
  ];
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "failure", summary: "", annotations, commits: [{ sha: "head", conclusion: "failure" }] }));
  expect(run("Publish PR review", setup, { GITHUB_EVENT_NAME: "pull_request_target" }).exitCode).toBe(0);
  const review = JSON.parse(readFileSync(join(setup.dir, "posted.json"), "utf8"));
  expect(review.event).toBe("REQUEST_CHANGES");
  expect(review.comments.map(({ body }: { body: string }) => body)).toEqual([...expected]);
});

test("debug artifacts use a per-job name and link to their own upload", () => {
  const upload = step("Upload Codex events"), link = step("Link the debug artifact");
  expect(upload.with.name).toBe("agent-debug-events-${{ job.check_run_id }}");
  expect(link.if).toContain(`steps.${upload.id}.outputs.artifact-url != ''`);
  expect(link.env.DEBUG_ARTIFACT_URL).toBe(`\${{ steps.${upload.id}.outputs.artifact-url }}`);
  const setup = fixture(), summary = join(setup.dir, "summary.md"), url = "https://github.com/owner/repo/actions/runs/9/artifacts/42";
  expect(run(link.name, setup, { GITHUB_STEP_SUMMARY: summary, DEBUG_ARTIFACT_URL: url }).exitCode).toBe(0);
  expect(readFileSync(summary, "utf8")).toContain(`(<${url}>)`);
});

test.each([["Archive Codex events", "archive"], ["Upload Codex events", "upload"]])("%s failure points to the log and only a confirmed session snapshot", (name, stage) => {
  const report = step("Report missing debug events"), saved = step("Save the session snapshot to its ref");
  expect(report.if).toContain(`steps.${step(name).id}.outcome == 'failure'`);
  expect(report["continue-on-error"]).toBe(true);
  expect(report.env.SAVED_COMMIT).toContain(`steps.${saved.id}.outputs.saved == 'true'`);
  expect(report.env.SAVED_COMMIT).toContain(`steps.${saved.id}.outputs.commit`);
  expect(report.env.SAVED_COMMIT).not.toContain("restore-session-ref");
  expect(report.env.FAILED_STAGE).toContain(`steps.${step("Archive Codex events").id}.outcome == 'failure' && 'archive' || 'upload'`);
  expect(report.env.JOB_ID).toBe("${{ job.check_run_id }}");
  const valid = "a".repeat(40);
  for (const commit of [valid, "", "z".repeat(40)]) {
    const setup = fixture(), summary = join(setup.dir, "summary.md");
    writeFileSync(join(setup.dir, "codex.jsonl"), "private-value");
    expect(run(report.name, setup, { GITHUB_STEP_SUMMARY: summary, FAILED_STAGE: stage, JOB_ID: "37", SAVED_COMMIT: commit }).exitCode).toBe(0);
    const note = readFileSync(summary, "utf8");
    expect(note).toContain(`Failed to ${stage} Codex debug events`);
    expect(note).toContain("https://github.com/owner/repo/actions/runs/12/job/37");
    expect(note).not.toContain("private-value");
    expect(note.includes("snapshot")).toBe(commit === valid);
    if (commit === valid) expect(note).toContain(`https://github.com/owner/repo/tree/${commit}`);
  }
});

test.each([["", true], ["7", true], ["07", true], ["0", false], ["0.5", false], ["7days", false]] as const)("debug retention %j controls whether the log is archived", (days, saved) => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "codex.jsonl"), "{}\n");
  const result = run("Archive Codex events", setup, { DEBUG_RETENTION_DAYS: days, ENCRYPT_SNAPSHOTS: "false" });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "codex.jsonl.bin"))).toBe(saved);
  expect(existsSync(setup.env.GITHUB_OUTPUT) && readFileSync(setup.env.GITHUB_OUTPUT, "utf8").includes("saved=true")).toBe(saved);
});

test.each([["", "1"], ["7", "7"], ["07", "07"], ["0", "1"], ["0.5", "1"], ["7days", "1"]] as const)("session retention %j sets retention-days to %s", (days, retention) => {
  const setup = fixture();
  const result = run("Archive codex session", setup, { SESSION_RETENTION_DAYS: days, ENCRYPT_SNAPSHOTS: "false" });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "snapshot.bin"))).toBe(true);
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toBe(`retention-days=${retention}\n`);
  expect(step("Save codex session").with["retention-days"]).toBe("${{ steps.encrypt-session.outputs.retention-days }}");
});

test("snapshot upload failure restores the previous checkpoint and replays newer activity", () => {
  const setup = fixture();
  executable(setup.dir, "gh", "#!/bin/sh\nprintf 'write\\n'\n");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "[]");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  cpSync(join(setup.dir, "sessions"), join(setup.dir, "saved"), { recursive: true });
  writeFileSync(join(setup.dir, "injected-deliveries.log"), delivery + "\n");
  writeFileSync(join(setup.dir, "published-head"), "head\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(gate(setup)).toContain("SKIP=true");
  // A failed upload leaves the previous cache intact; a later runner restores only that snapshot.
  rmSync(join(setup.dir, "sessions"), { recursive: true });
  cpSync(join(setup.dir, "saved"), join(setup.dir, "sessions"), { recursive: true });
  expect(gate(setup)).not.toContain("SKIP=true");
});

test("a handoff cannot checkpoint an intermediate verdict as the successor's annotated review", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), '["old"]');
  writeFileSync(join(setup.dir, "injected-deliveries.log"), "old\nlive\n");
  expect(run("Checkpoint published review", setup, { SUPERSEDED: "true", ACTIVITY_ID: delivery }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "utf8")).toBe('["old"]');
  expect(existsSync(join(setup.dir, "sessions/.github-published-head"))).toBe(false);
});

function advancedHead() {
  const setup = fixture();
  const path = (file: string) => join(setup.dir, file);
  executable(setup.dir, "git", "#!/bin/sh\necho fix\n");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
echo "$2" >> "$RUNNER_TEMP/reads"
case "$*" in
  *'/actions/runs/12 --jq '*)
    [ "$GH_TOKEN" = token ] || exit 1
    if [ "$LOOKUP" = retry-identity ] && [ ! -e "$RUNNER_TEMP/tried" ]; then touch "$RUNNER_TEMP/tried"; echo null; exit 0; fi
    case "$LOOKUP" in identity-error) exit 1 ;; identity-missing) exit 0 ;; esac
    echo 42 ;;
  *'/collaborators/'*) echo write ;;
  *'/pulls/7 --jq .state'*) echo open fix ;;
  *'/git/ref/heads/feature') [ "$TIP" != unreadable ] || exit 1; printf '{"object":{"sha":"%s"}}\\n' "$TIP" ;;
  *'/actions/runs?head_sha=ci&per_page=100 --paginate') echo '{"workflow_runs":[]}' ;;
  *'/actions/runs?head_sha=next&per_page=100 --paginate') echo '{"workflow_runs":[{"id":99,"workflow_id":42,"name":"renamed review","event":"pull_request_target"}]}' ;;
  *"/compare/$HEAD_SHA...next --jq .status") echo ahead ;;
  *'/actions/runs?head_sha=fix&per_page=100 --paginate')
    [ "$GH_TOKEN" = token ] || exit 1
    case "$LOOKUP" in
      list) exit 1 ;;
      empty) exit 0 ;;
      malformed) echo '{"workflow_runs":[{}]}'; exit 0 ;;
      missing-id) echo '{"workflow_runs":[{"workflow_id":42,"event":"pull_request_target"}]}'; exit 0 ;;
      missing-event) echo '{"workflow_runs":[{"id":99,"workflow_id":42}]}'; exit 0 ;;
      invalid-workflow) echo '{"workflow_runs":[{"id":99,"workflow_id":[42],"event":"pull_request_target"}]}'; exit 0 ;;
      truncated) echo '{"total_count":2,"workflow_runs":[{"id":91,"workflow_id":101,"name":"build"}]}'; exit 0 ;;
      overlap|changed|stable)
        # A new run can shift the last run on one page onto the next, hiding the new run.
        jq -n --arg lookup "$LOOKUP" '
          def build($id): {id: $id, name: "build", workflow_id: 101};
          {total_count: (if $lookup == "changed" then 101 else 102 end), workflow_runs: [range(100) | build(.)]},
          {total_count: 102, workflow_runs: [build(if $lookup == "overlap" then 99 else 100 end), build(101)]}'
        exit ;;
      capped) jq -n '{workflow_runs: [range(1000) | {name:"build",workflow_id:101}]}'; exit 0 ;;
    esac
    echo '{"workflow_runs":[{"id":91,"workflow_id":101,"name":"build"}]}'
    case "$LOOKUP" in
      partial) exit 1 ;;
      absent) echo '{"workflow_runs":[]}' ;;
      same-name|split) echo '{"workflow_runs":[{"id":98,"workflow_id":72,"name":"review","event":"pull_request_target"}]}' ;;
      self) echo '{"workflow_runs":[{"id":12,"workflow_id":42,"name":"review","event":"pull_request_target"}]}' ;;
      scheduled) echo '{"workflow_runs":[{"id":98,"workflow_id":42,"name":"review","event":"schedule"}]}' ;;
      *) echo '{"workflow_runs":[{"id":99,"workflow_id":42,"name":"renamed review","event":"pull_request_target"}]}' ;;
    esac ;;
  *'/compare/head...fix --jq .status')
    [ "$GH_TOKEN" = app ] || exit 1
    case "$LOOKUP" in
      compare) echo ahead; exit 1 ;;
      invalid) echo null ;;
      behind) echo behind ;;
      *) echo ahead ;;
    esac ;;
  *'/check-runs/10 -X PATCH'*) jq -c . >> "$RUNNER_TEMP/checks" ;;
  *'/check-runs?check_name=code-review'*) echo '{"check_runs":[]}' ;;
  *'/check-runs --input'*) jq -r .head_sha >> "$RUNNER_TEMP/other" ;;
  *'/reviews?'*) printf '%s\\n' "$REVIEWS" ;;
  *'/files?'*) echo '[]' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews --input'*) cp "$4" "$RUNNER_TEMP/posted" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(path("review.json"), JSON.stringify({ conclusion: "success", summary: "Fixed", annotations: [],
    commits: [{ sha: "head", conclusion: "failure" }, { sha: "fix", conclusion: "success" }, { sha: "ci", conclusion: "success" }] }));
  writeFileSync(path("injected-deliveries.log"), delivery + "\n");
  const publish = (stage: string, lookup: string, reviews: object[] = [], extra = "[]") => {
    const env = Object.fromEntries(readFileSync(path("github-env"), "utf8").trim().split("\n").filter(Boolean).map(line => line.split("=")));
    return run(stage, setup, { ...env, GH_TOKEN: "app", LOOKUP: lookup, REVIEWS: JSON.stringify(reviews), REVIEW_SUCCESSOR_WORKFLOW_IDS: extra }).exitCode;
  };
  return { setup, path, publish };
}

test.each(["fix", "next", "unreadable"])("a queued review for an intermediate push takes over only while its head is live (%s)", tip => {
  const { setup, path, publish } = advancedHead();
  Object.assign(setup.env, { HEAD_SHA: "fix", HEAD_BRANCH: "feature", TIP: tip });
  writeFileSync(path("sse.jsonl"), ["next", "fix"].map(after => {
    const body = JSON.stringify({ action: "synchronize", number: 7, after });
    return `data: ${JSON.stringify({ event: "pull_request", body })}\n\n`;
  }).join(""));
  expect(publish("Publish check run", "ahead")).toBe(0);
  expect(existsSync(path("superseded"))).toBe(tip === "next");
  if (tip === "unreadable") {
    expect(readFileSync(path("github-env"), "utf8")).toBe("SUCCESSOR_UNCERTAIN=true\n");
    expect(publish("Publish other commit verdicts", "ahead")).toBe(1);
    return;
  }
  if (tip === "next") return;
  expect(publish("Publish PR review", "ahead")).toBe(0);
  expect(JSON.parse(readFileSync(path("posted"), "utf8")).commit_id).toBe("fix");
  expect(publish("Checkpoint published review", "ahead")).toBe(0);
  expect(gate(setup)).toContain("SKIP=true");
});

test.each(["list", "partial", "empty", "malformed", "missing-id", "missing-event", "invalid-workflow", "truncated", "capped", "compare", "invalid", "identity-error", "identity-missing"])("an inconclusive successor lookup retains the check and leaves the delivery retryable (%s)", lookup => {
  const { setup, path, publish } = advancedHead();
  expect(publish("Publish check run", lookup)).toBe(0);
  expect(publish("Publish other commit verdicts", lookup)).toBe(1);
  expect(publish("Close check run on failure or cancellation", lookup)).toBe(0);
  expect(JSON.parse(readFileSync(path("checks"), "utf8"))).toMatchObject({ head_sha: "head", conclusion: "failure" });
  expect(readFileSync(path("other"), "utf8")).toBe("ci\n");
  expect(existsSync(path("superseded"))).toBe(false);
  expect(gate(setup)).not.toContain("SKIP=true");
});

test.each(["behind", "retry-identity"])("a later candidate reuses only a proven workflow ID (%s)", lookup => {
  const { path, publish } = advancedHead();
  const body = JSON.stringify({ action: "synchronize", number: 7, after: "next" });
  writeFileSync(path("sse.jsonl"), `data: ${JSON.stringify({ event: "pull_request", body })}\n\n`);
  expect(publish("Publish check run", lookup)).toBe(0);
  expect(readFileSync(path("superseded"), "utf8")).toBe("next\n");
  const calls = readFileSync(path("reads"), "utf8");
  expect(calls.match(/runs\/12$/gm)).toHaveLength(lookup === "behind" ? 1 : 2);
  expect(calls).toContain("head_sha=fix");
  expect(calls).toContain("head_sha=next");
  expect(calls).toContain("compare/head...next");
});

test("a confirmed successor takes precedence over an inconclusive candidate", () => {
  const { path, publish } = advancedHead();
  const body = JSON.stringify({ action: "synchronize", number: 7, after: "next" });
  writeFileSync(path("sse.jsonl"), `data: ${JSON.stringify({ event: "pull_request", body })}\n\n`);
  expect(publish("Publish check run", "partial")).toBe(0);
  expect(readFileSync(path("github-env"), "utf8")).toBe("SUPERSEDED=true\n");
  expect(readFileSync(path("superseded"), "utf8")).toBe("next\n");
});

test.each(["ahead", "behind", "absent", "stable", "overlap", "changed", "partial", "compare"])("recheck ownership before publishing an advanced PR head (%s)", lookup => {
  const { setup, path, publish } = advancedHead();
  expect(publish("Publish check run", "absent")).toBe(0);
  expect(publish("Publish other commit verdicts", "absent")).toBe(0);
  expect(readFileSync(path("other"), "utf8")).toBe("fix\nci\n");
  const uncertain = ["partial", "compare", "overlap", "changed"].includes(lookup);
  expect(publish("Publish PR review", lookup)).toBe(uncertain ? 1 : 0);
  expect(existsSync(path("superseded"))).toBe(lookup === "ahead");
  expect(existsSync(path("posted"))).toBe(!uncertain && lookup !== "ahead");
  if (uncertain) {
    expect(existsSync(path("published-head"))).toBe(false);
    expect(publish("Checkpoint published review", lookup)).toBe(1);
    expect(existsSync(path("sessions/.github-deliveries.json"))).toBe(false);
    expect(gate(setup, { HEAD_SHA: "fix" })).not.toContain("SKIP=true");
    expect(publish("Publish PR review", "absent")).toBe(0);
  }
  expect(publish("Checkpoint published review", lookup)).toBe(0);
  expect(gate(setup, { HEAD_SHA: "fix" }).includes("SKIP=true")).toBe(lookup !== "ahead");
});

test.each([
  ["same-name", "[]", false],
  ["split", "[72]", true],
  ["self", "[]", false],
  ["scheduled", "[]", false],
] as const)("publication uses trusted workflow identity: %s", (lookup, extra, successor) => {
  const { path, publish } = advancedHead();
  expect(publish("Publish check run", "absent")).toBe(0);
  expect(publish("Publish PR review", lookup, [], extra)).toBe(0);
  expect(existsSync(path("superseded"))).toBe(successor);
  expect(existsSync(path("posted"))).toBe(!successor);
  if (!successor) expect(JSON.parse(readFileSync(path("posted"), "utf8")).commit_id).toBe("fix");
});

test("an invalid successor allowlist leaves publication retryable", () => {
  const { path, publish } = advancedHead();
  expect(publish("Publish PR review", "split", [], '["72"]')).toBe(1);
  expect(existsSync(path("superseded"))).toBe(false);
  expect(existsSync(path("posted"))).toBe(false);
});

test("a successor takes over even when an identical approval needs no POST", () => {
  const { path, publish } = advancedHead();
  const approval = { user: { login: "reviewer[bot]" }, state: "APPROVED", commit_id: "fix", body: "Fixed\n\n<!-- code-review:reviewed-head=fix -->" };
  expect(publish("Publish PR review", "ahead", [approval])).toBe(0);
  expect(readFileSync(path("pr-review.json"), "utf8")).toBe("");
  expect(readFileSync(path("superseded"), "utf8")).toBe("fix\n");
  expect(existsSync(path("published-head"))).toBe(false);
});

test("publication detects a head that moved after the last SSE frame", () => {
  for (const hasRun of [true, false]) {
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/actions/runs/12 --jq '*) [ "$GH_TOKEN" = token ] && echo 42 ;;
  *'/pulls/7 --jq .state'*) printf 'open newer\\n' ;;
  *'/actions/runs?head_sha=newer&per_page=100 --paginate')
    [ "$GH_TOKEN" = token ] || exit 1
    echo '{"workflow_runs":[{"id":91,"workflow_id":101,"name":"build"}]}'
    echo '{"workflow_runs":${hasRun ? '[{"id":99,"workflow_id":42,"name":"renamed review","event":"pull_request_target"}]' : "[]"}}' ;;
  *'/compare/head...newer'*) [ -z "$GH_TOKEN" ] && printf 'ahead\\n' ;;
  *'/check-runs/10 -X PATCH'*) cat > "$RUNNER_TEMP/published.json" ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [] }));
    const result = run("Publish check run", setup, { GH_TOKEN: "" });
    expect(result.exitCode).toBe(0);
    // Both paths keep the verdict for the head this run reviewed; a moved head only withholds PR-level publication.
    expect(result.stdout.toString().includes("A subsequent review run is needed for that head.")).toBe(true);
    expect(readFileSync(join(setup.dir, "github-env"), "utf8").includes("SUPERSEDED=true")).toBe(hasRun);
    const published = JSON.parse(readFileSync(join(setup.dir, "published.json"), "utf8"));
    expect(published.conclusion).toBe("success");
    expect(published.output.title).toBe("Innocent commit");
  }
});

test("a formatter push before the first review keeps the parent session and retires only the opening check", () => {
  const setup = fixture(), path = (name: string) => join(setup.dir, name);
  const first = "a".repeat(40), head = "b".repeat(40), bot = setup.env.BOT_LOGIN;
  // The check's PR association can lag the actual branch, just like the PR API.
  const pull = { number: 7, head: { ref: "fix", sha: first, repo: { id: 23 } } };
  const marker = { id: 101, name: "code-review", head_sha: first, app: { slug: "reviewer", external_url: "https://example.test/app" },
    status: "queued", details_url: "https://example.test/app", external_id: "pr-6", pull_requests: [pull], output: { title: "Waiting for the review that opened this PR" } };
  executable(setup.dir, "gh", `#!/bin/bash
printf '%s\\n' "$*" >> "$RUNNER_TEMP/calls"
case "$2" in
  repos/owner/repo/commits/${head}/check-runs\\?*) echo '{"total_count":0,"check_runs":[]}' ;;
  repos/owner/repo/check-runs) echo 303 ;;
  repos/owner/repo/pulls/7/commits\\?per_page=1) echo '[{"sha":"${first}","author":{"login":"${bot}"}}]' ;;
  repos/owner/repo/commits/${first}/check-runs\\?*) printf '%s\\n' "$PAGES"; [ -z "$PARTIAL" ] ;;
  repos/owner/repo/git/ref/heads/fix) printf '{"object":{"sha":"%s"}}\\n' "$LIVE" ;;
  repos/owner/repo/check-runs/101) if [ "$3" = -X ]; then echo "$*" >> "$RUNNER_TEMP/patch"; else echo "$CURRENT"; fi ;;
  *) exit 1 ;;
esac`);
  const review = (old: object, current = old, extra = {}, tip = head) => {
    for (const file of ["calls", "patch", "github-output", "github-env"]) writeFileSync(path(file), "");
    const pages = [[{ ...marker, id: 99, app: { slug: "other" } }], [old]].map(check_runs => JSON.stringify({ total_count: 2, check_runs })).join("\n");
    const commands = step("Open check run").run.replaceAll("${{ github.repository }}", "owner/repo").replaceAll("${{ env.HEAD_SHA }}", tip).replaceAll("${{ github.token }}", "job-token");
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", commands], { env: { ...setup.env, HEAD_SHA: tip, HEAD_BRANCH: "fix", PR_AUTHOR: bot, DETAILS_URL: "https://example.test/job",
      PR_STATE: "open", LIVE: tip, PAGES: pages, CURRENT: JSON.stringify(current), PARTIAL: "", ...extra }, timeout: 4000 });
    return { code: result.exitCode, calls: readFileSync(path("calls"), "utf8"), patch: readFileSync(path("patch"), "utf8"),
      out: readFileSync(path("github-output"), "utf8"), env: readFileSync(path("github-env"), "utf8") };
  };
  const moved = review(marker);
  expect(moved.code).toBe(0);
  expect(moved.out).toContain("fork-key=pr-6\n");
  expect(moved.env).toBe("CHECK_ID=303\n");
  expect(moved.calls).toContain(`head_sha=${head}`);
  expect(moved.patch).toContain("check-runs/101 -X PATCH -f status=completed -f conclusion=neutral");
  expect(moved.patch).not.toContain("status=in_progress");
  const claimed = { ...marker, status: "in_progress", details_url: "https://example.test/live" };
  const retired = { ...marker, status: "completed", conclusion: "neutral", output: { title: "Review continued on a newer commit" } };
  const retry = review(retired);
  expect(retry.out).toContain("fork-key=pr-6\n");
  expect(retry.patch).toBe("");
  // The formatter push can be reverted after the opening check closes but before the child session is saved.
  const returned = review(retired, retired, {}, first);
  expect(returned).toMatchObject({ code: 0, patch: "", env: "CHECK_ID=303\n" });
  expect(returned.out).toContain("fork-key=pr-6\n");
  expect(review({ ...marker, external_id: " weekly review " }).out).toContain("fork-key= weekly review \n");
  for (const old of [claimed, { ...marker, details_url: "https://example.test/live" }, { ...marker, pull_requests: [{ ...pull, number: 8 }] },
    { ...marker, pull_requests: [pull, { ...pull, number: 8 }] }, { ...marker, external_id: "pr-6\nother=1" },
    { ...marker, head_sha: head }, { ...marker, output: { title: "Another check" } }, { ...marker, status: "completed", conclusion: "success" }]) {
    const ignored = review(old);
    expect(ignored).toMatchObject({ code: 0, patch: "", env: "CHECK_ID=303\n" });
    expect(ignored.out).not.toContain("fork-key=");
  }
  const raced = review(marker, claimed);
  expect(raced.patch).toBe("");
  expect(raced.out).not.toContain("fork-key=");
  expect(review(marker, marker, { PR_AUTHOR: "human" }).calls).not.toContain("/pulls/7/commits");
  expect(review(marker, marker, { LIVE: first })).toMatchObject({ code: 0, patch: "" });
  const pages = (check_runs: object[], total_count: number) => JSON.stringify({ total_count, check_runs });
  for (const extra of [{ PARTIAL: "1" }, { PAGES: pages([marker], 2) }]) {
    const failed = review(marker, marker, extra);
    expect(failed.code).toBeGreaterThan(0);
    expect(failed.patch).toBe("");
    expect(failed.out).not.toContain("fork-key=");
  }
  const ambiguous = review(marker, marker, { PAGES: pages([marker, { ...marker, id: 102 }], 2) });
  expect(ambiguous.patch).toBe("");
  expect(ambiguous.out).not.toContain("fork-key=");
  writeFileSync(path("last-thread-id"), "child\n");
  expect(review(marker).calls).not.toContain("/pulls/7/commits");
  const manual = review(marker, marker, { GITHUB_EVENT_NAME: "workflow_dispatch" });
  expect(manual.patch).toContain("conclusion=neutral");
  expect(manual.out).not.toContain("fork-key=");
}, 20_000);

test.each([true, false])("a lost create reply is reconciled when the check listing succeeds: %s", listed => {
  const setup = fixture();
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'filter=all'*' --paginate'*)
    if [ ! -f "$RUNNER_TEMP/creates" ]; then echo '{"check_runs":[]}'; exit 0; fi
    printf '%s\\n' '{"check_runs":[{"id":40,"status":"completed","details_url":"details"},{"id":41,"status":"in_progress","details_url":"other"}]}'
    ${listed ? `printf '%s\\n' '{"check_runs":[{"id":42,"status":"in_progress","details_url":"details"}]}'` : `echo 'HTTP 403' >&2; exit 1`} ;;
  *'/check-runs -f name=code-review'*) echo create >> "$RUNNER_TEMP/creates"; printf 'Post "https://api.github.com/repos/owner/repo/check-runs": EOF\\n' >&2; exit 1 ;;
  *) exit 1 ;;
esac
`);
  const result = run("Open check run", setup, { DETAILS_URL: "details" });
  expect(result.exitCode).toBe(listed ? 0 : 1);
  expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toBe(listed ? "CHECK_ID=42\n" : "");
  expect(readFileSync(join(setup.dir, "creates"), "utf8")).toBe("create\n");
});

test("a create the head never lists opens no second check", () => {
  const setup = fixture();
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'filter=all'*' --paginate'*) echo '{"check_runs":[]}' ;;
  *'/commits/'*'check-runs'*) : ;;
  *'/check-runs -f name=code-review'*)
    attempts=$(( $(cat "$RUNNER_TEMP/creates" 2>/dev/null || echo 0) + 1 )); echo "$attempts" > "$RUNNER_TEMP/creates"
    [ "$attempts" -gt 1 ] || { printf 'Post "https://api.github.com/repos/owner/repo/check-runs": EOF\\n' >&2; exit 1; }
    printf '43\\n' ;;
  *) exit 1 ;;
esac
`);
  const result = run("Open check run", setup, { DETAILS_URL: "details" }, root, 120000);
  // An empty listing never proves the create failed, so the step stops instead of opening a second check.
  expect(result.exitCode).toBe(1);
  expect(readFileSync(join(setup.dir, "creates"), "utf8").trim()).toBe("1");
  expect(readFileSync(join(setup.dir, "github-env"), "utf8")).not.toContain("CHECK_ID=");
}, 20_000);

test("a check run that took the verdict keeps it when its reply is lost", () => {
  // After EOF, check the stored verdict because GitHub appends the annotations a second patch carries.
  // Only the whole verdict counts as applied: another attempt can have completed the same check.
  // Annotations are appended, so a reused check holds earlier findings and a count proves nothing.
  const elsewhere = `{"path":"b.ts","start_line":2,"end_line":2,"annotation_level":"failure","message":"Elsewhere"}`;
  const submitted = `tail -1 "$RUNNER_TEMP/patches.jsonl"`;
  const annotations = `${submitted} | jq -c '.output.annotations'`;
  const check = `${submitted} | jq -c 'del(.output.annotations)'`;
  const cases: Record<string, { annotations: string; check: string; ok: boolean }> = {
    taken: { annotations, check, ok: true },
    earlier: { annotations: `printf '%s' '[${elsewhere}]'; ${annotations}`, check, ok: true },
    large: { annotations: `jq -n '[range(100) | ${elsewhere} | .message = ("x" * 1500)]'; ${annotations}`, check, ok: true },
    foreign: { annotations, check: `${check} | jq '.conclusion = "neutral"'`, ok: false },
    staleSummary: { annotations, check: `${check} | jq '.output.summary = "Previous review"'`, ok: false },
    sameCount: { annotations: `${annotations} | jq '.[0].path = "b.ts"'`, check, ok: false },
    running: { annotations: `printf '%s' '[]'`, check: `${check} | jq '.status = "in_progress" | .conclusion = null'`, ok: false },
  };
  for (const [kind, reply] of Object.entries(cases)) {
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open head\\n' ;;
  *'/check-runs/10 -X PATCH'*) jq -c . >> "$RUNNER_TEMP/patches.jsonl"; printf 'Patch "https://api.github.com/repos/owner/repo/check-runs/10": EOF\\n' >&2; exit 1 ;;
  *'/check-runs/10/annotations'*) ${reply.annotations} ;;
  *'/check-runs/10'*) ${reply.check} ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [{ path: "a.ts", line: 1, level: "warning", message: "Check this" }] }));
    const result = run("Publish check run", setup, { GH_TOKEN: "" });
    expect([kind, result.exitCode]).toEqual([kind, reply.ok ? 0 : 1]);
    if (!reply.ok) expect(run("Close check run on failure or cancellation", setup, { GH_TOKEN: "" }).exitCode).toBe(0);
    const patches = readFileSync(join(setup.dir, "patches.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(patches).toHaveLength(1);
    expect(patches[0].output.annotations).toEqual([{ path: "a.ts", start_line: 1, end_line: 1, annotation_level: "warning", message: "Check this" }]);
  }
}, 20_000);

test.each(["in_progress", "completed", "unreadable"])("a rejected verdict permits cleanup only on the same unfinished check (%s)", status => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\necho head\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) echo open head ;;
  *'/check-runs/10 -X PATCH'*'--include'*) printf 'HTTP/2.0 422\\r\\n\\r\\n'; printf 'gh: Validation Failed (HTTP 422)\\n' >&2; exit 1 ;;
  *'/check-runs/10 -X PATCH'*) cat > "$RUNNER_TEMP/closed.json" ;;
  *'/check-runs/10') ${status === "unreadable" ? "exit 1" : `echo '{"head_sha":"head","status":"${status}","conclusion":"failure"}'`} ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [] }));
  expect(run("Publish check run", setup).exitCode).toBe(1);
  expect(run("Close check run on failure or cancellation", setup).exitCode).toBe(0);
  const closed = join(setup.dir, "closed.json");
  expect(existsSync(closed)).toBe(status === "in_progress");
  if (status === "in_progress") expect(JSON.parse(readFileSync(closed, "utf8")).conclusion).toBe("neutral");
});

test("a hosted review closes its own check without publishing a verdict", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7') echo '{"state":"open","head":{"sha":"head","ref":"feature","repo":{"full_name":"owner/repo"}}}' ;;
  *'/git/ref/heads/feature') echo '{"object":{"sha":"newer"}}' ;;
  *'/check-runs/10 -X PATCH'*) cat > "$RUNNER_TEMP/published.json" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [] }));
  expect(run("Publish check run", setup, { REVIEW_HOSTED: "true", HEAD_BRANCH: "feature" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "published.json"), "utf8")).conclusion).toBe("neutral");
});

test.each([
  ["another-app", { id: 41, head_sha: "child", app: { slug: "other" } }, false, "create"],
  ["another-commit", { id: 41, head_sha: "different", app: { slug: "reviewer" } }, false, "create"],
  ["removed check", null, false, "create"],
  ["existing verdict", null, true, "skip"],
  ["verified hint", { id: 41, head_sha: "child", app: { slug: "reviewer" } }, false, "patch"],
  ["superseded with a stale hint", null, false, "create", true],
  ["superseded with a newer workflow", null, false, "skip", true, true],
  ["superseded with a failed workflow lookup", null, false, "error", true],
] as const)("other commit verdicts verify the restored check ID: %s", (_, hint, existing, expected, superseded = false, newerWorkflow = false) => {
  const setup = fixture();
  const completed = { head_sha: "child", status: "completed", conclusion: "success", app: { slug: "reviewer" } };
  // The status list is paginated; a final verdict on the second page still wins if the hint is gone.
  const pages = [{ check_runs: [
    { ...completed, app: { slug: "other" } },
    { ...completed, conclusion: "neutral" },
    { ...completed, status: "in_progress", conclusion: null },
  ] }, { check_runs: [hint && { ...completed, ...hint, status: "in_progress", conclusion: null }, existing && completed].filter(Boolean) }].map(page => JSON.stringify(page)).join("\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *' --slurp'*) echo 'unknown flag: --slurp' >&2; exit 1 ;;
  *'check-runs?check_name=code-review'*' --paginate'*) printf '%s\\n' '${pages}' ;;
  *'/actions/runs/12 --jq '*) [ "$GH_TOKEN" = token ] && echo 42 ;;
  *'actions/runs?head_sha=child'*)
    [ '${expected}' != error ] || exit 1
    echo '{"workflow_runs":[{"id":91,"workflow_id":101,"name":"build"}]}'
    case "$*" in *' --paginate'*) echo '{"workflow_runs":${newerWorkflow ? '[{"id":99,"workflow_id":42,"name":"renamed review","event":"pull_request_target"}]' : "[]"}}' ;; esac ;;
  *'/check-runs/41 -X PATCH --input'*) cat > "$RUNNER_TEMP/patch.json" ;;
  *'/check-runs --input'*) cat > "$RUNNER_TEMP/create.json" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "check-runs.jsonl"), '{"sha":"child","id":41}\n');
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "PR summary", commits: [{ sha: "head", conclusion: "success" }, { sha: "child", conclusion: "failure" }], annotations: [] }));
  expect(run("Publish other commit verdicts", setup, { SUPERSEDED: String(superseded) }).exitCode).toBe(expected === "error" ? 1 : 0);
  const created = join(setup.dir, "create.json"), patched = join(setup.dir, "patch.json");
  expect(existsSync(created)).toBe(expected === "create");
  expect(existsSync(patched)).toBe(expected === "patch");
  if (expected === "create" || expected === "patch") {
    const payload = JSON.parse(readFileSync(expected === "create" ? created : patched, "utf8"));
    expect(payload.head_sha).toBe(expected === "create" ? "child" : undefined);
    expect(payload.conclusion).toBe("failure");
    expect(payload.output.summary).toBe("This commit introduced a must-fix defect.");
    expect(payload.details_url).toBe("https://github.com/owner/repo/actions/runs/12");
  }
});

test("a reconnect during the check lookup blocks a CI autofix verdict", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ commits: [{ sha: "child", conclusion: "success" }] }));
  writeFileSync(join(setup.dir, "sse-replay.cursor"), "r1:abc:1\n");
  for (const name of ["ready", "scanned"]) writeFileSync(join(setup.dir, `sse-replay.${name}`), "r1:abc:1 1\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'check-runs?check_name=code-review'*)
    echo 'r1:abc:1 2' > "$RUNNER_TEMP/sse-replay.ready"
    echo '{"check_runs":[]}' ;;
  *'/check-runs --input'*) cat > "$RUNNER_TEMP/create.json" ;;
  *) exit 1 ;;
esac
`);
  const result = run("Publish other commit verdicts", setup, { SUPERSEDED: "false" });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("quiet Stop scan");
  expect(existsSync(join(setup.dir, "create.json"))).toBe(false);
});

test("a CI autofix past the reviewed head keeps that head's check annotation-free", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'tree\\n'\n");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open head\\n' ;;
  *'/actions/runs?head_sha=tree'*) echo '{"workflow_runs":[]}' ;;
  *'/check-runs/10 -X PATCH'*) cat > "$RUNNER_TEMP/published.json" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [{ path: "a.py", line: 3, level: "failure", message: "Boom" }] }));
  expect(run("Publish check run", setup, { GH_TOKEN: "" }).exitCode).toBe(0);
  const published = JSON.parse(readFileSync(join(setup.dir, "published.json"), "utf8"));
  expect(published.conclusion).toBe("success");
  expect(published.output.annotations).toEqual([]);
  expect(published.output.summary).toBe("This commit introduced no blocking defect.");
});

test("a PR review publishes only onto the tree it judged", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'tree\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open newer\\n' ;;
  *'/reviews --input'*) cat > "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [] }));
  expect(run("Publish PR review", setup).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "superseded"))).toBe(true);
  expect(existsSync(join(setup.dir, "posted.json"))).toBe(false);
});

test.each(["approve", "duplicate", "dismissed", "own", "push", "reconnect", "closed", "deleted", "fork", "renamed", "tag", "partial", "paged", "missing-author", "error"])("publication batches reads but rechecks the live ref before posting (%s)", mode => {
  const setup = fixture(), path = (name: string) => join(setup.dir, name);
  const head = "a".repeat(40), other = "b".repeat(40), branch = "feature/batch", repo = "owner/repo";
  const body = "Reviewed\n\n<!-- code-review:reviewed-head=" + head + " -->";
  const approval = { id: "R1", state: "APPROVED", body, commit: { oid: head }, author: { __typename: "Bot", login: "reviewer" } };
  const nodes = mode === "approve" ? [{ ...approval, author: { __typename: "User", login: "reviewer" } }]
    : mode === "dismissed" ? [approval, { ...approval, id: "R2", state: "DISMISSED" }]
    : mode === "own" ? [{ ...approval, state: "COMMENTED", body: "Reviewed" }]
    : mode === "missing-author" ? [{ ...approval, author: null }] : [approval];
  const reviews = { totalCount: nodes.length + Number(mode === "partial"), pageInfo: { hasPreviousPage: mode === "paged" }, nodes };
  const response = (initial: boolean) => JSON.stringify({ data: { repository: {
    nameWithOwner: repo, ref: mode === "deleted" ? null : { prefix: mode === "tag" ? "refs/tags/" : "refs/heads/", name: branch, target: { __typename: "Commit", oid: !initial && mode === "push" ? other : head } },
    pullRequest: { number: 7, state: !initial && mode === "closed" ? "CLOSED" : "OPEN", headRefOid: other, headRefName: mode === "renamed" ? "renamed" : branch,
      headRepository: { nameWithOwner: mode === "fork" ? "fork/repo" : repo }, reviews: initial ? reviews : undefined },
  } }, errors: mode === "error" ? [{ message: "partial data" }] : undefined });
  executable(setup.dir, "git", "#!/bin/sh\necho " + head + "\n");
  executable(setup.dir, "gh", `#!/bin/sh
echo "$2" >> "$RUNNER_TEMP/reads"
case "$2" in
  graphql)
    case "$*" in *'ref=refs/heads/${branch}'*) ;; *) exit 1;; esac
    case "$*" in
      *'reviews=true'*'threads=false'*) printf '%s\\n' '${response(true)}' ;;
      *'reviews=false'*'threads=false'*)
        if [ "${mode}" = reconnect ]; then echo gap > "$RUNNER_TEMP/sse-replay.gap"; fi
        printf '%s\\n' '${response(false)}' ;;
      *) exit 1 ;;
    esac ;;
  */pulls/7) echo '{"state":"${mode === "closed" ? "closed" : "open"}","head":{"sha":"${head}","ref":"${mode === "renamed" ? "renamed" : branch}","repo":{"id":${mode === "fork" ? 2 : 1}}},"base":{"repo":{"id":1}}}' | jq -r "$4" ;;
  */git/ref/heads/*) [ "${mode}" != deleted ] || exit 1; echo '{"object":{"sha":"${head}"}}' ;;
  */reviews[?]*) printf '%s\\n' '[]' '[{"state":"APPROVED","commit_id":"${head}","body":${JSON.stringify(body)},"user":{"login":"reviewer[bot]"}}]' ;;
  */reviews) cp "$4" "$RUNNER_TEMP/posted.json" ;;
  *) exit 1 ;;
esac`);
  writeFileSync(path("review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: head, conclusion: "success" }] }));
  const result = run("Publish PR review", setup, { HEAD_BRANCH: branch, HEAD_SHA: head, PR_AUTHOR: mode === "own" ? "reviewer[bot]" : "writer", REVIEW_HOSTED: mode === "push" ? "true" : "" });
  const failed = ["deleted", "fork", "reconnect"].includes(mode), post = ["approve", "dismissed"].includes(mode);
  expect(result.exitCode, result.stderr.toString()).toBe(failed ? 1 : 0);
  const calls = readFileSync(path("reads"), "utf8").trim().split("\n");
  expect(calls[0]).toBe("graphql");
  if (["approve", "duplicate", "dismissed", "own", "push", "reconnect"].includes(mode)) {
    expect(calls).toEqual(["graphql", "graphql", ...(post ? ["repos/owner/repo/pulls/7/reviews"] : [])]);
  } else if (!failed && mode !== "closed") expect(calls).toContain("repos/owner/repo/pulls/7/reviews?per_page=100");
  expect(existsSync(path("posted.json"))).toBe(post);
  if (post) expect(JSON.parse(readFileSync(path("posted.json"), "utf8"))).toEqual({ event: "APPROVE", body, commit_id: head });
  if (mode === "push") expect(readFileSync(path("superseded"), "utf8").trim()).toBe(other);
  expect(existsSync(path("pr-closed"))).toBe(mode === "closed");
  expect(existsSync(path("published-head"))).toBe(!failed && mode !== "push" && mode !== "closed");
});

test.each(["open", "resolved", "outdated", "other", "empty", "paged", "partial", "duplicate", "missing-body", "missing-line"])("publication reuses only complete finding threads (%s)", mode => {
  const setup = fixture(), path = (name: string) => join(setup.dir, name), head = "a".repeat(40);
  const old = "Old finding\twith a quote \" and a newline\n第二行";
  const thread = { id: "T1", isResolved: mode === "resolved", path: "a.py", line: mode === "outdated" ? null : 12,
    comments: { nodes: [{ author: { login: mode === "other" ? "helper" : "reviewer" }, body: old }] } };
  const nodes = mode === "empty" ? [] : mode === "duplicate" ? [thread, thread] : mode === "missing-body" ? [{ ...thread, comments: { nodes: [{}] } }]
    : mode === "missing-line" ? [{ ...thread, line: undefined }] : [thread];
  const pullRequest = { number: 7, state: "OPEN", headRefName: "feature", headRepository: { nameWithOwner: "owner/repo" },
    reviews: { totalCount: 0, pageInfo: { hasPreviousPage: false }, nodes: [] },
    reviewThreads: { totalCount: nodes.length + Number(mode === "partial"), pageInfo: { hasNextPage: mode === "paged" }, nodes } };
  const repository = { nameWithOwner: "owner/repo", ref: { prefix: "refs/heads/", name: "feature", target: { __typename: "Commit", oid: head } }, pullRequest };
  executable(setup.dir, "git", "#!/bin/sh\necho " + head + "\n");
  executable(setup.dir, "gh", `#!/bin/sh
echo "$2" >> "$RUNNER_TEMP/reads"
case "$*" in
  *'reviews=true'*'threads=true'*'reviewThreads(first: 100)'*|*'reviews=false'*'threads=false'*) printf '%s\\n' '${JSON.stringify({ data: { repository } })}' ;;
  *'graphql --paginate'*) printf '%s\\n' '${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [thread] } } } } })}' ;;
  *'/files?'*) echo '{"a.py":[[10,14]]}' ;;
  *'/reviews --input'*) cp "$4" "$RUNNER_TEMP/posted.json" ;;
  *) exit 1 ;;
esac`);
  const annotations = [old, "New finding"].map(message => ({ level: "failure", path: "a.py", line: 12, message }));
  writeFileSync(path("review.json"), JSON.stringify({ conclusion: "failure", summary: "Please fix", annotations, commits: [{ sha: head, conclusion: "failure" }] }));
  const result = run("Publish PR review", setup, { HEAD_BRANCH: "feature", HEAD_SHA: head });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const fallback = !["open", "resolved", "outdated", "other", "empty"].includes(mode);
  expect(readFileSync(path("reads"), "utf8").trim().split("\n")).toEqual([
    "graphql", "repos/owner/repo/pulls/7/files?per_page=100", ...(fallback ? ["graphql"] : []), "graphql", "repos/owner/repo/pulls/7/reviews",
  ]);
  const posted = JSON.parse(readFileSync(path("posted.json"), "utf8"));
  expect(posted.comments.map((c: { body: string }) => c.body)).toEqual(["resolved", "other", "empty"].includes(mode) ? [old, "New finding"] : ["New finding"]);
});

test("an approval publishes only while the live branch head still matches the reviewed commit", () => {
  for (const change of ["none", "push", "reconnect"]) {
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open head feature\\n' ;;
  *'/git/ref/heads/feature'*)
    if [ "${change}" = reconnect ] && [ -f "$RUNNER_TEMP/ref-read" ]; then echo 'r1:abc:1 2' > "$RUNNER_TEMP/sse-replay.ready"; fi
    if [ "${change}" = push ] && [ -f "$RUNNER_TEMP/ref-read" ]; then printf '{"object":{"sha":"newer"}}\\n'
    else : > "$RUNNER_TEMP/ref-read"; printf '{"object":{"sha":"head"}}\\n'; fi ;;
  *'/reviews?'*|*'/files?'*) printf '[]\\n' ;;
  *'api graphql'*) printf '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\\n' ;;
  *'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "head", conclusion: "success" }] }));
    writeFileSync(join(setup.dir, "sse-replay.cursor"), "r1:abc:1\n");
    for (const name of ["ready", "scanned"]) writeFileSync(join(setup.dir, `sse-replay.${name}`), "r1:abc:1 1\n");
    expect(run("Publish PR review", setup, {}, root, 10_000).exitCode).toBe(change === "reconnect" ? 1 : 0);
    const posted = existsSync(join(setup.dir, "posted.json"));
    expect(posted).toBe(change === "none");
    expect(existsSync(join(setup.dir, "published-head"))).toBe(change === "none");
    if (change === "none") {
      expect(JSON.parse(readFileSync(join(setup.dir, "posted.json"), "utf8"))).toEqual({
        event: "APPROVE", body: "Reviewed\n\n<!-- code-review:reviewed-head=head -->", commit_id: "head",
      });
      expect(readFileSync(join(setup.dir, "published-head"), "utf8")).toBe("head\n");
    } else if (change === "push") {
      expect(readFileSync(join(setup.dir, "superseded"), "utf8")).toBe("newer\n");
    }
  }
});

test.each(["unchanged", "push", "closed", "reconnect"])("a rate-limited review POST needs fresh publication (%s)", change => {
  const setup = fixture(), path = (file: string) => join(setup.dir, file);
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable(setup.dir, "sleep", '#!/bin/sh\ntouch "$RUNNER_TEMP/backoff"\n');
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) if [ -f "$RUNNER_TEMP/closed" ]; then echo closed head feature; else echo open head feature; fi ;;
  *'/git/ref/heads/feature'*)
    echo read >> "$RUNNER_TEMP/ref-reads"
    if [ -f "$RUNNER_TEMP/pushed" ]; then printf '{"object":{"sha":"newer"}}\\n'; else printf '{"object":{"sha":"head"}}\\n'; fi ;;
  *'/reviews?'*|*'/files?'*) printf '[]\\n' ;;
  *'api graphql'*) printf '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\\n' ;;
  *'/reviews --input'*)
    echo post >> "$RUNNER_TEMP/posts"
    while [ $# -gt 1 ]; do shift; done
    if [ ! -f "$RUNNER_TEMP/rejected.json" ]; then
      cp "$1" "$RUNNER_TEMP/rejected.json"
      echo 'gh: HTTP 429' >&2; exit 1
    fi
    cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(path("review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "head", conclusion: "success" }] }));
  writeFileSync(path("sse-replay.cursor"), "r1:abc:1\n");
  for (const name of ["ready", "scanned"]) writeFileSync(path(`sse-replay.${name}`), "r1:abc:1 1\n");
  expect(run("Publish PR review", setup).exitCode).toBe(1);
  expect(readFileSync(path("posts"), "utf8")).toBe("post\n");
  expect(existsSync(path("backoff"))).toBe(false);
  const approval = { event: "APPROVE", commit_id: "head" };
  expect(JSON.parse(readFileSync(path("rejected.json"), "utf8"))).toMatchObject(approval);
  expect(existsSync(path("published-head"))).toBe(false);
  expect(existsSync(path("posted.json"))).toBe(false);
  expect(readFileSync(path("ref-reads"), "utf8")).toBe("read\nread\n");
  if (change === "push") writeFileSync(path("pushed"), "");
  if (change === "closed") writeFileSync(path("closed"), "");
  if (change === "reconnect") writeFileSync(path("sse-replay.ready"), "r1:abc:1 2\n");
  const fresh = run("Publish PR review", setup);
  expect(fresh.exitCode).toBe(change === "reconnect" ? 1 : 0);
  if (change === "unchanged") {
    expect(readFileSync(path("posts"), "utf8")).toBe("post\npost\n");
    expect(JSON.parse(readFileSync(path("posted.json"), "utf8"))).toMatchObject(approval);
    expect(readFileSync(path("published-head"), "utf8")).toBe("head\n");
    return;
  }
  expect(readFileSync(path("posts"), "utf8")).toBe("post\n");
  expect(existsSync(path("published-head"))).toBe(false);
  if (change === "push") expect(readFileSync(path("superseded"), "utf8")).toBe("newer\n");
  if (change === "closed") expect(existsSync(path("pr-closed"))).toBe(true);
  if (change === "reconnect") expect(fresh.stdout.toString()).toContain("quiet Stop scan");
});

test("a lost review response is not retried and a fresh run reads the accepted verdict", () => {
  const setup = fixture(), path = (file: string) => join(setup.dir, file);
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open head feature\\n' ;;
  *'/git/ref/heads/feature'*) printf '{"object":{"sha":"head"}}\\n' ;;
  *'/reviews?'*)
    if [ -f "$RUNNER_TEMP/accepted" ]; then
      printf '%s\\n' '${JSON.stringify([{ user: { login: "reviewer[bot]" }, state: "APPROVED", commit_id: "head", body: "Reviewed\n\n<!-- code-review:reviewed-head=head -->" }])}'
    else echo '[]'; fi ;;
  *'/files?'*) printf '[]\\n' ;;
  *'api graphql'*) printf '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\\n' ;;
  *'/reviews --input'*)
    echo post >> "$RUNNER_TEMP/posts"
    if [ ! -f "$RUNNER_TEMP/accepted" ]; then touch "$RUNNER_TEMP/accepted"; echo 'gh: HTTP 502' >&2; exit 1; fi ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(path("review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "head", conclusion: "success" }] }));
  expect(run("Publish PR review", setup).exitCode).toBe(1);
  expect(readFileSync(path("posts"), "utf8")).toBe("post\n");
  expect(existsSync(path("published-head"))).toBe(false);
  expect(run("Publish PR review", setup).exitCode).toBe(0);
  expect(readFileSync(path("posts"), "utf8")).toBe("post\n");
  expect(readFileSync(path("published-head"), "utf8")).toBe("head\n");
});

test.each([["REQUEST_CHANGES", "CHANGES_REQUESTED", "writer"], ["COMMENT", "COMMENTED", "reviewer[bot]"]])(
  "a lost inline %s review response preserves one unresolved finding across fresh publication",
  (event, state, author) => {
    const first = fixture(), second = fixture(), remote = first.dir;
    const finding = { path: "a.py", line: 12, level: "failure", message: "Missing validation" };
    for (const setup of [first, second]) {
      executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
      executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
      executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open head feature\\n' ;;
  *'/git/ref/heads/feature'*) printf '{"object":{"sha":"head"}}\\n' ;;
  *'/reviews?'*)
    if [ -f "$FIXTURE_REMOTE/accepted.json" ]; then
      jq -c --arg state '${state}' '[{user:{login:"reviewer[bot]"},state:$state,commit_id,body}]' "$FIXTURE_REMOTE/accepted.json"
    else echo '[]'; fi ;;
  *'/files?'*) echo '{"a.py":[[10,14]]}' ;;
  *'api graphql'*)
    if [ -f "$FIXTURE_REMOTE/accepted.json" ]; then
      jq -c '{data:{repository:{pullRequest:{reviewThreads:{nodes:[.comments[] | {id:"thread-1",isResolved:false,path,line,comments:{nodes:[{author:{login:"reviewer"},body}]} }]}}}}}' "$FIXTURE_REMOTE/accepted.json"
    else echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}'; fi ;;
  *'/reviews --input'*)
    echo post >> "$FIXTURE_REMOTE/posts"
    while [ $# -gt 1 ]; do shift; done
    cp "$1" "$FIXTURE_REMOTE/accepted.json"
    echo 'gh: HTTP 502' >&2; exit 1 ;;
  *) exit 1 ;;
esac
`);
      writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "failure", summary: "", annotations: [finding], commits: [{ sha: "head", conclusion: "failure" }] }));
    }
    const env = { PR_AUTHOR: author, GITHUB_EVENT_NAME: "pull_request_target", FIXTURE_REMOTE: remote };
    expect(run("Publish PR review", first, env).exitCode).toBe(1);
    expect(readFileSync(join(remote, "posts"), "utf8")).toBe("post\n");
    expect(existsSync(join(first.dir, "published-head"))).toBe(false);
    const accepted = JSON.parse(readFileSync(join(remote, "accepted.json"), "utf8"));
    expect(accepted).toEqual({
      event, body: event === "COMMENT" ? "" : "<!-- code-review:reviewed-head=head -->",
      commit_id: "head", comments: [{ path: finding.path, line: finding.line, side: "RIGHT", body: finding.message }],
    });
    const recovered = run("Publish PR review", second, env);
    expect(readFileSync(join(remote, "posts"), "utf8")).toBe("post\n");
    expect(recovered.exitCode).toBe(0);
    expect(existsSync(join(second.dir, "published-head"))).toBe(true);
    expect(readFileSync(join(second.dir, "published-head"), "utf8")).toBe("head\n");
  },
);

test("a review pins to the PR head its verdict covers, not the run's original head", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'fix\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/actions/runs?head_sha='*) echo '{"workflow_runs":[]}' ;;
  *'/pulls/7 --jq .state'*) printf 'open fix\\n' ;;
  *'/reviews?'*|*'/files?'*) printf '[]\\n' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "old", conclusion: "success" }, { sha: "fix", conclusion: "success" }] }));
  expect(run("Publish PR review", setup, { HEAD_SHA: "old" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "posted.json"), "utf8")).commit_id).toBe("fix");
});

test("a review does not publish a later checkout's verdict onto an earlier head", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'fix\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open old\\n' ;;
  *'/reviews --input'*) cat > "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "old", conclusion: "success" }, { sha: "fix", conclusion: "success" }] }));
  expect(run("Publish PR review", setup, { HEAD_SHA: "old" }).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "superseded"))).toBe(true);
  expect(existsSync(join(setup.dir, "posted.json"))).toBe(false);
});

test.each([false, true])("a push while loading reviews supersedes publication (standing approval: %s)", approved => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) if [ -f "$RUNNER_TEMP/pushed" ]; then echo open newer; else echo open head; fi ;;
  *'/reviews?'*) touch "$RUNNER_TEMP/pushed"; echo '${JSON.stringify(approved ? [{ user: { login: "reviewer[bot]" }, state: "APPROVED" }] : [])}' ;;
  *'/files?'*) echo '[]' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews --input'*) touch "$RUNNER_TEMP/posted" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "", annotations: [], commits: [{ sha: "head", conclusion: "success" }] }));
  expect(run("Publish PR review", setup).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "posted"))).toBe(false);
  expect(existsSync(join(setup.dir, "published-head"))).toBe(false);
  expect(readFileSync(join(setup.dir, "superseded"), "utf8")).toBe("newer\n");
});

test.each([
  ["closed", "writer", "success"],
  ["open", "writer", "failure"],
  ["open", "reviewer[bot]", "success"],
])("a closed PR records the discussion without publishing a review (initially %s, %s, %s)", (initial, author, conclusion) => {
  const setup = fixture(), path = (file: string) => join(setup.dir, file);
  executable(setup.dir, "git", "#!/bin/sh\necho head\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) if [ -f "$RUNNER_TEMP/prepared" ]; then echo closed head; else echo ${initial} head; fi ;;
  *'/reviews?'*) touch "$RUNNER_TEMP/prepared"; echo '[{"user":{"login":"reviewer[bot]"},"state":"APPROVED","commit_id":"head","body":"<!-- code-review:reviewed-head=head -->"}]' ;;
  *'/files?'*) echo '[]' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews --input'*) cp "$4" "$RUNNER_TEMP/posted" ;;
  *'/issues/comments/1/reactions/9 -X DELETE') touch "$RUNNER_TEMP/cleaned" ;;
  *'/collaborators/'*) echo write ;;
  *) exit 1 ;;
esac`);
  writeFileSync(path("review.json"), JSON.stringify({ conclusion, summary: "Opened a follow-up PR.", annotations: [], commits: [{ sha: "head", conclusion }], reactions: ["+1"] }));
  writeFileSync(path("injected-deliveries.log"), "");
  expect(run("Publish PR review", setup, { PR_AUTHOR: author }).exitCode).toBe(0);
  expect(existsSync(path("prepared"))).toBe(initial === "open");
  expect(existsSync(path("posted"))).toBe(false);
  expect(existsSync(path("published-head"))).toBe(false);
  expect(run("Finish PR reactions", setup, { EYES_REACTION_ID: "9", EYES_REACTION_PATH: "issues/comments/1/reactions/9" }).exitCode).toBe(0);
  expect(existsSync(path("cleaned"))).toBe(true);
  expect(run("Write review summary", setup, { GITHUB_STEP_SUMMARY: path("summary") }).exitCode).toBe(0);
  expect(readFileSync(path("summary"), "utf8")).toContain("No review submitted");
  expect(run("Checkpoint published review", setup, { ACTIVITY_ID: delivery }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(path("sessions/.github-deliveries.json"), "utf8"))).toEqual([delivery]);
  expect(existsSync(path("sessions/.github-published-head"))).toBe(false);
  expect(gate(setup, { PR_STATE: "closed" })).toContain("SKIP=true");
  expect(gate(setup, { PR_STATE: "open" })).not.toContain("SKIP=true");
  writeFileSync(path("event.json"), JSON.stringify({ ...comment, comment: { id: 2 } }));
  expect(gate(setup, { PR_STATE: "closed" })).not.toContain("SKIP=true");
});

function commentApi(dir: string, body: string) {
  executable(dir, "gh", `#!/bin/sh
if [ "$2" != graphql ]; then echo write; exit; fi
echo "$4" >> "$RUNNER_TEMP/lookups"
echo '${JSON.stringify({ data: { node: { body } } })}'`);
}

test("a closed discussion absorbs older queued edits but keeps distinct edits within one second", () => {
  const setup = fixture(), env = { PR_STATE: "closed" };
  commentApi(setup.dir, "third");
  const edit = (body: string, second = 2, id = 1) => ({ ...comment, action: "edited", comment: { id, node_id: "C1", updated_at: `2026-12-10T00:00:0${second}Z`, body } });
  const queued = (payload: object) => {
    writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify(payload));
    return gate(setup, env);
  };
  const trigger = queued(edit("first")).match(/ACTIVITY_ID=(.+)/)![1];
  writeFileSync(join(setup.dir, "injected-deliveries.log"), trigger + "\n");
  const frame = (body: string) => "data: " + JSON.stringify({ event: "issue_comment", delivery: "same-second", writer: true, body: JSON.stringify(edit(body)) }) + "\n\n";
  writeFileSync(join(setup.dir, "sse.jsonl"), frame("first") + frame("second") + frame("third") + frame("second"));
  const hook = Bun.spawnSync(["bash", join(root, "scripts/review-hook.sh")], { env: { ...setup.env, ACTIVITY_ID: trigger }, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
  const messages = JSON.parse(hook.stdout.toString()).reason.split("\n").slice(1, -1);
  expect(messages.map((line: string) => JSON.parse(line).comment.body)).toEqual(["second", "third"]);
  expect(queued(edit("second"))).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "pr-closed"), "");
  expect(run("Checkpoint published review", setup, { ACTIVITY_ID: trigger }).exitCode).toBe(0);
  for (const payload of [edit("first"), edit("second"), edit("third"), edit("older", 1)]) expect(queued(payload)).toContain("SKIP=true");
  for (const payload of [edit("fourth"), edit("first", 3), edit("other comment", 1, 2), { ...edit("older", 1), sender: { ...writer, login: "other" } }]) {
    expect(queued(payload)).not.toContain("SKIP=true");
  }
});

test.each(["GUID", "legacy", "different editor"])("a repeated edit after an intervening change reaches the agent once per occurrence (%s)", broker => {
  const setup = fixture(), path = (file: string) => join(setup.dir, file);
  commentApi(setup.dir, "stop");
  const edit = (from: string, body: string) => ({ ...comment, action: "edited", comment: { id: 1, node_id: "C1", updated_at: "2026-12-10T00:00:00Z", body }, changes: { body: { from } } });
  const stop = edit("go", "stop"), go = edit("stop", "go");
  if (broker === "different editor") go.sender = { ...writer, login: "other" };
  const inject = (payload: typeof stop, sequence: number) => {
    const delivery = broker === "legacy" ? "f".repeat(40) : "webhook:" + sequence;
    writeFileSync(path("sse.jsonl"), "data: " + JSON.stringify({ event: "issue_comment", delivery, receivedAt: sequence, writer: true, body: JSON.stringify(payload) }) + "\n\n", { flag: "a" });
    const hook = Bun.spawnSync(["bash", join(root, "scripts/review-hook.sh")], { env: setup.env, stdin: Buffer.from('{"hook_event_name":"Stop"}') });
    expect(hook.exitCode, hook.stderr.toString()).toBe(0);
    return hook.stdout.length ? JSON.parse(hook.stdout.toString()).reason.split("\n").slice(1, -1).map((line: string) => JSON.parse(line).comment.body) : [];
  };
  expect(inject(stop, 1)).toEqual(["stop"]);
  expect(inject(go, 2)).toEqual(["go"]);
  expect(inject(stop, 1)).toEqual([]);
  writeFileSync(path("published-head"), "head\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  // If the stream ended at "go", a queued workflow still needs to deliver the current "stop".
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify(stop));
  expect(gate(setup)).not.toContain("SKIP=true");
  expect(inject(stop, 3)).toEqual(["stop"]);
  expect(inject(go, 2)).toEqual([]);
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  for (const payload of [stop, go, stop]) {
    writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify(payload));
    expect(gate(setup)).toContain("SKIP=true");
  }
  expect(readFileSync(path("lookups"), "utf8")).toBe("id=C1\nid=C1\n");
  executable(setup.dir, "gh", '#!/bin/sh\n[ "$2" != graphql ] || exit 1\necho write\n');
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify(go));
  expect(gate(setup)).not.toContain("SKIP=true");
});

test("a failed PR head read stays retryable instead of superseding", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'fix\\n'\n");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", "#!/bin/sh\nexit 1\n");
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "fix", conclusion: "success" }] }));
  const result = run("Publish PR review", setup);
  expect(result.exitCode).not.toBe(0);
  expect(existsSync(join(setup.dir, "superseded"))).toBe(false);
});

test("a published PR head checkpoints the tree it judged", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "injected-deliveries.log"), "");
  writeFileSync(join(setup.dir, "published-head"), "fix\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "sessions/.github-published-head"), "utf8")).toBe("fix\n");
});

test("merge requires this attempt's publication and stays pinned to its head", () => {
  const setup = fixture(), merged = join(setup.dir, "merge");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", merge: { method: "squash", subject: "Fix", body: "" } }));
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  api*) echo "open $LIVE_HEAD" ;;
  'pr merge '*) echo "$*" > "$RUNNER_TEMP/merge" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Merge PR", setup, { LIVE_HEAD: "head" }).exitCode).toBe(0);
  expect(existsSync(merged)).toBe(false);
  writeFileSync(join(setup.dir, "published-head"), "fix\n");
  expect(run("Merge PR", setup, { LIVE_HEAD: "head" }).exitCode).toBe(0);
  expect(existsSync(merged)).toBe(false);
  expect(run("Merge PR", setup, { LIVE_HEAD: "fix" }).exitCode).toBe(0);
  expect(readFileSync(merged, "utf8")).toContain("--match-head-commit fix");
});

test("a hosted review lets the scheduler keep a head it did not select", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'fix\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) printf 'open fix\\n' ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [], commits: [{ sha: "old", conclusion: "success" }, { sha: "fix", conclusion: "success" }] }));
  expect(run("Publish PR review", setup, { HEAD_SHA: "old", REVIEW_HOSTED: "true" }).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "superseded"))).toBe(true);
  expect(existsSync(join(setup.dir, "published-head"))).toBe(false);
});

test("a failed final head refresh preserves the verdict and reports the missing reconciliation", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .state'*) exit 1 ;;
  *'/check-runs/10 -X PATCH'*) cat > "$RUNNER_TEMP/published.json" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [] }));
  const result = run("Publish check run", setup);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("Could not refresh PR #7 before publication.");
  expect(JSON.parse(readFileSync(join(setup.dir, "published.json"), "utf8")).conclusion).toBe("success");
});

test("a new job cannot release a draft with another session's snapshot", () => {
  const setup = fixture({}), base = "https://github.com/owner/repo/pull";
  writeFileSync(join(setup.dir, "forked-prs"), `${base}/8\n`);
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *actions/artifacts/27*|"pr view "*) echo true ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Resolve the review target", setup, { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" }).exitCode).toBe(0);
  // The current session restores its own pending draft before the new snapshot is saved.
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), `${base}/9\n`);
  expect(run("Mark forked PRs ready", setup, { SNAPSHOT_ID: "27" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe(`${base}/9\n`);
});

test("a cache match counts for draft release on ordinary runs as well as retries", () => {
  expect(step("Mark forked PRs ready").env.RESTORED_CACHE).toBe("${{ steps.selected-cache.outputs.cache-matched-key != '' }}");
});

test.each(["workflow-artifacts", "github-actions-cache"])("a failed publication releases only drafts an earlier run left pending (%s)", storage => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "forked-prs"), "https://github.com/owner/repo/pull/8\n");
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "https://github.com/owner/repo/pull/9\n");
  executable(setup.dir, "gh", '#!/bin/sh\ncase "$1 $2" in\n  "pr view") echo true ;;\n  "pr ready") echo "$3" >> "$RUNNER_TEMP/ready" ;;\n  *) exit 1 ;;\nesac\n');
  const result = run("Mark forked PRs ready", setup, { SESSION_STORAGE_TYPE: storage, GITHUB_REF: "refs/heads/main",
    RESTORED_CACHE: String(storage === "github-actions-cache"), CACHE_HIT: "", SNAPSHOT_ID: "" });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("stay draft");
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe("https://github.com/owner/repo/pull/9\n");
  // The draft this run opened has no saved source session, so it stays draft for a manual release.
  expect(existsSync(join(setup.dir, "sessions/.github-pending-drafts"))).toBe(false);
});

test.each([
  ["", { SNAPSHOT_ID: "" }, false],
  ["forked-prs", { SNAPSHOT_ID: "27" }, true],
  ["forked-prs", { SNAPSHOT_ID: "", SAVED_REF: "saved-commit", SESSION_STORAGE_TYPE: "git-refs" }, true],
  ["forked-prs", { SNAPSHOT_ID: "", SAVED_REF: "", SESSION_STORAGE_TYPE: "git-refs" }, false],
  ["forked-prs", { SNAPSHOT_ID: "", CACHE_HIT: "true" }, true],
  ["forked-prs", { SNAPSHOT_ID: "", CACHE_HIT: "", SAVE_CACHE_OUTCOME: "success" }, false],
  ["sessions/.github-pending-drafts", { SNAPSHOT_ID: "" }, true],
  ["forked-prs", { SNAPSHOT_ID: "", CACHE_HIT: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/main" }, true],
  ["forked-prs", { SNAPSHOT_ID: "", CACHE_HIT: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/pull/7/merge" }, false],
  ["sessions/.github-pending-drafts", { CACHE_HIT: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/main" }, true],
  ["sessions/.github-pending-drafts", { CACHE_HIT: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/other" }, false],
  ["sessions/.github-pending-drafts", { CACHE_HIT: "", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/main" }, false],
  ["sessions/.github-pending-drafts", { CACHE_HIT: "", RESTORED_CACHE: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/main" }, true],
  ["sessions/.github-pending-drafts", { RESTORED_CACHE: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/other" }, false],
  ["forked-prs", { RESTORED_CACHE: "true", SESSION_STORAGE_TYPE: "github-actions-cache", GITHUB_REF: "refs/heads/main" }, false],
])("draft release accepts optional lists: %s", (file, extra, released) => {
  const setup = fixture(), url = "https://github.com/owner/repo/pull/8";
  if (file) writeFileSync(join(setup.dir, file), `${url}\n`);
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *actions/artifacts/27*) echo true ;;
  "pr view "*) echo true ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, extra as Record<string, string>).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "ready"))).toBe(released);
});

test.each([
  ["git-refs", { SESSION_REF: "refs/agent-sessions/abc123" },
    '**Agent trajectory** — [` pr-7 ` history](<https://github.com/owner/repo/commits/agent-sessions/abc123> "Snapshots saved for this conversation")'],
  ["workflow-artifacts", { ARTIFACT_ID: "42", ARTIFACT_RUN_ID: "10", RESTORED_CACHE_KEY: "older" },
    '**Agent trajectory** — [download ` pr-7 ` snapshot](https://github.com/owner/repo/actions/runs/10/artifacts/42 "Download the snapshot for this run")'],
  ["github-actions-cache", { SAVED_CACHE_KEY: "fresh", ARTIFACT_ID: "42", ARTIFACT_RUN_ID: "10" },
    '**Agent trajectory** — cache ` fresh ` ([all caches](https://github.com/owner/repo/actions/caches "Actions caches for this repository"))'],
  ["a restored cache", { RESTORED_CACHE_KEY: "older" },
    '**Agent trajectory** — cache ` older ` ([all caches](https://github.com/owner/repo/actions/caches "Actions caches for this repository"))'],
])("the summary links this run's session for %s", (_, extra, expected) => {
  const setup = fixture(), summary = join(setup.dir, "summary");
  writeFileSync(summary, "");
  expect(run("Link the session log", setup, { ...extra, GITHUB_STEP_SUMMARY: summary }).exitCode).toBe(0);
  expect(readFileSync(summary, "utf8")).toBe(`${expected}\n`);
});

test("the session link preserves punctuation in the ref path and the rendered key", () => {
  const setup = fixture(), summary = join(setup.dir, "summary"), key = "ref-release`v2`";
  expect(run("Link the session log", setup, { SESSION_REF: "refs/reviews#nightly/logs)/abc", SESSION_KEY: key, GITHUB_STEP_SUMMARY: summary }).exitCode).toBe(0);
  const html = Bun.markdown.html(readFileSync(summary, "utf8"));
  // jq 1.6 leaves the closing parenthesis literal. Both URI encodings must render the full link.
  const href = html.match(/href="([^"]+)"/)![1];
  expect(decodeURIComponent(new URL(href).pathname)).toBe("/owner/repo/commits/reviews#nightly/logs)/abc");
  expect(html).toContain(`<code>${key}</code>`);
});

test("the summary claims no session when this run saved or restored none", () => {
  const setup = fixture(), summary = join(setup.dir, "summary"), link = step("Link the session log");
  expect(link.if).toContain("env.SKIP != 'true'");
  expect(link.env.SAVED_CACHE_KEY).toContain("steps.saved-cache.outputs.cache-hit == 'true'");
  expect(link.env.ARTIFACT_ID).toContain("steps.extract-session.outcome == 'success'");
  expect(run("Link the session log", setup, { GITHUB_STEP_SUMMARY: summary }).exitCode).toBe(0);
  expect(readFileSync(summary, "utf8")).toBe("");
});

test("a merge-ref session cache leaves every draft pending", () => {
  const setup = fixture(), url = "https://github.com/owner/repo/pull/8";
  writeFileSync(join(setup.dir, "forked-prs"), `${url}\n`);
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), `${url}\n`);
  executable(setup.dir, "gh", "#!/bin/sh\nexit 1\n");
  const result = run("Mark forked PRs ready", setup, { SESSION_STORAGE_TYPE: "github-actions-cache", CACHE_HIT: "true", GITHUB_REF: "refs/pull/7/merge" });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("cannot be restored by another pull request");
  expect(existsSync(join(setup.dir, "ready"))).toBe(false);
  expect(readFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "utf8")).toBe(`${url}\n`);
});

test("new draft handoffs preserve pending drafts restored from the session", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "forked-prs"), "https://github.com/owner/repo/pull/8\n");
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "https://github.com/owner/repo/pull/9\n");
  const commands = step("Run codex review").run.slice(step("Run codex review").run.lastIndexOf('mkdir -p "$CODEX_HOME/sessions"'));
  expect(Bun.spawnSync(["bash", "-eo", "pipefail", "-c", commands], { env: { ...setup.env, AGENT: "true", ran: "1" } }).exitCode).toBe(0);
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *actions/artifacts/27*) echo true ;;
  "pr view "*) echo true ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SNAPSHOT_ID: "27" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe("https://github.com/owner/repo/pull/8\nhttps://github.com/owner/repo/pull/9\n");
});

test("an unfinished conversation saves its draft without acknowledging the request or releasing it", () => {
  const setup = fixture(), draft = "https://github.com/owner/repo/pull/8\n";
  const script = step("Run codex review").run;
  const finish = script.slice(script.lastIndexOf('mkdir -p "$CODEX_HOME/sessions"'));
  const fail = () => Bun.spawnSync(["bash", "-eo", "pipefail", "-c", finish], { env: { ...setup.env, AGENT: "true", ran: "0", REVIEW_SEPARATE_DISCUSSIONS: "true" } });
  expect(fail().exitCode).toBe(1);
  writeFileSync(join(setup.dir, "forked-prs"), draft);
  expect(fail().exitCode).toBe(0);
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toContain("save-drafts-only=true");
  expect(step("Mark forked PRs ready").env.SAVE_DRAFTS_ONLY).toBe("${{ steps.review.outputs.save-drafts-only }}");
  for (const name of ["Checkpoint published review", "Write review summary"]) expect(step(name).if).toContain("steps.review.outputs.save-drafts-only != 'true'");
  const held = run("Mark forked PRs ready", setup, { SAVE_DRAFTS_ONLY: "true", SAVED_REF: "snapshot" });
  expect(held.exitCode).toBe(1);
  expect(held.stdout.toString()).toContain("Conversation incomplete");
  const pending = join(setup.dir, "sessions/.github-pending-drafts");
  expect(existsSync(pending)).toBe(false);
  rmSync(join(setup.dir, "forked-prs"));
  expect(fail().exitCode).toBe(1);
  executable(setup.dir, "gh", '#!/bin/sh\ntouch "$RUNNER_TEMP/unexpected"\nexit 1\n');
  expect(run("Mark forked PRs ready", setup).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "unexpected"))).toBe(false);
  writeFileSync(join(setup.dir, "injected-deliveries.log"), "");
  const attempt = { AGENT: "true", REVIEW_SEPARATE_DISCUSSIONS: "true" };
  expect(run("Checkpoint published review", setup, { ...attempt, GITHUB_RUN_ID: "13" }).exitCode).toBe(0);
  expect(existsSync(pending)).toBe(false);
  expect(run("Checkpoint published review", setup, { ...attempt, GITHUB_RUN_ATTEMPT: "3" }).exitCode).toBe(0);
  expect(readFileSync(pending, "utf8")).toBe(draft);
  expect(readFileSync(join(setup.dir, "forked-prs"), "utf8")).toBe(draft);
});

test("a failed draft promotion leaves the prior receipt intact and a retry promotes each draft once", () => {
  const setup = fixture(), draft = "https://github.com/owner/repo/pull/8\n";
  const attempts = { AGENT: "true", REVIEW_SEPARATE_DISCUSSIONS: "true", ACTIVITY_ID: "current" };
  const receipt = join(setup.dir, "sessions/.github-deliveries.json"), published = join(setup.dir, "sessions/.github-published-head");
  const pending = join(setup.dir, "sessions/.github-pending-drafts");
  writeFileSync(join(setup.dir, "injected-deliveries.log"), "previous\ncurrent\n");
  writeFileSync(receipt, '["previous"]');
  writeFileSync(published, "previous-head\n");
  writeFileSync(join(setup.dir, "forked-prs"), draft);
  const stage = () => Bun.spawnSync(["bash", join(root, "scripts/conversation-drafts.sh"), "stage"], { env: { ...setup.env, ...attempts } });
  expect(stage().exitCode).toBe(0);
  executable(setup.dir, "sort", "#!/bin/sh\nexit 1\n");
  expect(run("Checkpoint published review", setup, attempts).exitCode).toBe(1);
  expect(readFileSync(receipt, "utf8")).toBe('["previous"]');
  expect(readFileSync(published, "utf8")).toBe("previous-head\n");
  expect(existsSync(pending)).toBe(false);
  rmSync(join(setup.dir, "sort"));
  expect(run("Checkpoint published review", setup, attempts).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual(["previous", "current"]);
  expect(readFileSync(pending, "utf8")).toBe(draft);
  expect(stage().exitCode).toBe(0);
  expect(run("Checkpoint published review", setup, attempts).exitCode).toBe(0);
  expect(readFileSync(pending, "utf8")).toBe(draft);
});

test("a consumed retry still releases its cached pending drafts", () => {
  const setup = fixture();
  executable(setup.dir, "gh", '#!/bin/sh\ncase "$*" in\n  *collaborators*) printf "write\\n" ;;\n  "pr view "*) echo true ;;\n  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;\n  *) exit 1 ;;\nesac\n');
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), JSON.stringify([delivery]));
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "https://github.com/owner/repo/pull/8\n");
  expect(gate(setup)).toContain("SKIP=true");
  expect(step("Mark forked PRs ready").if).toBe("steps.app-token.outputs.skip != 'true' && (always() && inputs.override-instructions == '')");
  expect(run("Mark forked PRs ready", setup, { SKIP: "true", SESSION_STORAGE_TYPE: "github-actions-cache",
    GITHUB_REF: "refs/heads/main", RESTORED_CACHE: "true", CACHE_HIT: "", SNAPSHOT_ID: "" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe("https://github.com/owner/repo/pull/8\n");
});

test("a draft stays draft when the saved session is not listed", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "forked-prs"), "https://github.com/owner/repo/pull/8\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *actions/artifacts/27*) echo false ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SNAPSHOT_ID: "27" }).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "ready"))).toBe(false);
  expect(readFileSync(join(setup.dir, "forked-prs"), "utf8")).toBe("https://github.com/owner/repo/pull/8\n");
});

test("draft release checks the exact snapshot with the job token and keeps the App token for readiness", () => {
  const setup = fixture(), url = "https://github.com/owner/repo/pull/8";
  writeFileSync(join(setup.dir, "forked-prs"), `${url}\n`);
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$1 $2" in
  "api repos/owner/repo/actions/artifacts/27") [ "$GH_TOKEN" = token ] && echo true ;;
  "pr view") [ -z "$GH_TOKEN" ] && echo true ;;
  "pr ready") [ -z "$GH_TOKEN" ] && echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SNAPSHOT_ID: "27", GH_TOKEN: "" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe(`${url}\n`);
});

test("drafts that are closed or already ready leave the pending list without a release attempt", () => {
  const setup = fixture(), base = "https://github.com/owner/repo/pull";
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), `${base}/3\n${base}/4\n${base}/8\n`);
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  "pr view ${base}/8 "*) echo true ;;
  "pr view "*) echo false ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SNAPSHOT_ID: "" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe(`${base}/8\n`);
  expect(existsSync(join(setup.dir, "sessions/.github-pending-drafts"))).toBe(false);
});

test("a new review cannot reuse a previous job's verdict or supersession marker", () => {
  const setup = fixture();
  for (const file of ["review.json", "superseded", "pr-closed", "published-head", "last-message.md"]) writeFileSync(join(setup.dir, file), "previous run");
  writeFileSync(join(setup.dir, "sessions", ".github-published-head"), "recorded head");
  executable(setup.dir, "bun", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "codex", `#!/bin/sh
for file in review.json superseded pr-closed published-head last-message.md; do
  [ ! -e "$RUNNER_TEMP/$file" ] || exit 19
done
touch "$RUNNER_TEMP/clean-at-start"
exit 23
`);
  const result = run("Run codex review", setup, {
    AGENT: "false", CODEX_BIN: join(setup.dir, "codex"), CODEX_RUNTIME: "", GITHUB_STEP_SUMMARY: join(setup.dir, "summary"),
  });
  expect(result.exitCode).toBe(1);
  expect(existsSync(join(setup.dir, "clean-at-start"))).toBe(true);
  expect(readFileSync(join(setup.dir, "sessions", ".github-published-head"), "utf8")).toBe("recorded head");
});
