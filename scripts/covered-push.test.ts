import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const homes: string[] = [];
const skipStep = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")).runs.steps
  .find((step: any) => step.name === "Skip pushes reviewed PRs already cover").run
  .replaceAll("${{ github.repository }}", "owner/repo");

const marker = (head: string) => `<!-- code-review:reviewed-head=${head} -->`;
const review = (state: string, commit_id: string, login = "reviewer[bot]", body = marker(commit_id)) => ({ state, commit_id, body, user: { login } });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "covered-push-"));
  homes.push(dir);
  const repo = join(dir, "repo"), bin = join(dir, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.com",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const commit = (source: string, message: string) => {
    writeFileSync(join(repo, "app.py"), source);
    git("add", "app.py");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const base = commit("safe = True\n", "base");
  const blocker = commit("safe=False\n", "introduce blocker");
  const tip = commit("safe = False\n", "format only");
  git("checkout", "-q", "--detach", base);
  git("merge", "--squash", tip);
  git("commit", "-qm", "squash");
  const head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}");
  const write = (name: string, value: unknown) => writeFileSync(join(dir, `${name}.json`), JSON.stringify(value));
  const reviews = (pages: ReturnType<typeof review>[][]) => {
    let id = 0;
    write("reviews", pages.map(page => page.map(entry => ({ id: ++id, ...entry }))));
  };
  write("pulls", [[{ number: 7, merged_at: "2026-11-28T20:00:00Z", head: { sha: tip } }]]);
  write("commit", { tree: { sha: tree } });
  // This is a commit-level verdict: the formatter introduced no blocker, but the tree still contains one.
  write("checks", { check_runs: [{ status: "completed", conclusion: "success", app: { slug: "reviewer" } }] });
  reviews([[review("CHANGES_REQUESTED", tip)]]);
  writeFileSync(join(dir, "requests"), "");
  writeFileSync(join(dir, "github-env"), "");
  writeFileSync(join(bin, "gh"), `#!/bin/bash
echo "$2" >> "$RUNNER_TEMP/requests"
case "$2" in
  graphql) kind=graphql ;;
  repos/owner/repo/commits/*/pulls*) kind=pulls ;;
  repos/owner/repo/git/commits/*) kind=commit ;;
  repos/owner/repo/pulls/7/reviews*) kind=reviews ;;
  repos/owner/repo/pulls/*/reviews*) kind="reviews$(printf '%s' "$2" | cut -d/ -f5)" ;;
  repos/owner/repo/commits/*/check-runs*) kind=checks ;;
  repos/owner/repo/check-runs)
    printf '%s\\n' "$@" > "$RUNNER_TEMP/published-check"
    echo '{"id":10}'
    exit 0 ;;
  *) exit 1 ;;
esac
if [[ " $* " == *" --slurp "* ]]; then echo "unknown flag: --slurp" >&2; exit 1; fi
if [[ "$kind" == pulls || "$kind" == reviews* ]]; then
  page='.[0]'
  [[ " $* " != *" --paginate "* ]] || page='.[]'
  jq "$page" "$RUNNER_TEMP/$kind.json"
else
  cat "$RUNNER_TEMP/$kind.json"
fi
# A later page can fail after gh has already printed an older approval.
[[ "$FAIL_API" != "$kind" && "$FAIL_API" != "$2" ]]
`);
  chmodSync(join(bin, "gh"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, CODEX_HOME: join(dir, "session"),
    GITHUB_ACTION_PATH: root, GITHUB_REPOSITORY: "owner/repo", BOT_LOGIN: "reviewer[bot]",
    GITHUB_ENV: join(dir, "github-env"), BEFORE: base, HEAD_SHA: head, HEAD_BRANCH: "", FAIL_API: "" };
  const run = (from = base, to = head, extra: Record<string, string> = {}) => Bun.spawnSync(
    ["bash", join(root, "scripts/covered-push.sh"), from, to], { cwd: repo, env: { ...env, ...extra }, timeout: 3000 });
  const action = () => Bun.spawnSync(["bash", "-eo", "pipefail", "-c", skipStep], { cwd: repo, env, timeout: 3000 });
  const association = (oid = tip, treeOid = tree) => {
    const pull = { number: 7, merged: true, headRefOid: tip, commits: { nodes: [{ commit: { oid, tree: { oid: treeOid } } }] } };
    const associatedPullRequests = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [pull] };
    return { data: { repository: { nameWithOwner: "owner/repo", object: { oid: head, associatedPullRequests } } } };
  };
  const requests = () => readFileSync(join(dir, "requests"), "utf8").trim().split("\n");
  return { dir, repo, env, base, blocker, tip, head, tree, git, write, reviews, run, action, association, requests };
}

afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a squash preserves the whole PR's blocker despite the formatter's successful check", () => {
  const setup = fixture();
  setup.write("graphql", setup.association());
  expect(setup.head).not.toBe(setup.tip);
  expect(setup.git("rev-parse", `${setup.tip}^{tree}`)).toBe(setup.tree);
  const result = setup.run();
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(`failure ${setup.tip}\n`);
  expect(setup.requests()).toEqual(["graphql", "repos/owner/repo/pulls/7/reviews?per_page=100"]);
});

test("an empty association list needs no further GitHub reads", () => {
  const setup = fixture();
  const response = setup.association();
  const pulls = response.data.repository.object.associatedPullRequests;
  pulls.nodes = [];
  pulls.totalCount = 0;
  setup.write("graphql", response);
  expect(setup.run().exitCode).toBe(1);
  expect(setup.requests()).toEqual(["graphql"]);
});

test("a different PR tree needs no further GitHub reads", () => {
  const setup = fixture();
  setup.write("graphql", setup.association(setup.tip, setup.git("rev-parse", setup.base + "^{tree}")));
  expect(setup.run().exitCode).toBe(1);
  expect(setup.requests()).toEqual(["graphql"]);
});

test.each(["partial", "wrong commit", "failed request", "wrong push", "unmerged", "truncated"])("%s association still checks all REST pages for conflicting verdicts", scenario => {
  const setup = fixture();
  const response = setup.association(scenario === "wrong commit" ? setup.blocker : setup.tip);
  const commit = response.data.repository.object;
  if (scenario === "wrong push") commit.oid = setup.tip;
  if (scenario === "unmerged") commit.associatedPullRequests.nodes[0].merged = false;
  if (scenario === "truncated") commit.associatedPullRequests.pageInfo.hasNextPage = true;
  setup.write("graphql", scenario === "partial" ? { ...response, errors: [{ message: "incomplete" }] } : response);
  setup.write("pulls", [7, 8].map(number => [{ number, merged_at: "2026-11-28T20:00:00Z", head: { sha: setup.tip } }]));
  setup.write("reviews8", [[review("APPROVED", setup.tip)]]);
  const result = setup.run(setup.base, setup.head, { FAIL_API: scenario === "failed request" ? "graphql" : "" });
  expect(result.exitCode).toBe(1);
  expect(setup.requests()).toContain("repos/owner/repo/pulls/8/reviews?per_page=100");
});

test("a merged PR on a later association page can still cover the push", () => {
  const setup = fixture();
  setup.write("pulls", [
    [{ number: 6, merged_at: null, head: { sha: setup.tip } }],
    [{ number: 7, merged_at: "2026-11-28T20:00:00Z", head: { sha: setup.tip } }],
  ]);
  setup.reviews([[review("APPROVED", setup.tip)]]);
  const result = setup.run();
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(`success ${setup.tip}\n`);
});

test.each(["APPROVED", "CHANGES_REQUESTED"])("a paginated %s on the exact PR head safely reuses its tree verdict", state => {
  const setup = fixture();
  setup.write("graphql", setup.association());
  setup.reviews([
    [review(state === "APPROVED" ? "CHANGES_REQUESTED" : "APPROVED", setup.tip)],
    [review(state, setup.tip), review("COMMENTED", setup.tip), review("APPROVED", setup.tip, "another-bot[bot]")],
  ]);
  const result = setup.run();
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(`${state === "APPROVED" ? "success" : "failure"} ${setup.tip}\n`);
});

test.each([
  "missing", "comment only", "other reviewer", "old head", "dismissed", "pending", "later review of another head", "missing bot",
])("%s provides no full-tree verdict even with a successful commit check", scenario => {
  const setup = fixture();
  let pages: ReturnType<typeof review>[][];
  switch (scenario) {
    case "missing": pages = [[]]; break;
    case "comment only": pages = [[review("COMMENTED", setup.tip)]]; break;
    case "other reviewer": pages = [[review("APPROVED", setup.tip, "another-bot[bot]")]]; break;
    case "old head": pages = [[review("APPROVED", setup.blocker)]]; break;
    case "dismissed": pages = [[review("APPROVED", setup.tip)], [review("DISMISSED", setup.tip)]]; break;
    case "pending": pages = [[review("APPROVED", setup.tip)], [review("PENDING", setup.tip)]]; break;
    case "later review of another head": pages = [[review("APPROVED", setup.tip)], [review("CHANGES_REQUESTED", setup.blocker)]]; break;
    default: pages = [[review("APPROVED", setup.tip)]];
  }
  setup.reviews(pages);
  const result = setup.run(setup.base, setup.head, scenario === "missing bot" ? { BOT_LOGIN: "" } : {});
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  if (scenario === "missing bot") expect(readFileSync(join(setup.dir, "requests"), "utf8")).toBe("");
});

test.each(["unmerged", "different tree", "empty base", "unknown base", "rewind"])("%s cannot reuse a PR verdict", scenario => {
  const setup = fixture();
  setup.reviews([[review("APPROVED", setup.tip)]]);
  if (scenario === "unmerged") setup.write("pulls", [[{ number: 7, merged_at: null, head: { sha: setup.tip } }]]);
  if (scenario === "different tree") setup.write("commit", { tree: { sha: setup.git("rev-parse", `${setup.base}^{tree}`) } });
  const from = scenario === "empty base" ? "" : scenario === "unknown base" ? "0".repeat(40) : scenario === "rewind" ? setup.head : setup.base;
  const result = setup.run(from, scenario === "rewind" ? setup.base : setup.head);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
});

test.each(["pulls", "commit", "reviews"])("a failed %s read cannot reuse a partial response", kind => {
  const setup = fixture();
  setup.reviews([[review("APPROVED", setup.tip)]]);
  const result = setup.run(setup.base, setup.head, { FAIL_API: kind });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
});

test("malformed review data falls back to normal push review", () => {
  const setup = fixture();
  writeFileSync(join(setup.dir, "reviews.json"), "[");
  const result = setup.run();
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
});

test.each(["commit", "reviews"])("a failed %s read on a second PR can hide a conflicting verdict", kind => {
  const setup = fixture();
  setup.write("pulls", [[
    { number: 7, merged_at: "2026-11-28T20:00:00Z", head: { sha: setup.tip } },
    { number: 8, merged_at: "2026-11-28T21:00:00Z", head: { sha: setup.head } },
  ]]);
  setup.reviews([[review("APPROVED", setup.tip)]]);
  setup.write("reviews8", [[review("CHANGES_REQUESTED", setup.head)]]);
  const path = kind === "commit" ? `git/commits/${setup.head}` : "pulls/8/reviews?per_page=100";
  const result = setup.run(setup.base, setup.head, { FAIL_API: `repos/owner/repo/${path}` });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
});

test.each([false, true])("the push step records a skip only with a full-tree verdict (covered: %s)", covered => {
  const setup = fixture();
  if (!covered) setup.reviews([[]]);
  expect(setup.action().exitCode).toBe(0);
  const published = join(setup.dir, "published-check"), history = join(setup.dir, "session/check-runs.jsonl");
  expect(existsSync(published)).toBe(covered);
  expect(existsSync(history)).toBe(covered);
  expect(readFileSync(join(setup.dir, "github-env"), "utf8")).toBe(covered ? "SKIP=true\nRECORDED_SKIP=true\n" : "");
  if (covered) {
    const check = readFileSync(published, "utf8");
    expect(check).toContain("conclusion=failure\n");
    expect(check).toContain("output[title]=Changes requested on merged PR\n");
    expect(check).toContain(`head_sha=${setup.head}\n`);
    expect(JSON.parse(readFileSync(history, "utf8"))).toEqual({ sha: setup.head, id: "" });
  }
});

test("two merged PRs on one head must agree before their tree reuses a verdict", () => {
  const setup = fixture();
  const response = setup.association();
  response.data.repository.object.associatedPullRequests.totalCount = 2;
  setup.write("graphql", response);
  // The same commit is the head of two merged PRs, one that asked for changes and one that approved.
  setup.write("pulls", [[
    { number: 7, merged_at: "2026-11-28T20:00:00Z", head: { sha: setup.tip } },
    { number: 8, merged_at: "2026-11-28T21:00:00Z", head: { sha: setup.tip } },
  ]]);
  setup.write("reviews8", [[{ id: 9, ...review("APPROVED", setup.tip) }]]);
  const result = setup.run();
  // Following the API's order would publish a verdict for a tree two merged PRs disagree about.
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
});

test.each(["", "stale marker"])("a newer approval without valid publisher evidence does not revive an older one (%s)", body => {
  const setup = fixture();
  setup.reviews([[review("APPROVED", setup.tip)], [
    { ...review("APPROVED", setup.tip, "reviewer[bot]", body ? marker(setup.blocker) : ""), submitted_at: "2026-12-05T00:00:00Z" },
  ]]);
  expect(setup.run().exitCode).toBe(1);
});

test("the publisher attests to its checkout when it first submits a bodyless approval", () => {
  const setup = fixture();
  const gh = join(setup.dir, "bin", "gh");
  writeFileSync(gh, `#!/bin/bash
case "$2" in
  repos/owner/repo/pulls/7) printf 'open %s\\n' "$HEAD_SHA";;
  repos/owner/repo/pulls/7/reviews\?*) cat "$RUNNER_TEMP/pr-reviews.json";;
  repos/owner/repo/pulls/7/files\?*) echo '{}';;
  graphql) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}';;
  repos/owner/repo/pulls/7/reviews) cp "$4" "$RUNNER_TEMP/submitted-review.json";;
  *) exit 1;;
esac
`);
  setup.write("review", { conclusion: "success", summary: "", annotations: [], commits: [{ sha: setup.head }] });
  const publish = () => Bun.spawnSync(["bash", join(root, "scripts/publish-pr.sh")], {
    cwd: setup.repo,
    env: { ...setup.env, PR_NUMBER: "7", PR_AUTHOR: "contributor", REVIEW_HOSTED: "false", GITHUB_SERVER_URL: "https://github.com" },
    timeout: 3000,
  });
  setup.write("pr-reviews", []);
  const posted = join(setup.dir, "submitted-review.json");
  const first = publish();
  expect(first.stderr.toString()).toBe("");
  expect(first.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(posted, "utf8"))).toEqual({
    event: "APPROVE", body: marker(setup.head), commit_id: setup.head,
  });
  rmSync(posted);
  setup.write("pr-reviews", [review("APPROVED", setup.tip)]);
  expect(publish().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(posted, "utf8"))).toEqual({
    event: "APPROVE", body: marker(setup.head), commit_id: setup.head,
  });
  rmSync(posted);
  setup.write("pr-reviews", [review("APPROVED", setup.head, "reviewer[bot]", "")]);
  expect(publish().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(posted, "utf8")).body).toBe(marker(setup.head));
  rmSync(posted);
  setup.write("pr-reviews", [review("APPROVED", setup.head)]);
  expect(publish().exitCode).toBe(0);
  expect(existsSync(posted)).toBe(false);
});
