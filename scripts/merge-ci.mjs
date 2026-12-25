import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const sha = /^[a-f0-9]{40}$/;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const attempt = /^[1-9]\d*$/;
const completed = (check) => check.status === "completed";
const allowed = new Set(["success", "skipped", "neutral"]);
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
export function evaluateCI({ head, review, ownJob, required = [], repository, server, pull }, api) {
  require(sha.test(head) && positive(review.appId) && typeof review.slug === "string" &&
    typeof review.detailsURL === "string" && review.detailsURL.startsWith(server + "/" + repository + "/actions/runs/"), "Invalid reviewed CI identity");
  require(Array.isArray(required) && required.every((r) => positive(r.app_id) && typeof r.name === "string" && r.name &&
    (r.workflow === undefined || /^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(r.workflow)) &&
    (r.event === undefined || (r.workflow && ["pull_request", "push"].includes(r.event)))), "Invalid configured required checks");
  const checks = pageRows(api("commits/" + head + "/check-runs?filter=latest&per_page=100", true), "check_runs");
  // GitHub searches only the latest 1,000 suites. A suite can have no runs.
  const suites = api("commits/" + head + "/check-suites?per_page=1");
  require(positive(suites.total_count) && suites.total_count < 1000, "Unknown or capped check suite inventory");
  const statusPages = api("commits/" + head + "/status?per_page=100", true);
  const statuses = pageRows(statusPages, "statuses");
  // The combined endpoint reports pending even when there are zero contexts.
  require(statusPages.every((p) => p.sha === head), "Status inventory belongs to another commit");
  require(new Set(statuses.map((s) => s.context)).size === statuses.length, "Ambiguous latest status context");
  require(checks.every((c) => c.head_sha === head && positive(c.app?.id) && typeof c.name === "string" &&
    (completed(c) || waiting.has(c.status)) && (completed(c) ? typeof c.conclusion === "string" : c.conclusion === null)), "Malformed or wrong-head check");
  const reviewed = checks.filter((c) => c.name === "code-review" && c.app.id === review.appId &&
    c.app.slug === review.slug && c.details_url === review.detailsURL);
  if (reviewed.length !== 1 || !completed(reviewed[0]) || reviewed[0].conclusion !== "success") return { state: "blocked", reason: "Missing exact published review check" };
  const failures = [], pending = [];
  for (const c of checks) {
    // Only this exact runner job is necessarily still in progress while it
    // executes merge-review.sh. Do not ignore another agent or an old attempt.
    if (ownJob && c.id === ownJob.id && c.app.id === 15368 && c.app.slug === "github-actions" &&
      c.details_url === ownJob.detailsURL && c.status === "in_progress") continue;
    if (!completed(c)) pending.push(c.name);
    else if (!allowed.has(c.conclusion)) failures.push(c.name + " (" + c.conclusion + ")");
  }
  for (const s of statuses) {
    require(typeof s.context === "string" && s.context && ["pending", "success", "error", "failure"].includes(s.state), "Malformed latest status");
    if (s.state === "pending") pending.push(s.context);
    else if (s.state !== "success") failures.push(s.context + " (" + s.state + ")");
  }
  for (const r of required) {
    let matching = checks.filter((c) => c.app.id === r.app_id && c.name === r.name);
    if (r.workflow) matching = matching.filter((c) => {
      const prefix = server + "/" + repository + "/actions/runs/";
      if (!String(c.details_url || "").startsWith(prefix)) return false;
      const match = /^([1-9]\d*)\/job\/([1-9]\d*)$/.exec(c.details_url.slice(prefix.length));
      if (!match || match[2] !== String(c.id) || c.app.id !== 15368 || c.app.slug !== "github-actions") return false;
      const run = api("actions/runs/" + match[1]);
      require(String(run.id) === match[1] && run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
        run.head_sha === head, "Uncertain required workflow association");
      if (run.path !== r.workflow || run.event !== (r.event || "pull_request")) return false;
      const workflow = api("actions/workflows/" + r.workflow.split("/").at(-1));
      require(positive(workflow.id) && workflow.id === run.workflow_id && workflow.path === r.workflow, "Uncertain required workflow identity");
      if (pull && run.event === "pull_request") require(run.pull_requests?.some((entry) =>
        entry.id === pull.id && entry.number === pull.number && entry.head?.sha === head &&
        entry.head.ref === pull.head.ref && entry.head.repo?.id === pull.head.repo.id &&
        entry.base?.sha === pull.base.sha && entry.base.ref === pull.base.ref &&
        entry.base.repo?.id === pull.base.repo.id), "Uncertain required workflow PR association");
      if (run.status !== "completed") pending.push(r.workflow);
      else if (run.conclusion !== "success") failures.push(r.workflow + " (" + run.conclusion + ")");
      const jobs = pageRows(api("actions/runs/" + run.id + "/jobs?filter=latest&per_page=100", true), "jobs");
      require(jobs.some((j) => j.id === c.id && j.head_sha === head && j.run_id === run.id && j.name === c.name &&
        j.status === c.status && j.conclusion === c.conclusion), "Uncertain required workflow job");
      return true;
    });
    if (matching.length > 1) failures.push("Ambiguous required check " + r.name);
    else if (!matching.length) pending.push("Missing required check " + r.name);
    else if (!completed(matching[0])) pending.push("Required check " + r.name + " is still running");
    else if (matching[0].conclusion !== "success") failures.push("Required check " + r.name + " was not successful");
  }
  if (failures.length) return { state: "blocked", reason: failures.join(", ") };
  if (pending.length) return { state: "pending", reason: pending.join(", ") };
  // A context already read can change without changing the number of contexts.
  require(statusPages.every((p) => p.state === (statuses.length ? "success" : "pending")), "Inconsistent combined status");
  return { state: "ready" };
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
  const identity = (p) => [p.id, p.number, p.state, p.draft, p.head?.sha, p.head?.ref,
    p.head?.repo?.id, p.base?.sha, p.base?.ref, p.base?.repo?.id];
  require(positive(pull.id) && String(pull.number) === env.PR_NUMBER && pull.state === "open" &&
    pull.draft === false && pull.head?.sha === head && pull.head?.repo?.full_name === repository &&
    pull.base?.repo?.full_name === repository && sha.test(pull.base?.sha) &&
    positive(pull.head.repo.id) && pull.head.repo.id === pull.base.repo.id, "Uncertain current PR");
  const check = api("check-runs/" + env.CHECK_ID);
  const slug = env.BOT_LOGIN.slice(0, -5);
  require(String(check.id) === env.CHECK_ID && check.app?.slug === slug && check.name === "code-review" &&
    check.details_url === reviewURL && positive(check.app.id), "Uncertain current review check identity");
  const result = evaluateCI({
    head, repository, server, pull, review: { appId: check.app.id, slug, detailsURL: reviewURL },
    ownJob: { id: Number(env.JOB_CHECK_RUN_ID), detailsURL },
    required: JSON.parse(env.MERGE_CI_REQUIRED_CHECKS || "[]"),
  }, api);
  if (result.state === "ready") {
    require(JSON.stringify(identity(api("pulls/" + env.PR_NUMBER, false, true))) === JSON.stringify(identity(pull)), "Current PR moved during CI inventory");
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
