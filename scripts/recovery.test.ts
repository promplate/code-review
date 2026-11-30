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
  const env = { ...process.env, SESSION_GIT_REMOTE: "", SESSION_GIT_DIR: "", REVIEW_HOSTED: "", PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, CODEX_HOME: dir, GITHUB_ACTION_PATH: root,
    GITHUB_REPOSITORY: "owner/repo", GITHUB_REPOSITORY_ID: "23", GITHUB_ENV: join(dir, "github-env"), GITHUB_OUTPUT: join(dir, "github-output"),
    GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_EVENT_NAME: "issue_comment", MODEL_NAME: "deepseek-flash", SESSION_KEY: "pr-7",
    PR_NUMBER: "7", HEAD_SHA: "head", CHECK_ID: "10", REVIEW_ACTIONS_TOKEN: "token", BOT_LOGIN: "reviewer[bot]", PR_AUTHOR: "writer", GITHUB_RUN_ID: "12", GITHUB_WORKFLOW: "review", GITHUB_SERVER_URL: "https://github.com",
    EYES_REACTION_ID: "", EYES_REACTION_PATH: "", DEFAULT_BRANCH: "main", DETAILS_URL: "" };
  return { dir, env };
}

function executable(dir: string, name: string, source: string) {
  writeFileSync(join(dir, name), source);
  chmodSync(join(dir, name), 0o755);
}

function run(name: string, setup: ReturnType<typeof fixture>, extraEnv: Record<string, string> = {}, cwd = root) {
  const script = step(name).run.replaceAll("${{ github.repository }}", "owner/repo").replaceAll("${{ runner.temp }}", setup.dir)
    .replaceAll("${{ github.event.repository.default_branch }}", "main").replaceAll("${{ steps.check.outputs.id }}", "10").replaceAll("${{ github.token }}", "token").replace(/\$\{\{[^}]+\}\}/g, "");
  return Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], { env: { ...setup.env, ...extraEnv }, cwd, timeout: 3000 });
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

function gitStore(setup: ReturnType<typeof fixture>) {
  if (setup.env.SESSION_GIT_REMOTE) return;
  const remote = join(setup.dir, "remote.git");
  expect(Bun.spawnSync(["git", "init", "--bare", "--quiet", remote]).exitCode).toBe(0);
  Object.assign(setup.env, { SESSION_GIT_REMOTE: remote, SESSION_GIT_DIR: join(setup.dir, "store.git") });
}

function output(setup: ReturnType<typeof fixture>) {
  return Object.fromEntries(readFileSync(setup.env.GITHUB_OUTPUT, "utf8").trim().split("\n").filter(Boolean).map(line => line.split("=")));
}

function saveGitSnapshot(setup: ReturnType<typeof fixture>, content = "complete session snapshot") {
  gitStore(setup);
  writeFileSync(setup.env.GITHUB_OUTPUT, "");
  expect(run("Restore Git session snapshot", setup, { GH_TOKEN: "token" }).exitCode).toBe(0);
  writeFileSync(join(setup.dir, "snapshot.bin"), content);
  writeFileSync(setup.env.GITHUB_OUTPUT, "");
  const saved = run("Save codex session", setup, { GH_TOKEN: "token" });
  expect(saved.stderr.toString()).not.toContain("fatal:");
  expect(saved.exitCode).toBe(0);
  return output(setup).snapshot;
}

function gate(setup: ReturnType<typeof fixture>, extraEnv: Record<string, string> = {}) {
  writeFileSync(join(setup.dir, "github-env"), "");
  const result = run("Skip activity another review already handled", setup, extraEnv);
  expect(result.exitCode).toBe(0);
  return readFileSync(join(setup.dir, "github-env"), "utf8");
}

afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a model catalog download discards a failed attempt's response", () => {
  const setup = fixture();
  executable(setup.dir, "gh", `#!/bin/sh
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
  expect(readFileSync(setup.env.GITHUB_OUTPUT, "utf8")).toBe("loaded=true\n");
});

test.each([false, true])("a missing model catalog preserves supplied configuration (existing catalog: %s)", (existing) => {
  const setup = fixture();
  const catalog = join(setup.dir, "models.json"), contents = '{"models":[{"slug":"setup-model"}]}';
  if (existing) writeFileSync(catalog, contents);
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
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
  expect(existsSync(setup.env.GITHUB_OUTPUT)).toBe(false);
  // The config keeps whatever catalog it names, since nothing points Codex at a file that never landed.
  expect(step("Fetch config files").id).toBe("catalog");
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
  executable(setup.dir, "gh", `#!/bin/sh\nprintf '%s' '{"token":"file"}'\n`);
  expect(run("Fetch config files", setup, { AUTH_FILE: ".github/auth.json", CATALOG_FILE: "", CATALOG: "", CODEX_AUTH: "" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "auth.json"), "utf8"))).toEqual({ token: "file" });
  expect(existsSync(setup.env.GITHUB_OUTPUT)).toBe(false);
});

test("a catalog path that neither the default branch nor this one has still fails", () => {
  const setup = fixture();
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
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
    executable(setup.dir, "gh", `#!/bin/sh
echo "$*" >> "$RUNNER_TEMP/requests"
echo 'gh: HTTP ${status}' >&2
exit 1
`);
    expect(run("Fetch config files", setup, { CATALOG_FILE: ".github/codex-models.json" }).exitCode).toBe(1);
    expect(readFileSync(join(setup.dir, "requests"), "utf8").trim().split("\n").length).toBe(status === 503 ? 8 : 1);
    expect(existsSync(join(setup.dir, "models.json"))).toBe(false);
  }
});

test.each([false, true])("config files preserve the model's session identity and reach Codex (literal override: %s)", (override) => {
  const setup = fixture({});
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "git", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "codex", "#!/bin/sh\necho codex-cli\n");
  executable(setup.dir, "gh", `#!/bin/sh
if [ "$*" = 'api users/reviewer[bot] --jq .id' ]; then echo 12345; exit 0; fi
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
  expect(run("Configure codex", setup, { ...inputs, ...emitted() }).exitCode).toBe(0);
  const home = emitted().CODEX_HOME;
  const config = Bun.TOML.parse(readFileSync(join(home, "config.toml"), "utf8"));
  expect(config.model).toBe(override ? "literal-model" : "file-model");
  expect(config.model_catalog_json).toBe(join(home, "models.json"));
  expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))).toEqual({ token: override ? "literal" : "file" });
  expect(JSON.parse(readFileSync(config.model_catalog_json as string, "utf8"))).toEqual({ models: override ? [{ slug: "literal-model" }] : [] });
  if (override) expect(existsSync(join(setup.dir, "requests"))).toBe(false);
});

test("queued PR webhooks resolve the current head while retaining their original activity", () => {
  for (const kind of ["pull_request_target", "pull_request_review"]) {
    const setup = fixture({ action: "synchronize", sender: writer, pull_request: { number: 7, head: { sha: "old" } } });
    const fresh = { number: 7, head: { sha: "new", ref: "feature", repo: { full_name: "owner/repo" } }, base: { ref: "main" }, user: writer };
    executable(setup.dir, "gh", `#!/bin/sh\n[ "$*" = "api repos/owner/repo/pulls/7" ] || exit 1\nprintf '%s' '${JSON.stringify(fresh)}'\n`);
    const before = readFileSync(join(setup.dir, "event.json"), "utf8");
    expect(run("Resolve the review target", setup, { GITHUB_EVENT_NAME: kind, CODEX_CONFIG: 'model = "deepseek-flash"' }).exitCode).toBe(0);
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toContain("HEAD_SHA=new\n");
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toContain("MODEL_NAME=deepseek-flash\n");
    expect(readFileSync(join(setup.dir, "github-env"), "utf8")).not.toContain("SKIP=true");
    expect(readFileSync(join(setup.dir, "event.json"), "utf8")).toBe(before);
  }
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
    return /ACTIVITY_ID=(\w+)/.exec(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" }))![1];
  };
  expect(idFor("A", "T1")).not.toBe(idFor("B", "T2"));
  // Restoring earlier text is still a later edit, not the original activity.
  expect(idFor("A", "T3")).not.toBe(idFor("A", "T1"));
  expect(idFor("A", "T1")).toBe(idFor("A", "T1"));
});

test("a synchronize retry requires a published checkpoint, including for older caches", () => {
  const setup = fixture({ action: "synchronize", pull_request: { number: 7, head: { sha: "old" } } });
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).not.toContain("SKIP=true");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  expect(gate(setup, { GITHUB_EVENT_NAME: "pull_request_target" })).toContain("SKIP=true");
});

test("every publication precedes checkpointing and Git snapshot publication, while merge waits follow it", () => {
  const index = (name: string) => steps.indexOf(step(name));
  const checkpoint = index("Checkpoint published review"), save = index("Save codex session");
  for (const name of ["Publish check run", "Publish other commit verdicts", "Publish PR review", "Finish PR reactions", "Write review summary"]) expect(index(name)).toBeLessThan(checkpoint);
  expect(checkpoint).toBeLessThan(save);
  expect(save).toBeLessThan(index("Merge PR"));
  expect(step("Checkpoint published review").if).not.toMatch(/always\(|failure\(/);
  expect(step("Save codex session").if).not.toMatch(/always\(|failure\(/);
  expect(step("Save codex session")["continue-on-error"]).toBe(true);
  expect(step("Save codex session").run).toContain('scripts/session-git.sh" save');
  expect(steps.some((entry: any) => entry.name === "Drop older session snapshots")).toBe(false);
  expect(steps.filter((entry: any) => entry.uses?.startsWith("actions/upload-artifact")).map((entry: any) => entry.with.name)).toEqual(["agent-debug-events"]);
  // A failed publication skips the snapshot, but earlier saved drafts can still be released.
  expect(step("Mark forked PRs ready").if).toBe("steps.app-token.outputs.skip != 'true' && (always())");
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
  console.log(JSON.stringify({ artifacts: artifacts.filter(artifact => artifact.name === name) }));
} else {
  const id = Number(endpoint.split("/").at(-1)), found = artifacts.find(artifact => artifact.id === id);
  if (!found) process.exit(1);
  if (args.includes("DELETE")) process.exit(1);
  console.log(JSON.stringify(found));
}
`);
  writeFileSync(artifacts, "[]");
  const lookup = (runId: string, extraEnv: Record<string, string> = {}) => {
    writeFileSync(output, "");
    expect(run("Find codex session snapshot", setup, { GH_TOKEN: "token", GITHUB_RUN_ID: runId, ...extraEnv }).exitCode).toBe(0);
    return Object.fromEntries(readFileSync(output, "utf8").trimEnd().split("\n").map(line => line.split("=")));
  };
  const artifact = (id: number, name: string, runId: number, second: number, repo = 23, expired = false) =>
    ({ id, name, expired, created_at: `2026-11-13T00:00:${String(second).padStart(2, "0")}Z`, workflow_run: { id: runId, head_repository_id: repo } });
  return { setup, lookup, artifact,
    write: (entries: ReturnType<typeof artifact>[]) => writeFileSync(artifacts, JSON.stringify(entries)),
    read: () => JSON.parse(readFileSync(artifacts, "utf8")) };
}

test("main → merge ref → main restores the latest complete snapshot before deduplication", () => {
  const { setup, lookup, artifact, write, read } = sessionSnapshots();
  const restore = "Restore codex session";
  // Git carries the same archive, and the legacy fallback still precedes consumption.
  expect(step("Save codex session").run).toContain('"$RUNNER_TEMP/snapshot.bin"');
  expect(step("Find codex session snapshot").if).toContain("steps.git-session.outputs.found == 'false'");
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
  expect(read()).toEqual([initial, orphan, other]);
  write([initial, orphan, review, other, fork, expired]);
  expect(run("Find codex session snapshot", setup, { GH_TOKEN: "token", FAIL_LIST: first.name + "-next" }).exitCode).not.toBe(0);
  expect(read()).toEqual([initial, orphan, review, other, fork, expired]);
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

test("legacy artifact names and both old upload slots remain readable without new uploads", () => {
  const { lookup, artifact, write } = sessionSnapshots();
  const primary = lookup("10").name, oldName = primary.replace("agent-session-", "code-review-session-");
  const first = artifact(20, oldName, 10, 10), second = artifact(19, oldName + "-next", 10, 11);
  write([first, second]);
  expect(lookup("11").id).toBe("19");
  write([first, second, artifact(21, primary, 12, 12)]);
  expect(lookup("13").id).toBe("21");
});

test("a fork retries the download only after the opener prunes its selected snapshot", () => {
  const { setup, lookup, artifact, write, read } = sessionSnapshots();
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
  // An older deployed action can still prune during migration; retry only after that removal.
  write([next]);
  mkdirSync(join(setup.dir, "fork"));
  expect(retry().exitCode).toBe(0);
  expect(readFileSync(output, "utf8")).toContain("id=19\nrun-id=11\n");
  expect(existsSync(join(setup.dir, "fork"))).toBe(false);
});

test("a child only forks a downloaded session after it unpacks", () => {
  const setup = fixture(), decrypt = step("Extract the session to fork");
  const output = join(setup.dir, "github-output"), fork = join(setup.dir, "fork");
  const key = step("Run codex review").env.FORK_KEY;
  expect(key).toBe(`\${{ ((steps.${decrypt.id}.outputs.restored == 'true' || steps.verify-fork.outputs.restored == 'true') && steps.check.outputs.fork-key) || '' }}`);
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
  const restore = review.slice(review.indexOf("# Seed the hook receipts"), review.indexOf('if [ "$AGENT" = true ]; then'));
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
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "utf8"))).toEqual(["cached-event", delivery]);
  expect(gate(setup)).toContain("SKIP=true");
  rmSync(receipts);
  expect(initialize().exitCode).toBe(0);
  expect(hook().stdout.toString()).toBe("");
});

for (const failed of ["Publish check run", "Publish other commit verdicts", "Publish PR review", ""]) {
  test(`publication ${failed ? `failure in ${failed} stays replayable` : "success checkpoints consumed activity"}`, () => {
    const setup = fixture();
    const path = (file: string) => join(setup.dir, file);
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in *'pulls/7 --jq .head.sha'*) printf 'head\\n'; exit 0 ;; *) if [ "$FAIL_STAGE" = "$STAGE" ] && [ -n "$STAGE" ]; then exit 1; fi ;; esac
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

test("success reviews keep useful text and omit empty comments", () => {
  const text = "Disabling built-in filtering also disables DOM sorting for custom items.";
  const earlier = [{ user: { login: "reviewer[bot]" }, state: "COMMENTED", body: text }];
  for (const [author, reviews, summary, expected] of [
    ["writer", [], text, { event: "APPROVE", body: text }],
    ["writer", [], "", { event: "APPROVE" }],
    ["writer", [], " \n", { event: "APPROVE" }],
    ["reviewer[bot]", [], text, { event: "COMMENT", body: text }],
    ["reviewer[bot]", earlier, text, null],
    ["reviewer[bot]", [], "", null],
    ["reviewer[bot]", earlier, " \n", null],
  ] as const) {
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha'*) printf 'head\\n' ;;
  *'api graphql'*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' ;;
  *'/reviews?'*) printf '%s\\n' '${JSON.stringify(reviews)}' ;;
  *'/files?'*) printf '[]\\n' ;;
  *'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary, annotations: [], commits: [{ sha: "head", conclusion: "success" }] }));
    expect(run("Publish PR review", setup, { PR_AUTHOR: author }).exitCode).toBe(0);
    const posted = existsSync(join(setup.dir, "posted.json")) ? JSON.parse(readFileSync(join(setup.dir, "posted.json"), "utf8")) : null;
    expect(posted).toEqual(expected && { ...expected, commit_id: "head" });
  }
});

test("a failure review does not reopen a thread an unresolved review already covers", () => {
  for (const row of [
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0],
    [false, null, "reviewer", "CHANGES_REQUESTED", false, 0],
    [true, 12, "reviewer", "CHANGES_REQUESTED", true, 1],
    [false, 13, "reviewer", "CHANGES_REQUESTED", true, 1],
    [false, 12, "another-reviewer", "CHANGES_REQUESTED", true, 1],
    // A standing approval says nothing about the open finding, so the change request is restated.
    [false, 12, "reviewer", "APPROVED", true, 0],
    // A second run of the same head with nothing new to say keeps the standing change request as it is.
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0, "Boom", "head"],
    [false, 12, "reviewer", "CHANGES_REQUESTED", false, 0, "Boom", "head", "before-ci"],
    [false, 12, "reviewer", "CHANGES_REQUESTED", true, 0, "Boom", "before-ci", "before-ci"],
  ] as const) {
    const [resolved, line, login, last, posted, comments, summary = "", commit = "", original = "head"] = row;
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha'*) printf 'head\\n' ;;
  *'/reviews?'*) printf '%s\\n' '${JSON.stringify([{ user: { login: "reviewer[bot]" }, state: last, body: "", commit_id: commit }])}' ;;
  *'/files?'*) printf '%s\\n' '{"a.py":[[10,14]]}' ;;
  *'api graphql'*) printf '%s\\n' '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"isResolved":${resolved},"path":"a.py","line":${line},"comments":{"nodes":[{"author":{"login":"${login}"},"body":"Boom"}]}}]}}}}}' ;;
  *'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp "$1" "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
    const commits = [{ sha: "head", conclusion: "failure" }];
    if (original !== "head") commits.unshift({ sha: original, conclusion: "success" });
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "failure", summary, annotations: [{ path: "a.py", line: 12, level: "failure", message: "Boom" }], commits }));
    expect(run("Publish PR review", setup, { HEAD_SHA: original, GITHUB_EVENT_NAME: "pull_request_target" }).exitCode).toBe(0);
    const published = join(setup.dir, "posted.json");
    expect(existsSync(published)).toBe(posted);
    if (posted) {
      const review = JSON.parse(readFileSync(published, "utf8"));
      expect(review.comments).toHaveLength(comments);
      if (!comments) expect(review).toEqual({ event: "REQUEST_CHANGES", body: "Boom", comments: [], commit_id: "head" });
    }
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

test("Git restoration carries the complete archive and receipts before deduplication and can seed a fork", () => {
  const setup = fixture();
  gitStore(setup);
  executable(setup.dir, "gh", "#!/bin/sh\nprintf 'write\\n'\n");
  const history = Buffer.from('tool output\r\n旧结果\ninvalid record with no trailing newline');
  writeFileSync(join(setup.dir, "sessions/history.jsonl"), history);
  writeFileSync(join(setup.dir, "last-thread-id"), "root-thread\n");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), JSON.stringify([delivery]));
  expect(run("Restore Git session snapshot", setup).exitCode).toBe(0);
  expect(output(setup).found).toBe("false");
  expect(run("Archive codex session", setup, { ENCRYPT_SNAPSHOTS: "false" }).exitCode).toBe(0);
  expect(run("Save codex session", setup).exitCode).toBe(0);
  const snapshot = output(setup).snapshot;
  for (const file of ["sessions", "last-thread-id", "check-runs.jsonl", "snapshot.bin"]) rmSync(join(setup.dir, file), { recursive: true, force: true });
  expect(run("Restore Git session snapshot", setup).exitCode).toBe(0);
  expect(output(setup)).toMatchObject({ found: "true", snapshot });
  expect(run("Extract codex session", setup).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "sessions/history.jsonl"))).toEqual(history);
  expect(gate(setup)).toContain("SKIP=true");
  writeFileSync(setup.env.GITHUB_OUTPUT, "");
  expect(run("Restore Git session to fork", setup, { FORK_KEY: "pr-7" }).exitCode).toBe(0);
  expect(output(setup).found).toBe("true");
  expect(run("Extract the session to fork", setup).exitCode).toBe(0);
  expect(output(setup).restored).toBe("true");
  expect(readFileSync(join(setup.dir, "fork/sessions/history.jsonl"))).toEqual(history);
});

test("failed Git reads or invalid current archives cannot select the legacy fallback", () => {
  const setup = fixture();
  gitStore(setup);
  expect(run("Restore Git session snapshot", setup, { SESSION_GIT_REMOTE: join(setup.dir, "absent.git") }).exitCode).not.toBe(0);
  expect(existsSync(join(setup.dir, "session-state.json"))).toBe(false);
  // Reset the private Git directory after the intentionally different source.
  rmSync(setup.env.SESSION_GIT_DIR, { recursive: true, force: true });
  saveGitSnapshot(setup, "not a valid snapshot archive");
  expect(run("Restore Git session snapshot", setup).exitCode).toBe(0);
  expect(output(setup).found).toBe("true");
  expect(run("Extract codex session", setup).exitCode).not.toBe(0);
  expect(step("Find codex session snapshot").if).toContain("steps.git-session.outputs.found == 'false'");
  expect(step("Find the session to fork").if).toContain("steps.git-fork.outputs.found == 'false'");
  expect(step("Restore legacy session cache").if).toContain("steps.snapshot.outcome == 'success'");
  expect(step("Restore the legacy session to fork").if).toContain("steps.fork-snapshot.outcome == 'success'");
});

test("snapshot save failure restores the previous checkpoint and replays newer activity", () => {
  const setup = fixture();
  executable(setup.dir, "gh", "#!/bin/sh\nprintf 'write\\n'\n");
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), "[]");
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  cpSync(join(setup.dir, "sessions"), join(setup.dir, "saved"), { recursive: true });
  writeFileSync(join(setup.dir, "injected-deliveries.log"), delivery + "\n");
  expect(run("Checkpoint published review", setup).exitCode).toBe(0);
  expect(gate(setup)).toContain("SKIP=true");
  // A failed save leaves the previous snapshot intact; a later runner restores only that snapshot.
  rmSync(join(setup.dir, "sessions"), { recursive: true });
  cpSync(join(setup.dir, "saved"), join(setup.dir, "sessions"), { recursive: true });
  expect(gate(setup)).not.toContain("SKIP=true");
});

test("a handoff cannot checkpoint an intermediate verdict as the successor's annotated review", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "old\n");
  writeFileSync(join(setup.dir, "injected-deliveries.log"), "");
  expect(run("Checkpoint published review", setup, { SUPERSEDED: "true" }).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "sessions/.github-published-head"))).toBe(false);
});

test("publication detects a head that moved after the last SSE frame", () => {
  for (const hasRun of [true, false]) {
    const setup = fixture();
    executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
    executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha') printf 'newer\\n' ;;
  *'/actions/runs?head_sha=newer'*) [ "$GH_TOKEN" = token ] && printf '${hasRun}\\n' ;;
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

test("a hosted review closes its own check without publishing a verdict", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha'*) printf 'newer\\n' ;;
  *'/check-runs/10 -X PATCH'*) cat > "$RUNNER_TEMP/published.json" ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "Reviewed", commits: [{ sha: "head", conclusion: "success" }], annotations: [] }));
  expect(run("Publish check run", setup, { REVIEW_HOSTED: "true" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.dir, "published.json"), "utf8")).conclusion).toBe("neutral");
});

test("other commit verdicts trust only this App's completed conclusion", () => {
  for (const existing of [0, 1]) {
    const setup = fixture();
    const completed = { status: "completed", conclusion: "success", app: { slug: "reviewer" } };
    const pages = [{ check_runs: [
      { ...completed, app: { slug: "other" } },
      { ...completed, conclusion: "neutral" },
      { ...completed, status: "in_progress", conclusion: null },
    ] }, { check_runs: existing ? [completed] : [] }].map(page => JSON.stringify(page)).join("\n");
    executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *' --slurp'*) echo 'unknown flag: --slurp' >&2; exit 1 ;;
  *'check-runs?check_name=code-review'*' --paginate'*) printf '%s\\n' '${pages}' ;;
  *'/check-runs --input'*) cat > "$RUNNER_TEMP/created.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
    writeFileSync(join(setup.dir, "check-runs.jsonl"), "");
    writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ summary: "PR summary", commits: [{ sha: "head", conclusion: "success" }, { sha: "child", conclusion: "failure" }], annotations: [] }));
    expect(run("Publish other commit verdicts", setup, { SUPERSEDED: "false" }).exitCode).toBe(0);
    const created = join(setup.dir, "created.json");
    expect(existsSync(created)).toBe(existing === 0);
    if (existing === 0) {
      const payload = JSON.parse(readFileSync(created, "utf8"));
      expect(payload.conclusion).toBe("failure");
      expect(payload.output.summary).toBe("This commit introduced a must-fix defect.");
      expect(payload.details_url).toBe("https://github.com/owner/repo/actions/runs/12");
    }
  }
});

test("a CI autofix past the reviewed head keeps that head's check annotation-free", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'tree\\n'\n");
  executable(setup.dir, "sleep", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha'*) printf 'head\\n' ;;
  *'/actions/runs?head_sha=tree'*) printf 'false\\n' ;;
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
  *'/pulls/7 --jq .head.sha'*) printf 'newer\\n' ;;
  *'/reviews --input'*) cat > "$RUNNER_TEMP/posted.json" ;;
  *) cat > /dev/null; printf '{}\\n' ;;
esac
`);
  writeFileSync(join(setup.dir, "review.json"), JSON.stringify({ conclusion: "success", summary: "Reviewed", annotations: [] }));
  expect(run("Publish PR review", setup).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "superseded"))).toBe(true);
  expect(existsSync(join(setup.dir, "posted.json"))).toBe(false);
});

test("a review pins to the PR head its verdict covers, not the run's original head", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'fix\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha'*) printf 'fix\\n' ;;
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
  *'/pulls/7 --jq .head.sha'*) printf 'old\\n' ;;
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
  *'/pulls/7 --jq .head.sha'*) if [ -f "$RUNNER_TEMP/pushed" ]; then echo newer; else echo head; fi ;;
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

test("a hosted review lets the scheduler keep a head it did not select", () => {
  const setup = fixture();
  executable(setup.dir, "git", "#!/bin/sh\nprintf 'fix\\n'\n");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *'/pulls/7 --jq .head.sha'*) printf 'fix\\n' ;;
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
  *'/pulls/7 --jq .head.sha') exit 1 ;;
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
  expect(run("Mark forked PRs ready", setup, { SESSION_SNAPSHOT: saveGitSnapshot(setup) }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe(`${base}/9\n`);
});

test("a failed publication releases only drafts an earlier run left pending", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "forked-prs"), "https://github.com/owner/repo/pull/8\n");
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "https://github.com/owner/repo/pull/9\n");
  executable(setup.dir, "gh", '#!/bin/sh\ncase "$1 $2" in\n  "pr view") echo true ;;\n  "pr ready") echo "$3" >> "$RUNNER_TEMP/ready" ;;\n  *) exit 1 ;;\nesac\n');
  const result = run("Mark forked PRs ready", setup, { SESSION_SNAPSHOT: "" });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("stay draft");
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe("https://github.com/owner/repo/pull/9\n");
  // The draft this run opened has no saved source session, so it stays draft for a manual release.
  expect(existsSync(join(setup.dir, "sessions/.github-pending-drafts"))).toBe(false);
});

test.each([
  ["", { SESSION_SNAPSHOT: "" }, false],
  ["forked-prs", { SESSION_SNAPSHOT: "save" }, true],
  ["sessions/.github-pending-drafts", { SESSION_SNAPSHOT: "" }, true],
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
  if (extra.SESSION_SNAPSHOT === "save") extra = { SESSION_SNAPSHOT: saveGitSnapshot(setup) };
  expect(run("Mark forked PRs ready", setup, extra as Record<string, string>).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "ready"))).toBe(released);
});

test("new draft handoffs preserve pending drafts restored from the session", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "forked-prs"), "https://github.com/owner/repo/pull/8\n");
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "https://github.com/owner/repo/pull/9\n");
  const commands = step("Run codex review").run.slice(step("Run codex review").run.lastIndexOf('mkdir -p "$CODEX_HOME/sessions"'));
  expect(Bun.spawnSync(["bash", "-eo", "pipefail", "-c", commands], { env: { ...setup.env, AGENT: "true" } }).exitCode).toBe(0);
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *actions/artifacts/27*) echo true ;;
  "pr view "*) echo true ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SESSION_SNAPSHOT: saveGitSnapshot(setup) }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe("https://github.com/owner/repo/pull/8\nhttps://github.com/owner/repo/pull/9\n");
});

test("a consumed retry still releases its cached pending drafts", () => {
  const setup = fixture();
  executable(setup.dir, "gh", '#!/bin/sh\ncase "$*" in\n  *collaborators*) printf "write\\n" ;;\n  "pr view "*) echo true ;;\n  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;\n  *) exit 1 ;;\nesac\n');
  writeFileSync(join(setup.dir, "sessions/.github-deliveries.json"), JSON.stringify([delivery]));
  writeFileSync(join(setup.dir, "sessions/.github-published-head"), "head\n");
  writeFileSync(join(setup.dir, "sessions/.github-pending-drafts"), "https://github.com/owner/repo/pull/8\n");
  expect(gate(setup)).toContain("SKIP=true");
  expect(step("Mark forked PRs ready").if).toBe("steps.app-token.outputs.skip != 'true' && (always())");
  expect(run("Mark forked PRs ready", setup, { SKIP: "true", SESSION_SNAPSHOT: "" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe("https://github.com/owner/repo/pull/8\n");
});

test("a draft stays draft when the saved Git session has been superseded", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "forked-prs"), "https://github.com/owner/repo/pull/8\n");
  const snapshot = saveGitSnapshot(setup, "first snapshot");
  saveGitSnapshot(setup, "newer snapshot");
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *actions/artifacts/27*) echo false ;;
  "pr ready "*) echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SESSION_SNAPSHOT: snapshot }).exitCode).toBe(0);
  expect(existsSync(join(setup.dir, "ready"))).toBe(false);
  expect(readFileSync(join(setup.dir, "forked-prs"), "utf8")).toBe("https://github.com/owner/repo/pull/8\n");
});

test("draft release verifies Git with the job token and keeps the App token for readiness", () => {
  const setup = fixture(), url = "https://github.com/owner/repo/pull/8";
  writeFileSync(join(setup.dir, "forked-prs"), `${url}\n`);
  const snapshot = saveGitSnapshot(setup), git = Bun.which("git")!;
  executable(setup.dir, "git", `#!/bin/sh\n[ "$GH_TOKEN" = token ] || exit 31\nexec '${git}' "$@"\n`);
  executable(setup.dir, "gh", `#!/bin/sh
case "$1 $2" in
  "api repos/owner/repo/actions/artifacts/27") [ "$GH_TOKEN" = token ] && echo true ;;
  "pr view") [ -z "$GH_TOKEN" ] && echo true ;;
  "pr ready") [ -z "$GH_TOKEN" ] && echo "$3" >> "$RUNNER_TEMP/ready" ;;
  *) exit 1 ;;
esac
`);
  expect(run("Mark forked PRs ready", setup, { SESSION_SNAPSHOT: snapshot, GH_TOKEN: "" }).exitCode).toBe(0);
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
  expect(run("Mark forked PRs ready", setup, { SESSION_SNAPSHOT: "" }).exitCode).toBe(0);
  expect(readFileSync(join(setup.dir, "ready"), "utf8")).toBe(`${base}/8\n`);
  expect(existsSync(join(setup.dir, "sessions/.github-pending-drafts"))).toBe(false);
});

test("a new review cannot reuse a previous job's verdict or supersession marker", () => {
  const setup = fixture();
  for (const file of ["review.json", "superseded", "published-head", "last-message.md"]) writeFileSync(join(setup.dir, file), "previous run");
  writeFileSync(join(setup.dir, "sessions", ".github-published-head"), "recorded head");
  executable(setup.dir, "bun", "#!/bin/sh\nexit 0\n");
  executable(setup.dir, "gh", `#!/bin/sh
for file in review.json superseded published-head last-message.md; do
  [ ! -e "$RUNNER_TEMP/$file" ] || exit 19
done
touch "$RUNNER_TEMP/clean-at-start"
exit 23
`);
  const result = run("Run codex review", setup, { AGENT: "false" });
  expect(result.exitCode).toBe(1);
  expect(existsSync(join(setup.dir, "clean-at-start"))).toBe(true);
  expect(readFileSync(join(setup.dir, "sessions", ".github-published-head"), "utf8")).toBe("recorded head");
});

test.each([
  { GITHUB_REF: "refs/heads/agent-sessions", body: {} },
  { GITHUB_REF: "refs/heads/main", body: { ref: "refs/heads/agent-sessions" } },
  { GITHUB_REF: "refs/heads/main", body: { client_payload: { ref: "refs/heads/agent-sessions" } } },
  { GITHUB_REF: "refs/heads/main", body: { client_payload: { branch: "agent-sessions" } } },
  { GITHUB_REF: "refs/heads/main", body: { pull_request: { head: { ref: "agent-sessions" } } } },
  { GITHUB_REF: "refs/heads/main", body: { pull_request: { base: { ref: "agent-sessions" } } } },
  { GITHUB_REF: "refs/heads/main", body: { repository: { default_branch: "agent-sessions" } } },
])("reserved storage refs stop before OIDC or App-token requests (%j)", ({ GITHUB_REF, body }) => {
  const setup = fixture(body), app = steps.find((entry: any) => entry.id === "app-token");
  executable(setup.dir, "curl", '#!/bin/sh\ntouch "$RUNNER_TEMP/asked-for-token"\nexit 1\n');
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", app.run], {
    env: { ...setup.env, GITHUB_REF, ACTIONS_ID_TOKEN_REQUEST_URL: "" },
  });
  expect(result.exitCode).toBe(0);
  expect(output(setup).skip).toBe("true");
  expect(existsSync(join(setup.dir, "asked-for-token"))).toBe(false);
});

test.each(["head", "base"] as const)("resolved PR %s cannot select the storage branch", side => {
  const setup = fixture({}), pr = { number: 7, user: writer, head: { sha: "a".repeat(40), ref: "feature", repo: { full_name: "owner/repo" } }, base: { ref: "main" } };
  pr[side].ref = "agent-sessions";
  executable(setup.dir, "gh", `#!/bin/sh\nprintf '%s' '${JSON.stringify(pr)}'\n`);
  expect(run("Resolve the review target", setup, { DISPATCHED_PR: "7" }).exitCode).toBe(0);
  expect(readFileSync(setup.env.GITHUB_ENV, "utf8")).toContain("SKIP=true");
});

test("a dispatched PR resolves its current head without reading an obsolete payload SHA", () => {
  const setup = fixture({ client_payload: { pr: 7, sha: "obsolete" } });
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  "api repos/owner/repo/pulls/7") echo '{"number":7,"user":{"login":"writer"},"head":{"sha":"current","ref":"feature","repo":{"full_name":"owner/repo"}},"base":{"ref":"main"}}' ;;
  *) echo "$*" > "$RUNNER_TEMP/unexpected-api"; exit 1 ;;
esac
`);
  expect(run("Resolve the review target", setup, { DISPATCHED_PR: "7", DISPATCHED_SHA: "obsolete" }).exitCode).toBe(0);
  expect(readFileSync(setup.env.GITHUB_ENV, "utf8")).toContain("HEAD_SHA=current");
  expect(existsSync(join(setup.dir, "unexpected-api"))).toBe(false);
});

test.each(["storage", "code-with-marker", "ordinary-parent"])("SHA-only dispatch distinguishes storage from %s", kind => {
  const setup = fixture({ client_payload: { sha: "a".repeat(40) } });
  const marker = Bun.spawnSync(["git", "hash-object", "--stdin"], { stdin: Buffer.from("code-review-session-store-v1\n") }).stdout.toString().trim();
  const tree = { truncated: false, tree: [
    { path: "session-store-version", mode: "100644", type: "blob", sha: marker },
    { path: "b".repeat(64), mode: "040000", type: "tree", sha: "c".repeat(40) },
    ...(kind === "code-with-marker" ? [{ path: "code.ts", mode: "100644", type: "blob", sha: "d".repeat(40) }] : []),
  ] };
  const commit = { parents: kind === "ordinary-parent" ? [{ sha: "e".repeat(40) }] : [], tree: { sha: "f".repeat(40) } };
  executable(setup.dir, "gh", `#!/bin/sh
case "$*" in
  *git/commits/*) printf '%s' '${JSON.stringify(commit)}' ;;
  *git/trees/*) printf '%s' '${JSON.stringify(tree)}' ;;
  *) exit 1 ;;
esac
`);
  const result = run("Resolve the review target", setup, { GITHUB_EVENT_NAME: "repository_dispatch", GITHUB_REF_NAME: "main", DISPATCHED_SHA: "a".repeat(40) });
  expect(result.exitCode).toBe(0);
  expect(readFileSync(setup.env.GITHUB_ENV, "utf8").includes("SKIP=true")).toBe(kind === "storage");
  expect(steps.indexOf(step("Resolve the review target"))).toBeLessThan(steps.indexOf(steps.find((entry: any) => entry.uses?.startsWith("actions/checkout"))));
});

test("code checkout and later fetches omit the session branch while retaining complete review history", () => {
  const setup = fixture(), source = checkout({ "code.ts": "initial\n" });
  gitStore(setup);
  saveGitSnapshot(setup);
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", ...args]);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git(source, "branch", "-M", "main");
  const initial = git(source, "rev-parse", "HEAD");
  writeFileSync(join(source, "code.ts"), "main\n");
  git(source, "commit", "-qam", "main change");
  git(source, "checkout", "-qb", "feature");
  writeFileSync(join(source, "code.ts"), "feature\n");
  git(source, "commit", "-qam", "feature change");
  const head = git(source, "rev-parse", "HEAD");
  git(source, "push", setup.env.SESSION_GIT_REMOTE, "main", "feature");
  const target = join(setup.dir, "checkout");
  git(setup.dir, "clone", "--quiet", "--depth=1", "--single-branch", "--branch", "feature", `file://${setup.env.SESSION_GIT_REMOTE}`, target);
  const storedBlob = git(source, "--git-dir", setup.env.SESSION_GIT_REMOTE, "ls-tree", "-r", "agent-sessions").split("\n").find(line => line.endsWith("/000000"))!.split(/\s+/)[2];
  const checkoutStep = steps.find((entry: any) => entry.uses?.startsWith("actions/checkout"));
  expect(checkoutStep.with["fetch-depth"]).toBe(1);
  const result = run("Fetch review history", setup, { HEAD_SHA: head, BASE: "main", DEFAULT_BRANCH: "main" }, target);
  expect(result.stderr.toString()).not.toContain("fatal:");
  expect(result.exitCode).toBe(0);
  expect(git(target, "rev-parse", "--is-shallow-repository")).toBe("false");
  expect(git(target, "rev-parse", `${initial}^{commit}`)).toBe(initial);
  expect(git(target, "rev-parse", "origin/main")).toBe(git(source, "rev-parse", "main"));
  git(target, "fetch", "origin");
  expect(git(target, "for-each-ref", "--format=%(refname)")).not.toContain("agent-sessions");
  expect(Bun.spawnSync(["git", "-C", target, "cat-file", "-e", storedBlob]).exitCode).not.toBe(0);
});
