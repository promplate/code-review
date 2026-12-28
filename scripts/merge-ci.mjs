import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const sha = /^[a-f0-9]{40}$/;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const attempt = /^[1-9]\d*$/;
const completed = (check) => check.status === "completed";
const allowed = new Set(["success", "skipped", "neutral"]);
const jobConclusions = new Set([...allowed, "failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"]);
const waiting = new Set(["queued", "in_progress", "requested", "waiting", "pending"]);
function require(ok, message) {
  if (!ok) throw Error(message);
}
function pageRows(pages, key, limit = 1000) {
  require(Array.isArray(pages) && pages.length && Number.isSafeInteger(pages[0]?.total_count), "Unknown CI inventory");
  require(pages.every((p) => p.total_count === pages[0].total_count && Array.isArray(p[key])), "Inconsistent CI pagination");
  const rows = pages.flatMap((p) => p[key]);
  require(rows.length === pages[0].total_count && rows.length < limit, "Incomplete or capped CI inventory");
  require(rows.every((r) => positive(r?.id)) && new Set(rows.map((r) => r.id)).size === rows.length, "Duplicate or invalid CI inventory");
  return rows;
}

// A check may be skipped by GitHub's actual workflow condition, or neutral.
// Required checks must separately be present and actually successful. Review
// authorization is always an exact successful check, never a skipped one.
export function evaluateCI(options, api, refreshedRuns) {
  const { head, resolveReview, ownJob, required = [], repository, server, pull, mergeOnly = false } = options;
  require(sha.test(head), "Invalid reviewed head");
  require(Array.isArray(required) && required.every((r) => positive(r.app_id) && typeof r.name === "string" && r.name &&
    (r.workflow === undefined || /^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(r.workflow)) &&
    (r.event === undefined || (r.workflow && ["pull_request", "push"].includes(r.event))) &&
    (r.workflow_id === undefined || (r.workflow && positive(r.workflow_id)))), "Invalid configured required checks");
  const checks = pageRows(api("commits/" + head + "/check-runs?filter=latest&per_page=100", true), "check_runs");
  const review = resolveReview(checks);
  require(positive(review.appId) && typeof review.slug === "string" &&
    typeof review.detailsURL === "string" && review.detailsURL.startsWith(server + "/" + repository + "/actions/runs/"), "Invalid reviewed CI identity");
  // Rerequesting a run resets its suite to queued but does not update the
  // existing check run. Inspect complete suite state, not just its count.
  const suites = pageRows(api("commits/" + head + "/check-suites?per_page=100", true), "check_suites");
  require(suites.length > 0, "Unknown check suite inventory");
  const statusPages = api("commits/" + head + "/status?per_page=100", true);
  const statuses = pageRows(statusPages, "statuses");
  // The combined endpoint reports pending even when there are zero contexts.
  require(statusPages.every((p) => p.sha === head), "Status inventory belongs to another commit");
  require(new Set(statuses.map((s) => s.context)).size === statuses.length, "Ambiguous latest status context");
  require(checks.every((c) => c.head_sha === head && positive(c.app?.id) && typeof c.app.slug === "string" && positive(c.check_suite?.id) && typeof c.name === "string" &&
    (completed(c) || waiting.has(c.status)) && (completed(c) ? typeof c.conclusion === "string" : c.conclusion === null)), "Malformed or wrong-head check");
  const reviewed = checks.filter((c) => c.name === "code-review" && c.app.id === review.appId &&
    c.app.slug === review.slug && c.details_url === review.detailsURL);
  if (reviewed.length !== 1 || !completed(reviewed[0]) || reviewed[0].conclusion !== "success") return { state: "blocked", reason: "Missing exact published review check" };
  const failures = [], pending = [];
  const suiteById = new Map(suites.map((s) => [s.id, s]));
  const checksBySuite = new Map();
  for (const c of checks) {
    const suite = suiteById.get(c.check_suite.id);
    require(suite?.app?.id === c.app.id && suite.app.slug === c.app.slug, "Check belongs to an unknown or different suite");
    if (!checksBySuite.has(suite.id)) checksBySuite.set(suite.id, []);
    checksBySuite.get(suite.id).push(c);
  }
  for (const suite of suites) require(suite.head_sha === head && positive(suite.app?.id) &&
    typeof suite.app.slug === "string" && suite.app.slug !== "" && Number.isSafeInteger(suite.latest_check_runs_count) &&
    suite.latest_check_runs_count === (checksBySuite.get(suite.id)?.length || 0) &&
    (completed(suite) || waiting.has(suite.status)) &&
    (completed(suite) ? typeof suite.conclusion === "string" : suite.conclusion === null), "Incomplete or malformed check suite");

  function effectiveJobs(run, jobs) {
    const observed = checksBySuite.get(run.check_suite_id);
    require(positive(run.id) && positive(run.run_attempt) && Array.isArray(observed) &&
      suiteById.get(run.check_suite_id)?.app?.id === 15368 &&
      suiteById.get(run.check_suite_id)?.app?.slug === "github-actions" &&
      jobs.every((job) => job.head_sha === head && job.run_id === run.id &&
        positive(job.run_attempt) && job.run_attempt <= run.run_attempt &&
        typeof job.name === "string" && job.name !== "" &&
        (completed(job) || waiting.has(job.status)) &&
        (completed(job) ? jobConclusions.has(job.conclusion) : job.conclusion === null)), "Uncertain workflow jobs");
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const selected = observed.map((check) => byId.get(check.id));
    require(selected.every((job, i) => job && job.name === observed[i].name &&
      job.status === observed[i].status && job.conclusion === observed[i].conclusion), "Incomplete current workflow jobs");
    const selectedIds = new Set(selected.map((job) => job.id));
    // A failed-job rerun keeps successful checks from an older execution,
    // which filter=latest omits. Reconcile the complete history to the
    // latest suite check IDs, allowing only unambiguously superseded jobs.
    for (const job of jobs.filter((job) => !selectedIds.has(job.id))) {
      const successor = selected.filter((candidate) => candidate.name === job.name);
      require(completed(job) &&
        successor.length === 1 && successor[0].run_attempt > job.run_attempt &&
        jobs.filter((candidate) => candidate.name === job.name && candidate.run_attempt === job.run_attempt).length === 1,
      "Uncertain superseded workflow job");
    }
    return selected;
  }

  // Sibling checks share a run, but a retry can observe a new attempt even on the same head.
  const inventory = new Map(), sharedRuns = new Set(), listedRuns = new Map();
  function readActions(path, paginated = false) {
    if (!inventory.has(path)) inventory.set(path, listedRuns.get(path) ?? api("actions/" + path, paginated));
    else if (/^runs\/\d+$/.test(path)) sharedRuns.add(path);
    return inventory.get(path);
  }

  const ownCheck = ownJob && checks.find((c) => c.id === ownJob.id && c.app.id === 15368 &&
    c.app.slug === "github-actions" && c.details_url === ownJob.detailsURL && c.status === "in_progress");
  const ownSuite = ownCheck && suiteById.get(ownCheck.check_suite.id);
  const ownMatch = ownCheck && /^([1-9]\d*)\/job\/([1-9]\d*)$/.exec(ownCheck.details_url.slice((server + "/" + repository + "/actions/runs/").length));
  function ownOnly(run, jobs) {
    if (!ownMatch || !ownCheck || ownSuite.status !== "in_progress" ||
      !positive(ownJob.runAttempt) || ownMatch[2] !== String(ownCheck.id) ||
      !ownCheck.details_url.startsWith(server + "/" + repository + "/actions/runs/") ||
      String(run.id) !== ownMatch[1] || run.run_attempt !== ownJob.runAttempt ||
      run.check_suite_id !== ownSuite.id || run.head_sha !== head ||
      run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
      run.status !== "in_progress" || run.conclusion !== null) return false;
    const selected = effectiveJobs(run, jobs);
    return selected.some((job) => job.id === ownCheck.id && job.run_attempt === run.run_attempt &&
      job.status === "in_progress" && job.conclusion === null) &&
      selected.filter((job) => job.id !== ownCheck.id).every((job) => completed(job) && allowed.has(job.conclusion));
  }
  // Defer the review's own in-progress check and suite until we know a merge is still possible.
  const verifyOwn = ownMatch && ownSuite.status === "in_progress" && positive(ownJob.runAttempt);
  for (const suite of suites) {
    // Installed Apps can have a default queued suite with zero check runs.
    // Such third-party suites are not evidence of rerunning an existing
    // check. GitHub Actions may genuinely queue before a job is created;
    // always block its queued suite. Required policy also blocks missing checks.
    if (suite.status === "queued" && suite.latest_check_runs_count === 0 &&
      suite.app.id !== 15368 && suite.app.slug !== "github-actions") continue;
    if (verifyOwn && suite === ownSuite) continue;
    if (!completed(suite)) pending.push("check suite " + suite.app.slug);
    else if (!allowed.has(suite.conclusion)) failures.push("check suite " + suite.app.slug + " (" + suite.conclusion + ")");
  }
  for (const c of checks) {
    // Only this exact runner job is necessarily still in progress while it
    // executes merge-review.sh. Do not ignore another agent or an old attempt.
    if (verifyOwn && c === ownCheck) continue;
    if (!completed(c)) pending.push(c.name);
    else if (!allowed.has(c.conclusion)) failures.push(c.name + " (" + c.conclusion + ")");
  }
  for (const s of statuses) {
    require(typeof s.context === "string" && s.context && ["pending", "success", "error", "failure"].includes(s.state), "Malformed latest status");
    if (s.state === "pending") pending.push(s.context);
    else if (s.state !== "success") failures.push(s.context + " (" + s.state + ")");
  }
  // The merge command treats both outcomes as a veto. Other callers still need the full diagnosis.
  function veto() {
    if (failures.length) return { state: "blocked", reason: failures.join(", ") };
    if (pending.length) return { state: "pending", reason: pending.join(", ") };
  }
  if (mergeOnly && (failures.length || pending.length)) return veto();

  let ownProven = false;
  if (verifyOwn) {
    const run = readActions("runs/" + ownMatch[1]);
    const jobs = pageRows(readActions("runs/" + ownMatch[1] + "/jobs?filter=all&per_page=100", true), "jobs");
    ownProven = ownOnly(run, jobs);
    if (!ownProven) {
      pending.push("check suite " + ownSuite.app.slug, ownCheck.name);
      if (mergeOnly) return veto();
    }
  }

  function matchesPull(run) {
    return !pull || run.event !== "pull_request" || run.pull_requests?.some((entry) =>
      entry.id === pull.id && entry.number === pull.number && entry.head?.sha === head &&
      entry.head.ref === pull.head.ref && entry.head.repo?.id === pull.head.repo.id &&
      entry.base?.sha === pull.base.sha && entry.base.ref === pull.base.ref &&
      entry.base.repo?.id === pull.base.repo.id);
  }
  const prefix = server + "/" + repository + "/actions/runs/";
  const names = new Set(required.filter((r) => r.workflow && r.app_id === 15368).map((r) => r.name));
  const runIds = new Map(), completedSuites = new Map();
  for (const c of checks) {
    if (!names.has(c.name) || c.app.id !== 15368 || c.app.slug !== "github-actions" || !String(c.details_url || "").startsWith(prefix)) continue;
    const match = /^([1-9]\d*)\/job\/([1-9]\d*)$/.exec(c.details_url.slice(prefix.length));
    if (!match || match[2] !== String(c.id)) continue;
    runIds.set(c.id, match[1]);
    if (completed(suiteById.get(c.check_suite.id))) completedSuites.set(match[1], c.check_suite.id);
  }
  // The list can supply a run, but never prove that one is absent.
  function listRuns() {
    const runs = new Map();
    try {
      const page = api("actions/runs?head_sha=" + head + "&per_page=100");
      for (const run of pageRows([page], "workflow_runs")) {
        if (positive(run.check_suite_id) && completedSuites.get(String(run.id)) === run.check_suite_id &&
          positive(run.run_attempt) && positive(run.workflow_id) &&
          run.head_sha === head && run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
          typeof run.path === "string" && run.path && typeof run.event === "string" && run.event && matchesPull(run)) {
          runs.set("runs/" + run.id, run);
        }
      }
    } catch {
      // An unavailable, truncated or ambiguous page leaves the individual reads in place.
      runs.clear();
    }
    return runs;
  }
  if (completedSuites.size > 1) {
    for (const [path, run] of listRuns()) {
      if (completed(run) && jobConclusions.has(run.conclusion)) listedRuns.set(path, run);
    }
  }
  const paths = new Set(required.filter((r) => r.workflow && r.app_id === 15368).map((r) => r.workflow));
  if (paths.size > 1 && new Set(runIds.values()).size > 1) {
    // Seed only exact paths. The normal run and pinned-ID checks still reject a replacement workflow.
    try {
      const rows = pageRows([api("actions/workflows?per_page=100")], "workflows", 101);
      require(new Set(rows.map((w) => w.path)).size === rows.length, "Ambiguous workflow paths");
      for (const w of rows) {
        if (paths.has(w.path) && w.state === "active") inventory.set("workflows/" + w.path.split("/").at(-1), w);
      }
    } catch {
      // A larger repository or an unavailable directory keeps the individual reads.
    }
  }
  const requiredSuites = new Set();
  for (const r of required) {
    let matching = checks.filter((c) => c.app.id === r.app_id && c.name === r.name);
    if (r.workflow) matching = matching.filter((c) => {
      const id = runIds.get(c.id);
      if (!id) return false;
      const run = readActions("runs/" + id);
      require(String(run.id) === id && run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
        run.head_sha === head, "Uncertain required workflow association");
      if (run.path !== r.workflow || run.event !== (r.event || "pull_request")) return false;
      const workflow = readActions("workflows/" + r.workflow.split("/").at(-1));
      require(positive(workflow.id) && workflow.id === run.workflow_id && workflow.path === r.workflow &&
        (r.workflow_id === undefined || r.workflow_id === workflow.id), "Uncertain required workflow identity");
      require(matchesPull(run), "Uncertain required workflow PR association");
      const jobs = pageRows(readActions("runs/" + run.id + "/jobs?filter=all&per_page=100", true), "jobs");
      require(run.check_suite_id === c.check_suite.id, "Required workflow belongs to a different suite");
      require(effectiveJobs(run, jobs).some((j) => j.id === c.id), "Uncertain required workflow job");
      if (run.status !== "completed") {
        if (!ownProven || !ownOnly(run, jobs)) pending.push(r.workflow);
      } else if (run.conclusion !== "success") failures.push(r.workflow + " (" + run.conclusion + ")");
      return true;
    });
    if (matching.length > 1) failures.push("Ambiguous required check " + r.name);
    else if (!matching.length) pending.push("Missing required check " + r.name);
    else if (!completed(matching[0])) pending.push("Required check " + r.name + " is still running");
    else if (matching[0].conclusion !== "success") failures.push("Required check " + r.name + " was not successful");
    else requiredSuites.add(matching[0].check_suite.id);
  }
  if (failures.length || pending.length) return veto();
  // A context already read can change without changing the number of contexts.
  require(statusPages.every((p) => p.state === (statuses.length ? "success" : "pending")), "Inconsistent combined status");
  function sameRun(current, seen) {
    return current.id === seen.id && current.head_sha === head && current.check_suite_id === seen.check_suite_id &&
      current.repository?.full_name === repository && current.head_repository?.full_name === repository &&
      current.workflow_id === seen.workflow_id && current.path === seen.path && current.event === seen.event;
  }
  const changed = { state: "pending", reason: "Workflow changed during CI inventory" };
  if (refreshedRuns) {
    // Even a run first seen on the retry can queue after its suite was read.
    if (listedRuns.size !== completedSuites.size || [...listedRuns.values()].some((run) => !allowed.has(run.conclusion))) return changed;
    for (const [path, seen] of refreshedRuns) {
      const run = listedRuns.get(path);
      if (!run || !sameRun(run, seen) || run.run_attempt !== seen.run_attempt || run.conclusion !== seen.conclusion) return changed;
    }
  }
  // A rerun can queue while we read another workflow's jobs, before its own
  // jobs change. Recheck even listed runs used by just one required check.
  const reruns = new Map();
  let latest;
  for (const path of new Set([...sharedRuns, ...listedRuns.keys()])) {
    const seen = inventory.get(path);
    let current;
    if (listedRuns.size > 1 && listedRuns.has(path)) current = (latest ??= listRuns()).get(path);
    if (!current) {
      // A rerun can queue during a direct check (including the active review's jobs).
      // Keep the original check order and never reuse an earlier list across that read.
      latest?.clear();
      current = api("actions/" + path);
    }
    require(sameRun(current, seen) && (!listedRuns.has(path) || matchesPull(current)), "Uncertain shared workflow identity");
    if (current.run_attempt !== seen.run_attempt || current.status !== seen.status || current.conclusion !== seen.conclusion) {
      // A same-named job in another workflow supplied no required-job evidence. Rebuild the full
      // inventory once if its rerun is already green: the workflow result alone cannot clear a failed job.
      if (refreshedRuns || !listedRuns.has(path) || requiredSuites.has(seen.check_suite_id) || !completed(current) || current.conclusion !== "success" ||
        !positive(current.run_attempt) || current.run_attempt <= seen.run_attempt) return changed;
      reruns.set(path, current);
    }
    // The review run can gain another job without changing its attempt or status.
    if (!completed(current)) {
      const jobs = pageRows(api("actions/" + path + "/jobs?filter=all&per_page=100", true), "jobs");
      require(ownOnly(current, jobs), "Review is no longer the only active job");
    }
  }
  if (!reruns.size) return { state: "ready" };
  // Keep the observed attempt even when the first list needed a direct lookup.
  for (const id of completedSuites.keys()) {
    const path = "runs/" + id;
    if (!reruns.has(path)) reruns.set(path, inventory.get(path));
  }
  return evaluateCI(options, api, reruns);
}

function main() {
  const head = process.argv[2], env = process.env;
  const repository = env.GITHUB_REPOSITORY, server = env.GITHUB_SERVER_URL;
  require(repository && server && attempt.test(env.GITHUB_RUN_ID || "") &&
    attempt.test(env.GITHUB_RUN_ATTEMPT || "") && attempt.test(env.JOB_CHECK_RUN_ID || "") &&
    attempt.test(env.PR_NUMBER || "") && attempt.test(env.CHECK_ID || "") &&
    env.BOT_LOGIN?.endsWith("[bot]") && env.REVIEW_ACTIONS_TOKEN, "Missing trusted review/CI context");
  const detailsURL = server + "/" + repository + "/actions/runs/" + env.GITHUB_RUN_ID + "/job/" + env.JOB_CHECK_RUN_ID;
  const reviewURL = detailsURL + "?pr=" + env.PR_NUMBER + "&attempt=" + env.GITHUB_RUN_ATTEMPT;
  // Use the workflow's separately scoped read token for inventory (the App
  // may not have commit-status permission). Never print either credential.
  function api(path, paginated = false, app = false) {
    const args = ["api", "repos/" + repository + "/" + path];
    if (paginated) args.push("--paginate");
    const options = { encoding: "utf8", timeout: 20_000, maxBuffer: 32 * 1024 * 1024 };
    const response = execFileSync("gh", args, {
      ...options, stdio: ["ignore", "pipe", "pipe"],
      env: app ? env : { ...env, GH_TOKEN: env.REVIEW_ACTIONS_TOKEN },
    });
    // Older runner versions of gh support --paginate without --slurp.
    return JSON.parse(paginated ? execFileSync("jq", ["-cs", "."], { ...options, input: response, stdio: "pipe" }) : response);
  }
  // PR reads use the existing App credential, which already has PR access.
  // The workflow token is restricted to inventory endpoints.
  const pull = api("pulls/" + env.PR_NUMBER, false, true);
  const identity = (p) => [p.id, p.number, p.state, p.draft, p.head?.sha, p.head?.ref, p.head?.repo?.id, p.head?.repo?.full_name,
    p.base?.sha, p.base?.ref, p.base?.repo?.id, p.base?.repo?.full_name];
  // With a repository policy, the trusted caller supplies the same frozen
  // identity to both gates. Do not accept two matching observations of a
  // different PR identity if the branch is retargeted back before merge.
  const expected = process.argv[3] === undefined ? identity(pull) : JSON.parse(process.argv[3]);
  require(Array.isArray(expected) && expected.length === 12 &&
    JSON.stringify(identity(pull)) === JSON.stringify(expected), "Current PR differs from frozen merge identity");
  require(positive(pull.id) && String(pull.number) === env.PR_NUMBER && pull.state === "open" &&
    pull.draft === false && pull.head?.sha === head && pull.head?.repo?.full_name === repository &&
    pull.base?.repo?.full_name === repository && sha.test(pull.base?.sha) &&
    positive(pull.head.repo.id) && pull.head.repo.id === pull.base.repo.id, "Uncertain current PR");
  function resolveReview(checks) {
    // After an autofix the original check can belong to a different head.
    const check = checks.find((c) => String(c.id) === env.CHECK_ID) ?? api("check-runs/" + env.CHECK_ID);
    const slug = env.BOT_LOGIN.slice(0, -5);
    require(String(check.id) === env.CHECK_ID && check.app?.slug === slug && check.name === "code-review" &&
      check.details_url === reviewURL && positive(check.app.id), "Uncertain current review check identity");
    return { appId: check.app.id, slug, detailsURL: reviewURL };
  }
  const result = evaluateCI({
    head, repository, server, pull, resolveReview, mergeOnly: process.argv[4] === "--merge-only",
    ownJob: { id: Number(env.JOB_CHECK_RUN_ID), detailsURL, runAttempt: Number(env.GITHUB_RUN_ATTEMPT) },
    required: JSON.parse(env.MERGE_CI_REQUIRED_CHECKS || "[]"),
  }, api);
  if (result.state === "ready") {
    require(JSON.stringify(identity(api("pulls/" + env.PR_NUMBER, false, true))) === JSON.stringify(expected), "Current PR moved during CI inventory");
    return;
  }
  console.error("Exact-head CI merge deferred:", result.reason);
  process.exitCode = result.state === "pending" ? 2 : 1;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); } catch (error) {
    // Never expose gh stderr/arguments/credentials; an unknown inventory
    // does not establish absence of unfinished or failed checks.
    console.error("Exact-head CI merge deferred: CI inventory could not be verified.");
    process.exitCode = 1;
  }
}
