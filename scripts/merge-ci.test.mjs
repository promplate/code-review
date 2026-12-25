import { describe, expect, test } from "bun:test";
import { evaluateCI } from "./merge-ci.mjs";

const head = "24eb6528ef147f36da1f862e52c6d1b001861b29", repository = "promplate/platform", server = "https://github.com";
const root = server + "/" + repository + "/actions/runs/";
const ownJob = { id: 160056555322, detailsURL: root + "51773582102/job/160056555322" };
const review = { appId: 5504457, slug: "muspi-merol-review", detailsURL: ownJob.detailsURL + "?pr=3184&attempt=1" };
const app = { id: 15368, slug: "github-actions" };
const check = (id, name, status = "completed", conclusion = "success", run = 51773582115) => ({
  id, name, status, conclusion, head_sha: head, app, details_url: root + run + "/job/" + id,
});
// Actual exact #3184 check and invocation IDs from GitHub. The test replays
// the observed state at merge (check in_progress), then its terminal success.
const pendingJob = 160059128197;
const actual = [
  check(160056555322, "agent / agent", "in_progress", null, 51773582102),
  { ...check(160056680148, "code-review"), app: { id: review.appId, slug: review.slug }, details_url: review.detailsURL },
  check(pendingJob, "check", "in_progress", null),
  check(160059130127, "capture", "completed", "skipped"),
  check(160059130546, "publish", "completed", "skipped"),
  check(160059131539, "optimize", "completed", "skipped"),
  check(160059197345, "live-fixture", "completed", "skipped"),
  check(160056046687, "format", "completed", "success", 51773435632),
];
function fixture({ checks = structuredClone(actual), statuses = [], required = [], own = ownJob, mutate, run, jobs } = {}) {
  const calls = [];
  const config = { head, repository, server, review, ownJob: own, required };
  const api = (path, paginated) => {
    calls.push([path, paginated]);
    let data;
    if (path.includes("/check-runs?")) {
      data = [{ total_count: checks.length, check_runs: checks.slice(0, 3) }, { total_count: checks.length, check_runs: checks.slice(3) }];
    } else if (path.includes("/check-suites?")) data = { total_count: 3 };
    else if (path.includes("/status?")) data = [{ total_count: statuses.length, sha: head, state: statuses.length ? "success" : "pending", statuses }];
    else if (path === "actions/runs/51773582115") data = run ?? {
      id: 51773582115, path: ".github/workflows/before-and-after.yml", head_sha: head,
      repository: { full_name: repository }, head_repository: { full_name: repository },
      status: "completed", conclusion: "success", run_attempt: 2, event: "pull_request", workflow_id: 448,
    };
    else if (path === "actions/workflows/before-and-after.yml") data = { id: 448, path: ".github/workflows/before-and-after.yml" };
    else if (path === "actions/runs/51773582115/jobs?filter=latest&per_page=100") {
      const rows = jobs ?? checks.filter((c) => c.id === pendingJob).map((c) => ({ ...c, run_id: 51773582115 }));
      data = [{ total_count: rows.length, jobs: rows }];
    } else throw Error("Unexpected test endpoint");
    return mutate ? mutate(path, data) : data;
  };
  return { result: () => evaluateCI(config, api), calls };
}
const green = () => structuredClone(actual).map((c) => c.id === pendingJob ? { ...c, status: "completed", conclusion: "success" } : c);
const required = [{ name: "check", app_id: 15368, workflow: ".github/workflows/before-and-after.yml" }];
describe("exact-head inventory", () => {
  test("observed #3184 pending rerun prevents merge until the exact job succeeds", () => {
    expect(fixture().result()).toEqual({ state: "pending", reason: "check" });
    expect(fixture({ checks: green() }).result()).toEqual({ state: "ready" });
  });
  test("only own exact running job can be ignored", () => {
    expect(fixture({ checks: green(), own: null }).result().state).toBe("pending");
    const checks = [...green(), check(160060225313, "agent / agent", "in_progress", null, 51774741369)];
    expect(fixture({ checks }).result().state).toBe("pending");
    expect(fixture({ checks: green(), own: { ...ownJob, detailsURL: ownJob.detailsURL + "?forged=1" } }).result().state).toBe("pending");
    const failed = green().map((c) => c.id === ownJob.id ? { ...c, status: "completed", conclusion: "failure" } : c);
    expect(fixture({ checks: failed }).result().state).toBe("blocked");
  });
  test("an explicitly required own job must actually complete successfully", () => {
    const required = [{ name: "agent / agent", app_id: 15368 }];
    expect(fixture({ checks: green(), required }).result().state).toBe("pending");
    const ownSuccess = green().map((c) => c.id === ownJob.id ? { ...c, status: "completed", conclusion: "success" } : c);
    expect(fixture({ checks: ownSuccess, required }).result().state).toBe("ready");
  });
  test("formal supplied exact review check must complete success", () => {
    for (const patch of [{ details_url: review.detailsURL.replace("attempt=1", "attempt=2") }, { conclusion: "skipped" }, { app: { id: 9876, slug: review.slug } }, { status: "in_progress", conclusion: null }]) {
      const checks = green().map((c) => c.name === "code-review" ? { ...c, ...patch } : c);
      expect(fixture({ checks }).result().state).toBe("blocked");
    }
    expect(fixture({ checks: green().filter((c) => c.name !== "code-review") }).result().state).toBe("blocked");
  });
  test("latest non-own check failure/cancelled/timeout/action_required/stale do not pass", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"]) {
      const checks = green().map((c) => c.id === pendingJob ? { ...c, conclusion } : c);
      expect(fixture({ checks }).result().state).toBe("blocked");
    }
  });
  test("empty combined statuses normal; actual pending or failed cannot pass", () => {
    expect(fixture({ checks: green(), statuses: [] }).result().state).toBe("ready");
    for (const [state, expected] of [["pending", "pending"], ["failure", "blocked"], ["error", "blocked"], ["success", "ready"]]) {
      expect(fixture({ checks: green(), statuses: [{ id: 123, context: "external-ci", state }] }).result().state).toBe(expected);
    }
  });
  test("unknown, partial, capped, duplicates and wrong-head inventories fail closed", () => {
    const mutations = [
      (path, rows) => path.includes("/check-suites?") ? { total_count: 1001 } : rows,
      (path, rows) => { if (path.includes("/check-runs?")) throw Error("403"); return rows; },
      (path, rows) => path.includes("/check-runs?") ? [{ total_count: 99, check_runs: green() }] : rows,
      (path, rows) => path.includes("/check-runs?") ? [{ total_count: 1000, check_runs: Array.from({ length: 1000 }, (_, i) => check(i + 1, "check")) }] : rows,
      (path, rows) => path.includes("/check-runs?") ? [{ total_count: 2, check_runs: [green()[0], green()[0]] }] : rows,
      (path, rows) => path.includes("/status?") ? [{ total_count: 99, sha: head, statuses: [] }] : rows,
      (path, rows) => path.includes("/status?") ? [{ total_count: 0, sha: "a".repeat(40), statuses: [] }] : rows,
      (path, rows) => path.includes("/status?") ? [{ total_count: 2, sha: head, statuses: [{ id: 1, context: "ci", state: "success" }, { id: 2, context: "ci", state: "pending" }] }] : rows,
      (path, rows) => path.includes("/check-runs?") ? rows.map((p) => ({ ...p, check_runs: p.check_runs.map((c) => ({ ...c, head_sha: "a".repeat(40) })) })) : rows,
    ];
    for (const mutate of mutations) expect(fixture({ checks: green(), mutate }).result).toThrow();
  });
  test("configured required actual workflow check missing, skipped, same-name unrelated or not current cannot pass", () => {
    expect(fixture({ checks: green(), required }).result().state).toBe("ready");
    expect(fixture({ checks: green().filter((c) => c.id !== pendingJob), required }).result().state).toBe("pending");
    const skipped = green().map((c) => c.id === pendingJob ? { ...c, conclusion: "skipped" } : c);
    expect(fixture({ checks: skipped, required }).result().state).toBe("blocked");
    const currentRun = {
      id: 51773582115, path: ".github/workflows/unrelated.yml", head_sha: head,
      repository: { full_name: repository }, head_repository: { full_name: repository },
      status: "completed", conclusion: "success", event: "pull_request", workflow_id: 448,
    };
    expect(fixture({ checks: green(), required, run: currentRun }).result().state).toBe("pending");
    expect(fixture({ checks: green(), required, run: { ...currentRun, path: required[0].workflow, head_sha: "b".repeat(40) } }).result).toThrow();
    expect(fixture({ checks: green(), required, jobs: [] }).result).toThrow();
    expect(fixture({ checks: green(), required, run: { ...currentRun, path: required[0].workflow, event: "workflow_dispatch" } }).result().state).toBe("pending");
    expect(fixture({ checks: green(), required, run: { ...currentRun, path: required[0].workflow, workflow_id: 449 } }).result).toThrow();
    expect(fixture({ checks: green(), required, run: { ...currentRun, path: required[0].workflow, status: "in_progress", conclusion: null } }).result().state).toBe("pending");
  });
});
