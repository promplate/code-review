import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dir, "..");
const head = "24eb6528ef147f36da1f862e52c6d1b001861b29";
const fake = `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const env=process.env,args=process.argv.slice(2),path=args.find((arg)=>arg.startsWith("repos/promplate/platform/"))?.split("repos/promplate/platform/")[1];
const dir=env.RUNNER_TEMP, attempted=existsSync(dir+"/attempted");
appendFileSync(dir+"/calls",JSON.stringify(args)+"\\n");
const h=env.TEST_HEAD, base="b".repeat(40), repository={id:12,full_name:"promplate/platform"};
const pull={id:100,number:3184,state:"open",draft:false,head:{sha:h,ref:"fix",repo:repository},base:{sha:base,ref:"main",repo:repository}};
const root="https://github.com/promplate/platform/actions/runs/", own=root+"51773582102/job/160056555322";
const review={id:160056680148,name:"code-review",head_sha:h,app:{id:5504457,slug:"muspi-merol-review"},status:"completed",conclusion:"success",details_url:own+"?pr=3184&attempt=1"};
const ownJob={id:160056555322,name:"agent / agent",head_sha:h,app:{id:15368,slug:"github-actions"},status:"in_progress",conclusion:null,details_url:own};
const pending=env.TEST_CASE==="pending" || (env.TEST_CASE==="retry"&&attempted);
const ci={...ownJob,id:160059128197,name:"check",details_url:root+"51773582115/job/160059128197",status:pending?"in_progress":"completed",conclusion:pending?null:"success"};
let value;
if(args[0]==="api"){
 if(args.includes("--slurp"))process.exit(1);
 if(path==="pulls/3184"){
  if(args.includes("--jq")){console.log("open "+h);process.exit(0)}
  if(env.GH_TOKEN!=="read-only-test")process.exit(90);
  const count=existsSync(dir+"/read-pr");writeFileSync(dir+"/read-pr","");
  value=env.TEST_CASE==="move-base"&&count?{...pull,base:{...pull.base,sha:"c".repeat(40)}}:pull;
 }else if(args[1]==="graphql"){console.log("d".repeat(40));process.exit(0)}
 else if(path?.startsWith("contents/")){console.log("exit 0");process.exit(0)}
 else{
  if(env.GH_TOKEN!=="read-only-test")process.exit(90);
  if(path==="check-runs/160056680148")value=review;
  else if(path?.startsWith("commits/"+h+"/check-suites?"))value={total_count:3};
  else if(path?.startsWith("commits/"+h+"/check-runs?"))value={total_count:3,check_runs:[review,ownJob,ci]};
  else if(path?.startsWith("commits/"+h+"/status?")){
   if(env.TEST_CASE==="unknown")process.exit(1);
   value={sha:h,total_count:0,statuses:[],state:"pending"};
   if(env.TEST_CASE==="changed"||env.TEST_CASE==="stable"){
    if(!args.includes("--paginate"))process.exit(1);
    const statuses=Array.from({length:101},(_,i)=>({id:i+1,context:"ci-"+i,state:"success"}));
    console.log(JSON.stringify({sha:h,total_count:101,statuses:statuses.slice(0,100),state:"success"}));
    value={sha:h,total_count:101,statuses:statuses.slice(100),state:env.TEST_CASE==="changed"?"failure":"success"};
   }
  }else process.exit(99);
 }
 console.log(JSON.stringify(value));process.exit(0);
}
if(args[0]==="pr"&&args[1]==="merge"){
 if(env.TEST_CASE==="retry"&&!attempted){writeFileSync(dir+"/attempted","");console.error("Bad Gateway (HTTP 502)");process.exit(1)}
 process.exit(0)
}
process.exit(99);
`;
function run(scenario: string, strict = true, policy = true) {
  const dir = mkdtempSync(join(tmpdir(), "review-ci-"));
  try {
    writeFileSync(join(dir, "gh"), fake, { mode: 0o755 });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "calls"), "");
    writeFileSync(join(dir, "review.json"), JSON.stringify({ conclusion: "success", merge: { method: "squash", subject: "fix race", body: "" } }));
    writeFileSync(join(dir, "published-head"), head + "\n");
    const env = {
      ...process.env, PATH: dir + ":" + process.env.PATH, RUNNER_TEMP: dir, GITHUB_ACTION_PATH: root,
      GITHUB_REPOSITORY: "promplate/platform", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "51773582102",
      GITHUB_RUN_ATTEMPT: "1", JOB_CHECK_RUN_ID: "160056555322", PR_NUMBER: "3184", CHECK_ID: "160056680148",
      BOT_LOGIN: "muspi-merol-review[bot]", REVIEW_ACTIONS_TOKEN: "read-only-test", REQUIRE_GREEN_CI: String(strict),
      MERGE_CI_REQUIRED_CHECKS: "[]", MERGE_GATE_FILE: policy ? ".github/scripts/ui-merge-gate.sh" : "",
      TEST_HEAD: head, TEST_CASE: scenario, GH_TOKEN: "",
    };
    const result = Bun.spawnSync(["bash", join(root, "scripts/merge-review.sh")], { env, timeout: 15000 });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(),
      merges: calls.filter((args) => args[0] === "pr" && args[1] === "merge"),
      inventories: calls.filter((args) => args[1]?.includes("/check-runs?")) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("actual trusted merge command does not execute while exact #3184 check is in progress", () => {
  for (const policy of [true, false]) {
    const pending = run("pending", true, policy);
    expect(pending.code).toBe(0);
    expect(pending.merges).toHaveLength(0);
    expect(pending.inventories).toHaveLength(1);
    expect(pending.stderr).toContain("Exact-head CI merge deferred: check");
    const green = run("green", true, policy);
    expect(green.code).toBe(0);
    expect(green.merges).toHaveLength(1);
    expect(green.merges[0]).toContain("--match-head-commit");
  }
});
test("every actual merge retry re-reads exact CI after backoff", () => {
  for (const policy of [true, false]) {
    const retry = run("retry", true, policy);
    expect(retry.code).toBe(0);
    expect(retry.merges).toHaveLength(1);
    expect(retry.inventories).toHaveLength(2);
    expect(retry.stderr).toContain("Exact-head CI merge deferred: check");
  }
});
test("a context from the first page can fail while fetching the second page", () => {
  expect(run("stable").merges).toHaveLength(1);
  expect(run("changed").merges).toHaveLength(0);
});
test("status read uncertainty or PR base drift prevents any merge", () => {
  for (const policy of [true, false]) {
    for (const name of ["unknown", "move-base"]) {
      const result = run(name, true, policy);
      expect(result.code).toBe(0);
      expect(result.merges).toHaveLength(0);
    }
  }
});
test("existing consumers without opt-in retain prior behavior", () => {
  for (const policy of [true, false]) {
    const result = run("pending", false, policy);
    expect(result.code).toBe(0);
    expect(result.merges).toHaveLength(1);
    expect(result.inventories).toHaveLength(0);
  }
});
