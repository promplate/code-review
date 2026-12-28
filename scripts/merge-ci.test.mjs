import { describe, expect, test } from "bun:test";
import { evaluateCI } from "./merge-ci.mjs";

const head = "24eb6528ef147f36da1f862e52c6d1b001861b29", repository = "promplate/platform", server = "https://github.com";
const root = server + "/" + repository + "/actions/runs/";
const ownJob = { id: 160056555322, detailsURL: root + "51773582102/job/160056555322", runAttempt: 1 };
const review = { appId: 5504457, slug: "muspi-merol-review", detailsURL: ownJob.detailsURL + "?pr=3184&attempt=1" };
const app = { id: 15368, slug: "github-actions" };
const suiteIds = { 51773582102: 139928635968, 51773582115: 139928636023, 51773435632: 139928224128, 51774741369: 139931924334 };
const check = (id, name, status = "completed", conclusion = "success", run = 51773582115) => ({
  id, name, status, conclusion, head_sha: head, app, details_url: root + run + "/job/" + id,
  check_suite: { id: suiteIds[run] },
});
// Actual exact #3184 check and invocation IDs from GitHub. The test replays
// the observed state at merge (check in_progress), then its terminal success.
const pendingJob = 160059128197;
const actual = [
  check(160056555322, "agent / agent", "in_progress", null, 51773582102),
  check(160056518598, "agent / authorize / Check write access", "completed", "success", 51773582102),
  { ...check(160056680148, "code-review"), app: { id: review.appId, slug: review.slug }, details_url: review.detailsURL, check_suite: { id: 139928224134 } },
  check(pendingJob, "check", "in_progress", null),
  check(160059130087, "dispatch", "completed", "skipped"),
  check(160059130127, "capture", "completed", "skipped"),
  check(160059130546, "publish", "completed", "skipped"),
  check(160059131366, "Verified UI evidence ${{ needs.publish.outputs.head }} ${{ needs.publish.outputs.evidence }}", "completed", "skipped"),
  check(160059131539, "optimize", "completed", "skipped"),
  check(160059197345, "live-fixture", "completed", "skipped"),
  check(160056046687, "format", "completed", "success", 51773435632),
];
function suiteInventory(checks) {
  const grouped = Map.groupBy(checks, (check) => check.check_suite.id);
  const suites = [...grouped].map(([id, checks]) => ({
    id, head_sha: head, app: checks[0].app, latest_check_runs_count: checks.length,
    status: checks.some((c) => c.status !== "completed") ? "in_progress" : "completed",
    conclusion: checks.some((c) => c.status !== "completed") ? null : checks.find((c) => !["success", "skipped", "neutral"].includes(c.conclusion))?.conclusion || "success",
  }));
  // Actual idle installed app on #3184: no existing check run and never a required workflow.
  suites.push({ id: 139928218327, head_sha: head, app: { id: 8329, slug: "vercel" }, latest_check_runs_count: 0, status: "queued", conclusion: null });
  return suites;
}
function fixture({ checks = structuredClone(actual), statuses = [], required = [], own = ownJob, mutate, run, jobs, suiteMutate, ownRun, ownJobs, ownAllJobs, pull } = {}) {
  const calls = [];
  const config = { head, repository, server, resolveReview: () => review, ownJob: own, required, pull };
  const suites = suiteMutate ? suiteMutate(suiteInventory(checks)) : suiteInventory(checks);
  const currentSuite = suites.find((s) => s.id === suiteIds[51773582102]);
  const jobRows = (run) => checks.filter((c) => c.details_url.startsWith(root + run + "/job/") && c.app.id === 15368).map((c) => ({ ...c, run_id: run, run_attempt: run === 51773582102 ? 1 : 2 }));
  const before = run ?? {
    id: 51773582115, path: ".github/workflows/before-and-after.yml", head_sha: head, check_suite_id: suiteIds[51773582115],
    repository: { full_name: repository }, head_repository: { full_name: repository },
    status: "completed", conclusion: "success", run_attempt: 2, event: "pull_request", workflow_id: 448, pull_requests: pull ? [pull] : [],
  };
  const format = { ...before, id: 51773435632, path: ".github/workflows/format.yml", workflow_id: 449, check_suite_id: suiteIds[51773435632] };
  const third = { ...before, id: 51774741369, path: ".github/workflows/third.yml", workflow_id: 450, check_suite_id: suiteIds[51774741369] };
  const api = (path, paginated) => {
    calls.push([path, paginated]);
    let data;
    if (path.includes("/check-runs?")) {
      data = [{ total_count: checks.length, check_runs: checks.slice(0, 3) }, { total_count: checks.length, check_runs: checks.slice(3) }];
    } else if (path.includes("/check-suites?")) data = paginated
      ? [{ total_count: suites.length, check_suites: suites.slice(0, 2) }, { total_count: suites.length, check_suites: suites.slice(2) }]
      : { total_count: suites.length };
    else if (path.includes("/status?")) data = [{ total_count: statuses.length, sha: head, state: statuses.length ? "success" : "pending", statuses }];
    else if (path === "actions/runs?head_sha=" + head + "&per_page=100") {
      const runs = suites.some((s) => s.id === third.check_suite_id) ? [format, before, third] : [format, before];
      data = { total_count: runs.length, workflow_runs: runs };
    }
    else if (path === "actions/runs/51773582115") data = before;
    else if (path === "actions/runs/51773435632") data = format;
    else if (path === "actions/runs/51774741369") data = third;
    else if (path === "actions/workflows?per_page=100") data = { total_count: 2, workflows: [
      { id: 448, path: ".github/workflows/before-and-after.yml", state: "active" }, { id: 449, path: format.path, state: "active" },
    ] };
    else if (path === "actions/workflows/format.yml") data = { id: 449, path: format.path };
    else if (path === "actions/runs/51773435632/jobs?filter=all&per_page=100") data = [{ total_count: 1, jobs: jobRows(51773435632) }];
    else if (path === "actions/runs/51773582102") data = ownRun ?? {
      id: 51773582102, path: ".github/workflows/agent.yml", head_sha: head, check_suite_id: currentSuite?.id,
      repository: { full_name: repository }, head_repository: { full_name: repository },
      status: currentSuite?.status, conclusion: currentSuite?.conclusion, run_attempt: 1, event: "pull_request", workflow_id: 447,
    };
    else if (path === "actions/workflows/agent.yml") data = { id: 447, path: ".github/workflows/agent.yml" };
    else if (path === "actions/runs/51773582102/jobs?filter=latest&per_page=100" || path === "actions/runs/51773582102/jobs?filter=all&per_page=100") {
      const rows = (path.includes("filter=all") ? ownAllJobs : undefined) ?? ownJobs ?? jobRows(51773582102);
      data = [{ total_count: rows.length, jobs: rows }];
    }
    else if (path === "actions/workflows/before-and-after.yml") data = { id: 448, path: ".github/workflows/before-and-after.yml" };
    else if (path === "actions/runs/51773582115/jobs?filter=all&per_page=100") {
      const rows = jobs ?? jobRows(51773582115);
      data = [{ total_count: rows.length, jobs: rows }];
    } else throw Error("Unexpected test endpoint");
    return mutate ? mutate(path, data) : data;
  };
  return { result: (mergeOnly = false) => evaluateCI({ ...config, mergeOnly }, api), calls };
}
const green = () => structuredClone(actual).map((c) => c.id === pendingJob ? { ...c, status: "completed", conclusion: "success" } : c);
const required = [{ name: "check", app_id: 15368, workflow: ".github/workflows/before-and-after.yml" }];
describe("exact-head inventory", () => {
  const list = "actions/runs?head_sha=" + head + "&per_page=100", before = "actions/runs/51773582115", format = "actions/runs/51773435632";
  const both = [...required, { name: "format", app_id: 15368, workflow: ".github/workflows/format.yml" }];
  const directory = "actions/workflows?per_page=100";
  const pull = { id: 42, number: 3184, head: { sha: head, ref: "feature", repo: { id: 12 } }, base: { sha: "b".repeat(40), ref: "main", repo: { id: 12 } } };
  test("merge attempts stop after the general inventory rules out approval", () => {
    const failed = green().map((c) => c.name === "format" ? { ...c, conclusion: "failure" } : c);
    const sibling = green().map((c) => c.id === 160056518598 ? { ...c, status: "queued", conclusion: null } : c);
    for (const [checks, requiredChecks, state, statuses] of [
      [actual, required, "pending"], [actual, both, "pending"], [failed, both, "blocked"],
      [sibling, both, "pending"], [green(), both, "pending", [{ id: 1, context: "external", state: "pending" }]],
      [actual, both, "blocked", [{ id: 1, context: "external", state: "failure" }]],
    ]) {
      const { result, calls } = fixture({ checks, required: requiredChecks, statuses, pull });
      expect(result(true).state).toBe(state);
      expect(calls.filter(([path]) => path.startsWith("actions/"))).toEqual([]);
    }
  });
  test("an otherwise green merge still needs proof of the current review attempt", () => {
    const { result, calls } = fixture({ checks: green(), own: { ...ownJob, runAttempt: 2 } });
    expect(result(true).state).toBe("pending");
    expect(calls.filter(([path]) => path.startsWith("actions/")).map(([path]) => path)).toEqual([
      "actions/runs/51773582102", "actions/runs/51773582102/jobs?filter=all&per_page=100",
    ]);
  });
  test("only the merge decision can skip later failures when another check is pending", () => {
    const { result } = fixture({ checks: green(), required: both, statuses: [{ id: 1, context: "external", state: "pending" }],
      mutate: (path, data) => {
        if (path === list) data.workflow_runs[0].conclusion = "failure";
        return data;
      } });
    expect(result(true).state).toBe("pending");
    expect(result().state).toBe("blocked");
  });
  test("distinct workflows share the initial and final head lookups, with separate job histories", () => {
    const { calls, result } = fixture({ checks: green(), required: both, pull });
    for (let n = 1; n <= 2; n++) {
      expect(result(true).state).toBe("ready");
      expect(calls.filter(([path]) => path === list)).toHaveLength(2 * n);
      expect(calls.filter(([path]) => path === directory)).toHaveLength(n);
      expect(calls.some(([path]) => path.startsWith("actions/workflows/"))).toBe(false);
      for (const run of [before, format]) {
        expect(calls.some(([path]) => path === run)).toBe(false);
        expect(calls.filter(([path, paged]) => path === run + "/jobs?filter=all&per_page=100" && paged)).toHaveLength(n);
      }
    }
  });
  test("incomplete or ambiguous workflow lists fall back to the same direct identity checks", () => {
    for (const change of [
      () => { throw Error("Unavailable"); },
      ([a]) => ({ total_count: 101, workflows: [a] }),
      ([a, b]) => ({ total_count: 2, workflows: [a, { ...b, path: a.path }] }),
      ([a, b]) => ({ total_count: 2, workflows: [a, { ...b, id: a.id }] }),
      ([a]) => ({ total_count: 1, workflows: [a] }),
    ]) {
      const { calls, result } = fixture({ checks: green(), required: both, pull, mutate: (path, data) => {
        if (path === directory) return change(data.workflows);
        return path === "actions/workflows/format.yml" ? { ...data, id: 999 } : data;
      } });
      expect(result).toThrow("workflow identity");
      expect(calls.some(([path]) => path === "actions/workflows/format.yml")).toBe(true);
    }
  });
  test("listed workflows must match both the run and the configured ID", () => {
    const { result } = fixture({ checks: green(), required: both, pull, mutate: (path, data) => {
      if (path === directory) data.workflows[1].id = 999;
      return data;
    } });
    expect(result).toThrow("workflow identity");
    expect(fixture({ checks: green(), required: [required[0], { ...both[1], workflow_id: 999 }], pull }).result).toThrow("workflow identity");
  });
  test("one completed run alongside an active suite still uses direct reads", () => {
    const { calls, result } = fixture({ required: both, pull });
    expect(result().state).toBe("pending");
    expect(calls.some(([path]) => path === list)).toBe(false);
  });
  test("missing or ambiguous run metadata falls back to a direct read, which still has to match", () => {
    for (const change of [
      () => { throw Error("Unavailable"); },
      ([a]) => ({ total_count: 2, workflow_runs: [a] }),
      ([a]) => ({ total_count: 1, workflow_runs: [a] }),
      ([a, b]) => ({ total_count: 3, workflow_runs: [a, b, b] }),
      ...[{ pull_requests: [] }, { head_sha: "d".repeat(40) }, { run_attempt: null }, { status: "in_progress" }, { check_suite_id: 99 }].map((fields) =>
        ([a, b]) => ({ total_count: 2, workflow_runs: [a, { ...b, ...fields }] })),
    ]) {
      const { calls, result } = fixture({ checks: green(), required: both, pull, mutate: (path, data) => path === list ? change(data.workflow_runs) : data });
      expect(result().state).toBe("ready");
      expect(calls.some(([path]) => path === list)).toBe(true);
      expect(calls.some(([path]) => path === before)).toBe(true);
    }
    const missing = fixture({ checks: green(), required: both, pull, mutate: (path, data) =>
      path === list ? { total_count: 0, workflow_runs: [] } : path === before ? { ...data, pull_requests: [] } : data });
    expect(missing.result).toThrow("PR association");
  });
  test("a single required job can queue a rerun while another workflow's jobs are being read", () => {
    for (const incomplete of [false, true]) {
      let queued = false;
      const rerun = (run) => ({ ...run, status: "queued", conclusion: null });
      const { calls, result } = fixture({ checks: green(), required: both, pull, mutate: (path, data) => {
        if (path.startsWith(before + "/jobs?")) queued = true;
        if (queued && path === format) return rerun(data);
        if (queued && path === list) {
          const [old, other] = data.workflow_runs;
          return { total_count: 2, workflow_runs: incomplete ? [other] : [other, rerun(old)] };
        }
        return data;
      } });
      expect(result().state).toBe("pending");
      expect(calls.some(([path]) => path === format)).toBe(incomplete);
    }
  });
  test.each([
    ["success", "ready"], ["queued", "pending"], ["failure", "pending"], ["failed job", "blocked"],
    ["required", "pending"], ["both", "pending"], ["unstable", "pending"], ["stale", "pending"], ["missing", "pending"],
    ["replaced", "pending"], ["queued again", "pending"], ["failed again", "pending"], ["lost PR", "pending"],
  ])("same-named jobs in different workflows need a fresh inventory after a green rerun (%s)", (outcome, expected) => {
    const checks = green().map((c) => c.name === "format" ? { ...c, name: "check" } : c);
    let reads = 0;
    const { result } = fixture({ checks, required, pull, mutate: (path, data) => {
      if (path === list && ++reads >= 2) {
        if (reads > 2 && outcome === "stale") return data;
        if (reads > 2 && outcome === "missing") return { total_count: 1, workflow_runs: data.workflow_runs.slice(1) };
        const i = outcome === "required" ? 1 : 0;
        const run = { ...data.workflow_runs[i], run_attempt: outcome === "unstable" ? reads + 1 : 3 };
        if (outcome === "both") data.workflow_runs[1] = { ...data.workflow_runs[1], run_attempt: 3 };
        if (outcome === "queued" || (reads > 2 && outcome === "queued again")) Object.assign(run, { run_attempt: reads > 2 ? 4 : 3, status: "queued", conclusion: null });
        if (outcome === "failure" || (reads > 2 && outcome === "failed again")) Object.assign(run, { run_attempt: reads > 2 ? 4 : 3, conclusion: "failure" });
        if (reads > 2 && outcome === "replaced") run.workflow_id++;
        if (reads > 2 && outcome === "lost PR") run.pull_requests = [];
        data.workflow_runs[i] = run;
      }
      if (reads >= 2 && outcome === "failed job" && path.includes("/check-runs?")) data.at(-1).check_runs.at(-1).conclusion = "failure";
      return data;
    } });
    expect(result(true).state).toBe(expected);
    expect(reads).toBeLessThanOrEqual(4);
  });
  test("a same-named job can share a run with a sibling required by name and app alone", () => {
    const checks = [...green(), check(160056046688, "check", "completed", "success", 51773435632)];
    const siblings = [...required, { name: "format", app_id: 15368 }];
    let reads = 0;
    const { result } = fixture({ checks, required: siblings, pull, mutate: (path, data) => {
      if (path === list && ++reads >= 2) data.workflow_runs[0] = { ...data.workflow_runs[0], run_attempt: 3 };
      return data;
    } });
    expect(result(true).state).toBe("pending");
    expect(reads).toBe(2);
  });
  test.each([
    ["listed", "queued"], ["listed", "failure"], ["direct", "queued"], ["direct", "failure"], ["direct", "success"],
    ["direct", "stable"], ["new", "queued"], ["new", "failure"], ["new", "stable"],
  ])("another same-named job can change after the retry reads its green suite (%s, %s)", (source, outcome) => {
    const checks = [...green(), check(160060225312, "check", "completed", "success", 51773435632),
      check(160060225313, "check", "completed", "success", 51774741369)];
    let reads = 0;
    const rerun = (run) => outcome === "stable" ? run : {
      ...run, run_attempt: 3, status: outcome === "queued" ? "queued" : "completed", conclusion: outcome === "queued" ? null : outcome,
    };
    const { result } = fixture({ checks, required, pull, mutate: (path, data) => {
      if (source === "new" && reads < 2) {
        if (path.includes("/check-runs?")) return [{ total_count: checks.length - 1, check_runs: checks.slice(0, -1) }];
        if (path.includes("/check-suites?")) {
          const suites = suiteInventory(checks.slice(0, -1));
          return [{ total_count: suites.length, check_suites: suites }];
        }
      }
      if (path === list) {
        if (++reads >= 2) data.workflow_runs[0] = { ...data.workflow_runs[0], run_attempt: 3 };
        if ((source === "new" && reads <= 2) || (source === "direct" && reads === 1)) return { total_count: 2, workflow_runs: data.workflow_runs.slice(0, 2) };
        if (reads > 2) data.workflow_runs[2] = rerun(data.workflow_runs[2]);
      }
      return path === "actions/runs/51774741369" && reads > 2 ? rerun(data) : data;
    } });
    expect(result(true).state).toBe(outcome === "stable" ? "ready" : "pending");
  });
  test("a batched run shared by siblings still gets a fresh attempt check", () => {
    const checks = green().map((c) => c.name === "dispatch" ? { ...c, conclusion: "success" } : c);
    const siblings = [...both, { ...required[0], name: "dispatch" }];
    let reads = 0;
    const { calls, result } = fixture({ checks, required: siblings, pull, mutate: (path, data) => {
      if (path === list && ++reads === 2) data.workflow_runs[1] = { ...data.workflow_runs[1], run_attempt: 3 };
      return data;
    } });
    expect(result().state).toBe("pending");
    expect(calls.map(([path]) => path).filter((path) => [list, before, format].includes(path))).toEqual([list, list]);
  });
  test("a rerun queued during the review job recheck invalidates later batched results", () => {
    const checks = green().map((c) => c.name === "dispatch" ? { ...c, conclusion: "success" } : c);
    const siblings = [...both, { ...required[0], name: "dispatch" }];
    const auth = { name: "agent / authorize / Check write access", app_id: 15368, workflow: ".github/workflows/agent.yml" };
    for (const [required, target] of [[[auth, ...siblings], before], [[...siblings, auth], format]]) {
      let reads = 0;
      const { result } = fixture({ checks, required, pull, mutate: (path, data) => {
        if (path === "actions/runs/51773582102") return { ...data, pull_requests: [pull] };
        if (path.startsWith("actions/runs/51773582102/jobs?")) reads++;
        if (reads < 2) return data;
        const rerun = (run) => "actions/runs/" + run.id === target ? { ...run, status: "queued", conclusion: null } : run;
        if (path === list) return { ...data, workflow_runs: data.workflow_runs.map(rerun) };
        if (path === target) return rerun(data);
        return data;
      } });
      expect(result().state).toBe("pending");
    }
  });
  test("a missing final row needs a fresh direct read with the same PR association", () => {
    let reads = 0;
    const { result } = fixture({ checks: green(), required: both, pull, mutate: (path, data) => {
      if (path === list && ++reads === 2) return { total_count: 1, workflow_runs: data.workflow_runs.slice(1) };
      return path === format ? { ...data, pull_requests: [] } : data;
    } });
    expect(result).toThrow("workflow identity");
  });
  test("required siblings share one workflow inventory and a later evaluation reads it again", () => {
    const names = ["check", "dispatch", "capture", "publish"];
    const checks = green().map((c) => names.includes(c.name) ? { ...c, conclusion: "success" } : c);
    const siblings = names.map((name) => ({ ...required[0], name }));
    const run = "actions/runs/51773582115";
    const paths = [run, "actions/workflows/before-and-after.yml", run + "/jobs?filter=all&per_page=100"];
    let rerun = false;
    const { calls, result } = fixture({ checks, required: siblings, mutate: (path, data) =>
      rerun && path === run ? { ...data, status: "in_progress", conclusion: null } : data });
    expect(result().state).toBe("ready");
    const reads = () => calls.map(([path]) => path).filter((path) => paths.includes(path));
    expect(reads()).toEqual([...paths, run]);
    expect(calls.some(([path]) => path === directory)).toBe(false);
    expect(calls.some(([path]) => path === list)).toBe(false);
    rerun = true;
    expect(result().state).toBe("pending");
    expect(reads()).toEqual([...paths, run, ...paths]);
    expect(fixture({ checks, required: [...siblings, { ...siblings[1], workflow_id: 449 }] }).result).toThrow("workflow identity");
  });
  test("a same-head rerun during shared inventory invalidates even another successful attempt", () => {
    const siblings = [...required, { ...required[0], name: "dispatch" }];
    const checks = green().map((c) => c.name === "dispatch" ? { ...c, conclusion: "success" } : c);
    for (const change of [{ run_attempt: 3 }, { status: "queued", conclusion: null }, { conclusion: "failure" }]) {
      let reads = 0;
      const { result } = fixture({ checks, required: siblings, mutate: (path, data) =>
        path === "actions/runs/51773582115" && ++reads > 1 ? { ...data, ...change } : data });
      expect(result().state).toBe("pending");
    }
  });
  test("observed #3184 pending rerun prevents merge until the exact job succeeds", () => {
    expect(fixture().result().state).toBe("pending");
    expect(fixture({ checks: green() }).result()).toEqual({ state: "ready" });
  });
  test("queued rerequest of existing successful check cannot merge; empty queued integration stays irrelevant", () => {
    const queued = (suites) => suites.map((s) => s.id === suiteIds[51773582115] ? { ...s, status: "queued", conclusion: null } : s);
    expect(fixture({ checks: green(), suiteMutate: queued }).result().state).toBe("pending");
    expect(fixture({ checks: green() }).result().state).toBe("ready");
    expect(fixture({ checks: green(), required: [{ name: "missing", app_id: 8329 }] }).result().state).toBe("pending");
  });
  test("queued GitHub Actions suite with no jobs is still pending", () => {
    const queued = (suites) => [...suites, { id: 139928888888, head_sha: head, app, latest_check_runs_count: 0, status: "queued", conclusion: null }];
    expect(fixture({ checks: green(), suiteMutate: queued }).result().state).toBe("pending");
    expect(fixture({ checks: green() }).result().state).toBe("ready");
    const ambiguous = (suites) => [...suites, { id: 139928888888, head_sha: head, app: { id: 15368, slug: "unrecognized" }, latest_check_runs_count: 0, status: "queued", conclusion: null }];
    expect(fixture({ checks: green(), suiteMutate: ambiguous }).result().state).toBe("pending");
  });
  test("selective rerun includes retained previous-attempt sibling from complete all-jobs inventory", () => {
    const checks = green();
    const selected = checks.filter((c) => c.check_suite.id === suiteIds[51773582102]).map((c) => ({
      ...c, run_id: 51773582102, run_attempt: c.id === ownJob.id ? 2 : 1,
    }));
    const active = selected.find((c) => c.id === ownJob.id);
    const stale = { ...active, id: 160050000001, run_attempt: 1, status: "completed", conclusion: "failure" };
    const run = {
      id: 51773582102, path: ".github/workflows/agent.yml", head_sha: head, check_suite_id: suiteIds[51773582102],
      repository: { full_name: repository }, head_repository: { full_name: repository }, status: "in_progress",
      conclusion: null, run_attempt: 2, event: "pull_request", workflow_id: 447,
    };
    const own = { ...ownJob, runAttempt: 2 };
    const required = [{ name: "agent / authorize / Check write access", app_id: 15368, workflow: ".github/workflows/agent.yml" }];
    // GitHub latest lists only the second execution; all also retains the
    // prior successful prerequisite and old failed superseded review.
    expect(fixture({ checks, own, ownRun: run, ownJobs: [active], ownAllJobs: [stale, ...selected], required }).result().state).toBe("ready");
    const retained = selected.find((c) => c.id !== ownJob.id);
    const invalid = [
      [stale, active], // missing retained job
      [{ ...stale, status: "in_progress", conclusion: null }, ...selected], // active historical
      [{ ...stale, conclusion: "unrecognized" }, ...selected], // unknown historical conclusion
      [{ ...stale, name: "unrelated" }, ...selected],
      [stale, { ...stale, id: stale.id + 1 }, ...selected], // ambiguous same name in one attempt
      [stale, ...selected, { ...retained, id: retained.id + 1, run_attempt: 2 }], // newer unobserved job
      [stale, ...selected, { ...retained, id: retained.id + 1, run_attempt: 3 }],
      [{ ...stale, run_id: 123 }, ...selected],
      [{ ...stale, head_sha: "b".repeat(40) }, ...selected],
      [stale, stale, ...selected],
    ];
    for (const ownAllJobs of invalid) {
      expect(fixture({ checks, own, ownRun: run, ownJobs: [active], ownAllJobs, required }).result).toThrow();
    }

  });
  test("actual #3184 fourteen historical jobs reconcile to seven latest checks, including superseded cancelled check", () => {
    const checks = green(), selected = checks.filter((c) => c.check_suite.id === suiteIds[51773582115]).map((c) => ({ ...c, run_id: 51773582115, run_attempt: 2 }));
    const old = {
      check: 160056519043, dispatch: 160056520619, "live-fixture": 160056520930,
      capture: 160056521014, optimize: 160056521220, publish: 160056522218,
      "Verified UI evidence ${{ needs.publish.outputs.head }} ${{ needs.publish.outputs.evidence }}": 160056522638,
    };
    const historical = selected.map((c) => ({ ...c, id: old[c.name], run_attempt: 1, conclusion: c.name === "check" ? "cancelled" : "skipped" }));
    expect(selected.length).toBe(7);
    expect(fixture({ checks, required, jobs: [...historical, ...selected] }).result().state).toBe("ready");
    // Snapshot which retained a stale check ID despite a newer unobserved job cannot pass.
    const wrongChecks = checks.map((c) => c.id === pendingJob ? { ...c, id: old.check, conclusion: "cancelled", details_url: root + "51773582115/job/" + old.check } : c);
    expect(fixture({ checks: wrongChecks, required, jobs: [...historical, ...selected] }).result).toThrow();
  });
  test("required successful sibling in own workflow is ready while only exact current review job is active", () => {
    const sibling = [{ name: "agent / authorize / Check write access", app_id: 15368, workflow: ".github/workflows/agent.yml" }];
    expect(fixture({ checks: green(), required: sibling }).result().state).toBe("ready");
  });
  test("the review attempt can gain a queued job during the required sibling lookup", () => {
    const sibling = [{ name: "agent / authorize / Check write access", app_id: 15368, workflow: ".github/workflows/agent.yml" }];
    let queued = false;
    const mutate = (path, data) => {
      if (path === "actions/workflows/agent.yml") queued = true;
      if (queued && path === "actions/runs/51773582102/jobs?filter=all&per_page=100") {
        data[0].jobs.push({ ...data[0].jobs[0], id: 99, name: "late", status: "queued", conclusion: null });
        data[0].total_count++;
      }
      return data;
    };
    expect(fixture({ checks: green(), required: sibling, mutate }).result).toThrow("Uncertain superseded workflow job");
  });
  test("sole-own exception requires matching current workflow attempt, suite, repo and complete latest jobs", () => {
    const sibling = [{ name: "agent / authorize / Check write access", app_id: 15368, workflow: ".github/workflows/agent.yml" }];
    const run = {
      id: 51773582102, path: ".github/workflows/agent.yml", head_sha: head, check_suite_id: suiteIds[51773582102],
      repository: { full_name: repository }, head_repository: { full_name: repository }, status: "in_progress",
      conclusion: null, run_attempt: 1, event: "pull_request", workflow_id: 447,
    };
    for (const patch of [{ run_attempt: 2 }, { status: "queued" }]) {
      expect(fixture({ checks: green(), required: sibling, ownRun: { ...run, ...patch } }).result().state).not.toBe("ready");
    }
    for (const patch of [{ check_suite_id: 501 }, { head_sha: "c".repeat(40) }, { head_repository: { full_name: "other/repo" } }]) {
      expect(fixture({ checks: green(), required: sibling, ownRun: { ...run, ...patch } }).result).toThrow();
    }
    const actualOwnChecks = green().filter((c) => c.check_suite.id === suiteIds[51773582102]);
    const jobs = actualOwnChecks.map((c) => ({ ...c, run_attempt: 1, run_id: 51773582102 }));
    for (const rows of [[], jobs.slice(0, 1), [...jobs, { ...jobs[0], id: 99 }], [jobs[0], { ...jobs[1], conclusion: "failure" }]]) {
      expect(fixture({ checks: green(), ownJobs: rows }).result).toThrow();
    }
    const oldOwn = jobs.map((j) => j.id === ownJob.id ? { ...j, run_attempt: 2 } : j);
    expect(fixture({ checks: green(), ownJobs: oldOwn }).result).toThrow();
    const extraPending = green().map((c) => c.name.includes("authorize") ? { ...c, status: "queued", conclusion: null } : c);
    expect(fixture({ checks: extraPending, required: sibling }).result().state).toBe("pending");
    const failedSibling = green().map((c) => c.name.includes("authorize") ? { ...c, conclusion: "cancelled" } : c);
    expect(fixture({ checks: failedSibling }).result().state).toBe("blocked");
    const ownQueued = (suites) => suites.map((s) => s.id === suiteIds[51773582102] ? { ...s, status: "queued" } : s);
    expect(fixture({ checks: green(), suiteMutate: ownQueued }).result().state).toBe("pending");
  });
  test("missing, malformed, duplicate, wrong-head or wrong-app suite cannot authorize merge", () => {
    const transformations = [
      (suites) => suites.slice(1),
      (suites) => [...suites, suites[0]],
      (suites) => suites.map((s) => ({ ...s, head_sha: "b".repeat(40) })),
      (suites) => suites.map((s) => ({ ...s, latest_check_runs_count: s.latest_check_runs_count + 1 })),
      (suites) => suites.map((s) => ({ ...s, status: "mystery" })),
      (suites) => suites.map((s) => ({ ...s, app: { id: 999, slug: "other" } })),
    ];
    for (const suiteMutate of transformations) expect(fixture({ checks: green(), suiteMutate }).result).toThrow();
    const failed = (suites) => suites.map((s) => s.id === suiteIds[51773582115] ? { ...s, status: "completed", conclusion: "failure" } : s);
    expect(fixture({ checks: green(), suiteMutate: failed }).result().state).toBe("blocked");
    const waiting = (suites) => suites.map((s) => s.latest_check_runs_count === 0 ? { ...s, status: "in_progress" } : s);
    expect(fixture({ checks: green(), suiteMutate: waiting }).result().state).toBe("pending");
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
  test("optional pinned workflow ID cannot silently accept a different workflow", () => {
    expect(fixture({ checks: green(), required: [{ ...required[0], workflow_id: 448 }] }).result().state).toBe("ready");
    expect(fixture({ checks: green(), required: [{ ...required[0], workflow_id: 449 }] }).result).toThrow();
    expect(fixture({ checks: green(), required: [{ ...required[0], workflow_id: "448" }] }).result).toThrow();
    expect(fixture({ checks: green(), required: [{ name: "check", app_id: 15368, workflow_id: 448 }] }).result).toThrow();
  });
  test("configured required actual workflow check missing, skipped, same-name unrelated or not current cannot pass", () => {
    expect(fixture({ checks: green(), required }).result().state).toBe("ready");
    expect(fixture({ checks: green().filter((c) => c.id !== pendingJob), required }).result().state).toBe("pending");
    const skipped = green().map((c) => c.id === pendingJob ? { ...c, conclusion: "skipped" } : c);
    expect(fixture({ checks: skipped, required }).result().state).toBe("blocked");
    const currentRun = {
      id: 51773582115, path: ".github/workflows/unrelated.yml", head_sha: head, check_suite_id: suiteIds[51773582115], run_attempt: 2,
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
