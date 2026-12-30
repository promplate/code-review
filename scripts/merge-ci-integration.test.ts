import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dir, "..");
const head = "24eb6528ef147f36da1f862e52c6d1b001861b29";
const originalHead = "a".repeat(40);
const fake = `#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const env=process.env,args=process.argv.slice(2),path=args.find((arg)=>arg.startsWith("repos/promplate/platform/"))?.split("repos/promplate/platform/")[1];
const dir=env.RUNNER_TEMP, attempted=existsSync(dir+"/attempted"), policyChecked=existsSync(dir+"/policy-checked");
appendFileSync(dir+"/calls",JSON.stringify(args)+"\\n");
const h=env.TEST_HEAD, base="b".repeat(40), repository={id:12,full_name:"promplate/platform"};
const pull={id:100,number:3184,state:"open",draft:false,head:{sha:h,ref:"fix",repo:repository},base:{sha:base,ref:"main",repo:repository}};
const root="https://github.com/promplate/platform/actions/runs/", own=root+"51773582102/job/160056555322";
const review={id:160056680148,name:"code-review",head_sha:env.TEST_CASE?.startsWith("autofix")?env.HEAD_SHA:h,app:{id:5504457,slug:"muspi-merol-review"},status:"completed",conclusion:"success",details_url:own+"?pr=3184&attempt=1",check_suite:{id:139928224134}};
const ownJob={id:160056555322,name:"agent / agent",head_sha:h,app:{id:15368,slug:"github-actions"},status:"in_progress",conclusion:null,details_url:own,check_suite:{id:139928635968}};
const sibling={...ownJob,id:160056518598,name:"agent / authorize / Check write access",status:"completed",conclusion:"success",details_url:root+"51773582102/job/160056518598"};
const pending=env.TEST_CASE==="pending" || (env.TEST_CASE==="retry"&&attempted);
const ci={...ownJob,id:160059128197,name:"check",check_suite:{id:139928636023},details_url:root+"51773582115/job/160059128197",status:pending?"in_progress":"completed",conclusion:pending?null:"success"};
let value;
if(args[0]==="api"){
 if(args.includes("--slurp"))process.exit(1);
 if(path==="pulls/3184"){
  if(args.includes("--jq")){
   if(args.includes(".base.ref")){console.log(policyChecked?"release":"main");process.exit(0)}
   console.log("open "+h);process.exit(0)
  }
  if(env.GH_TOKEN==="read-only-test")process.exit(90);
  const count=existsSync(dir+"/read-pr")?Number(readFileSync(dir+"/read-pr","utf8")):0;writeFileSync(dir+"/read-pr",String(count+1));
  if(env.TEST_CASE==="final-identity-unavailable"&&count===4)process.exit(1);
  if(env.TEST_CASE==="initial-exhausted"||(env.TEST_CASE==="initial-retry"&&!count)){console.error("Bad Gateway (HTTP 502)");process.exit(1)}
  value=env.TEST_CASE==="move-base"&&count?{...pull,base:{...pull.base,sha:"c".repeat(40)}}:pull;
  if(env.TEST_CASE==="hosted-own")value.user={login:env.BOT_LOGIN};
  if(env.TEST_CASE==="hosted-other")value.user={login:"author"};
  if(env.TEST_CASE==="closed")value={...pull,state:"closed"};
  if(env.TEST_CASE==="moved")value={...pull,head:{...pull.head,sha:"e".repeat(40)}};
  if((env.TEST_CASE==="retarget-after-policy"&&policyChecked)||(env.TEST_CASE==="retarget-after-retry"&&attempted))value={...pull,base:{...pull.base,ref:"release",sha:"c".repeat(40)}};
  if(env.TEST_CASE==="base-sha-after-policy"&&policyChecked)value={...pull,base:{...pull.base,sha:"c".repeat(40)}};
  if(env.TEST_CASE==="head-ref-after-policy"&&policyChecked)value={...pull,head:{...pull.head,ref:"renamed"}};
  if(env.TEST_CASE==="pr-id-after-policy"&&policyChecked)value={...pull,id:101};
  if(((env.TEST_CASE==="generic-aba"||env.TEST_CASE==="policy-aba")&&(count===2||count===3))||((env.TEST_CASE==="generic-final-aba"||env.TEST_CASE==="policy-final-aba")&&count===3))value={...pull,base:{...pull.base,ref:"release",sha:"c".repeat(40)}};

  if(env.TEST_CASE==="retarget-after-policy"&&policyChecked)appendFileSync(dir+"/calls",JSON.stringify(["observed-base",value.base.ref])+"\\n");

 }else if(path?.includes("/check-runs?check_name=code-review")){value={check_runs:[]}}
 else if(path==="check-runs"&&args.includes("--input")){writeFileSync(dir+"/autofix-check",await Bun.stdin.text());value={id:160056680149}}
 else if(args[1]==="graphql"){
  const oid=(env.TEST_CASE==="tip-after-policy"&&policyChecked?"e":"d").repeat(40);
  const initial=args.includes("initial=true");
  if(args.some((arg)=>arg.includes("pullRequest(number:"))){
   if(env.GH_TOKEN==="read-only-test"||!args.includes("number=3184")||!args.includes("name=platform")||!args.includes("owner=promplate")||!args.some((arg)=>arg.includes("defaultBranchRef")))process.exit(90);
  }
  if(args.includes("initial=false")){
   if(env.TEST_CASE==="final-identity-unavailable")process.exit(1);
   const repo={id:repository.id,full_name:repository.full_name};
   const pullRequest={fullDatabaseId:String(pull.id),number:pull.number,state:"OPEN",isDraft:false,headRefOid:h,headRefName:pull.head.ref,headRepository:repo,baseRefOid:base,baseRefName:pull.base.ref,baseRepository:repo};
   if(env.TEST_CASE==="final-identity-changed")pullRequest.fullDatabaseId="101";
   if(env.TEST_CASE==="final-retarget")pullRequest.baseRefName="release";
   if(env.TEST_CASE==="final-draft")pullRequest.isDraft=true;
   if(env.TEST_CASE==="final-missing")delete pullRequest.headRepository;
   const target={__typename:"Commit",oid:attempted&&env.TEST_CASE==="retry-tip"?"e".repeat(40):oid};
   const data={repository:{databaseId:repository.id,nameWithOwner:repository.full_name,defaultBranchRef:{prefix:"refs/heads/",name:"main",target},pullRequest}};
   console.log(JSON.stringify({data,errors:env.TEST_CASE==="final-partial"?[{}]:undefined}));process.exit(0)
  }
  if(!args.includes("path="+env.MERGE_GATE_FILE)){console.log(oid);process.exit(0)}
  let text;
  if(["policy-aba","policy-final-aba","policy-env-normal"].includes(env.TEST_CASE))text='for x in initial final; do actual=$(gh api repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER | jq -c "[.id,.number,.state,.draft,.head.sha,.head.ref,.head.repo.id,.head.repo.full_name,.base.sha,.base.ref,.base.repo.id,.base.repo.full_name]") || exit 1; if [ -n "$MERGE_GATE_EXPECTED_PR" ] && [ "$actual" != "$MERGE_GATE_EXPECTED_PR" ]; then exit 1; fi; done';
  else if(env.TEST_CASE==="policy-env-off")text='test -z "$MERGE_GATE_EXPECTED_PR"';
  else if(env.TEST_CASE?.endsWith("-after-policy"))text='test "$(gh api repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER --jq .base.ref)" = main || exit 1; : > "$RUNNER_TEMP/policy-checked"';
  else text="exit 0";
  const blob=createHash("sha1").update("blob "+Buffer.byteLength(text)+"\\0"+text).digest("hex");
  const file={path:env.MERGE_GATE_FILE,mode:0o100755,oid:blob,object:{text,isTruncated:false}};
  if(initial){
   if(["initial-retry","initial-exhausted"].includes(env.TEST_CASE))process.exit(1);
   const author=env.TEST_CASE==="hosted-own"?{__typename:"Bot",login:"muspi-merol-review"}:env.TEST_CASE==="hosted-missing"?null:{__typename:"User",login:"author"};
   const pullRequest={fullDatabaseId:String(pull.id),number:pull.number,state:env.TEST_CASE==="closed"?"CLOSED":"OPEN",isDraft:false,author,
    headRefOid:env.TEST_CASE==="moved"?"e".repeat(40):h,headRefName:pull.head.ref,headRepository:repository,baseRefOid:base,baseRefName:pull.base.ref,baseRepository:repository};
   if(env.TEST_CASE==="bad-blob")file.oid="e".repeat(40);
   if(env.TEST_CASE==="truncated")file.object.isTruncated=true;
   if(env.TEST_CASE==="symlink")file.mode=0o120000;
   if(env.TEST_CASE==="wrong-file")file.path="other.sh";
   const target={__typename:"Commit",oid,file},data={repository:{databaseId:repository.id,nameWithOwner:repository.full_name,defaultBranchRef:{prefix:"refs/heads/",target},pullRequest}};
   if(!["initial-partial","initial-failed"].includes(env.TEST_CASE))writeFileSync(dir+"/read-pr","1");
   console.log(JSON.stringify({data,errors:env.TEST_CASE==="initial-partial"?[{}]:undefined}));process.exit(env.TEST_CASE==="initial-failed"?1:0);
  }
  value={data:{repository:{defaultBranchRef:{target:{oid,file}}}}};
 }
 else{
  if(env.GH_TOKEN!=="read-only-test")process.exit(90);
  if(path==="check-runs/160056680148")value=review;
  else if(path?.startsWith("commits/"+h+"/check-suites?")||path?.startsWith("commits/"+h+"/check-runs?")){
   const autofix=env.TEST_CASE?.startsWith("autofix");
   const exactReview=autofix?{...JSON.parse(readFileSync(dir+"/autofix-check","utf8")),id:160056680149,app:review.app,check_suite:review.check_suite}:review;
   const checks=autofix?[exactReview,ci]:[exactReview,ownJob,sibling,ci];
   if(path.includes("/check-runs?")){
    if(env.TEST_CASE==="review-page-two"){
      if(!args.includes("--paginate"))process.exit(1);
      console.log(JSON.stringify({total_count:checks.length,check_runs:checks.slice(1)}));
      value={total_count:checks.length,check_runs:[exactReview]};
    }else{
      if(env.TEST_CASE==="wrong-review-app")exactReview.app={...review.app,slug:"unrelated"};
      if(env.TEST_CASE==="wrong-review-attempt")exactReview.details_url=own+"?pr=3184&attempt=2";
      value={total_count:checks.length,check_runs:checks};
    }
   }
   else{
    const suites=[
      {id:review.check_suite.id,head_sha:h,app:review.app,latest_check_runs_count:1,status:"completed",conclusion:"success"},
      {id:ci.check_suite.id,head_sha:h,app:ci.app,latest_check_runs_count:1,status:env.TEST_CASE==="suite-rerequest"?"queued":ci.status,conclusion:env.TEST_CASE==="suite-rerequest"?null:ci.conclusion},
      {id:139928218327,head_sha:h,app:{id:8329,slug:"vercel"},latest_check_runs_count:0,status:"queued",conclusion:null}
    ];
    if(!autofix)suites.push({id:ownJob.check_suite.id,head_sha:h,app:ownJob.app,latest_check_runs_count:2,status:"in_progress",conclusion:null});
    value={total_count:suites.length,check_suites:suites};
   }
  }
  else if(path==="actions/runs/51773582102")value={id:51773582102,run_attempt:1,check_suite_id:ownJob.check_suite.id,head_sha:h,repository,head_repository:repository,status:"in_progress",conclusion:null,event:"pull_request",path:".github/workflows/agent.yml",workflow_id:447,pull_requests:[pull]};
  else if(path==="actions/workflows/agent.yml")value={id:447,path:".github/workflows/agent.yml"};
  else if(path==="actions/runs/51773582102/jobs?filter=all&per_page=100")value={total_count:2,jobs:[ownJob,sibling].map(c=>({...c,run_id:51773582102,run_attempt:1}))};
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
 if(["retry","retry-tip","retarget-after-retry"].includes(env.TEST_CASE)&&!attempted){writeFileSync(dir+"/attempted","");console.error("Bad Gateway (HTTP 502)");process.exit(1)}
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
      BOT_LOGIN: "muspi-merol-review[bot]", REVIEW_ACTIONS_TOKEN: "read-only-test", REVIEW_FIX_MODE: "", REQUIRE_GREEN_CI: String(strict),
      MERGE_CI_REQUIRED_CHECKS: ["same-workflow", "pending"].includes(scenario) ? JSON.stringify([{ name: "agent / authorize / Check write access", app_id: 15368, workflow: ".github/workflows/agent.yml" }]) : "[]", MERGE_GATE_FILE: policy ? ".github/scripts/ui-merge-gate.sh" : "",
      TEST_HEAD: head, TEST_CASE: scenario, GH_TOKEN: "", HEAD_SHA: scenario.startsWith("autofix") ? originalHead : head,
      CODEX_HOME: dir, SUPERSEDED: "false", SUCCESSOR_UNCERTAIN: "false", MERGE_GATE_EXPECTED_PR: "caller-provided-invalid",
    };
    if (scenario.startsWith("autofix")) {
      writeFileSync(join(dir, "check-runs.jsonl"), "");
      writeFileSync(join(dir, "review.json"), JSON.stringify({ conclusion: "success", merge: { method: "squash", subject: "fix race", body: "" }, commits: [
        { sha: originalHead, conclusion: "failure" }, { sha: head, conclusion: "success" },
      ] }));
      const steps = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")).runs.steps;
      const publisher = steps.find((step) => step.name === "Publish other commit verdicts");
      const opener = steps.find((step) => step.id === "check");
      // GitHub Actions receives the exact URL as this trusted opener's step output.
      expect(opener.run).toContain('echo "details-url=$DETAILS_URL" >> "$GITHUB_OUTPUT"');
      expect(publisher.env.DETAILS_URL).toBe("${{ inputs.require-green-ci == 'true' && steps.check.outputs.details-url || env.DETAILS_URL }}");
      const details = strict && scenario !== "autofix-run-only"
        ? "https://github.com/promplate/platform/actions/runs/51773582102/job/160056555322?pr=3184&attempt=" + (scenario === "autofix-old-attempt" ? 2 : 1)
        : "";
      const published = Bun.spawnSync(["bash", join(root, "scripts/publish-commits.sh")], { env: { ...env, DETAILS_URL: details }, timeout: 15000 });
      expect(published.exitCode).toBe(0);
      const payload = JSON.parse(readFileSync(join(dir, "autofix-check"), "utf8"));
      expect(payload.head_sha).toBe(head);
      expect(payload.details_url).toBe(details || "https://github.com/promplate/platform/actions/runs/51773582102");
    }
    const result = Bun.spawnSync(["bash", join(root, "scripts/merge-review.sh"), ...(scenario.startsWith("hosted-") ? ["--skip-own-pr"] : [])], { env, timeout: 15000 });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(),
      pulls: calls.filter((args) => args[1] === "repos/promplate/platform/pulls/3184"),
      queries: calls.filter((args) => args[1] === "graphql"),
      workflows: calls.filter((args) => args[1]?.includes("/actions/workflows/")),
      merges: calls.filter((args) => args[0] === "pr" && args[1] === "merge"),
      checkReads: calls.filter((args) => args[1] === "repos/promplate/platform/check-runs/160056680148"),
      inventories: calls.filter((args) => args[1]?.includes("/check-runs?")) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("actual trusted merge command does not execute while exact #3184 check is in progress", () => {
  for (const policy of [true, false]) {
    const pending = run("pending", true, policy);
    expect(pending.code).toBe(0);
    expect(pending.merges).toHaveLength(0);
    expect(pending.inventories).toHaveLength(1);
    expect(pending.workflows).toHaveLength(0);
    expect(pending.stderr).toContain("Exact-head CI merge deferred: check");
    const green = run("green", true, policy);
    expect(green.code).toBe(0);
    expect(green.merges).toHaveLength(1);
    expect(green.merges[0]).toContain("--match-head-commit");
    // Freeze once, check before and after the gates, and keep merge-ci's own two independent reads.
    expect(green.pulls).toHaveLength(policy ? 3 : 5);
    expect(green.queries).toHaveLength(policy ? 2 : 0);
    if (policy) {
      expect(green.queries[0]).toContain("initial=true");
      expect(green.queries[0].join(" ")).toContain("file(path: $path)");
      expect(green.queries[1]).toContain("initial=false");
      expect(green.queries[1].join(" ")).toContain("pullRequest(number:");
    }
    expect(green.pulls.some((args) => args.includes("--jq"))).toBe(false);
  }
});
test("the initial identity retries transport failures and rejects closed or moved PRs before CI", () => {
  const retry = run("initial-retry");
  expect(retry.merges).toHaveLength(1);
  expect(retry.pulls).toHaveLength(5);
  const exhausted = run("initial-exhausted");
  expect(exhausted.pulls).toHaveLength(8);
  expect(exhausted.code).toBe(1);
  expect(exhausted.inventories).toHaveLength(0);
  expect(exhausted.merges).toHaveLength(0);
  for (const scenario of ["closed", "moved"]) {
    const held = run(scenario);
    expect(held.code).toBe(0);
    expect(held.pulls).toHaveLength(0);
    expect(held.inventories).toHaveLength(0);
    expect(held.merges).toHaveLength(0);
  }
});
test.each(["initial-partial", "initial-failed"])("discard the entire failed initial snapshot (%s)", scenario => {
  const result = run(scenario);
  expect(result.pulls).toHaveLength(4);
  expect(result.queries).toHaveLength(3);
  expect(result.merges).toHaveLength(1);
});
test.each(["bad-blob", "truncated", "symlink", "wrong-file"])("reject an invalid bundled policy before CI (%s)", scenario => {
  const result = run(scenario);
  expect(result.code).toBe(0);
  expect(result.queries).toHaveLength(1);
  expect(result.inventories).toHaveLength(0);
  expect(result.merges).toHaveLength(0);
});
test("every actual merge retry re-reads exact CI after backoff", () => {
  for (const policy of [true, false]) {
    const retry = run("retry", true, policy);
    expect(retry.code).toBe(0);
    expect(retry.merges).toHaveLength(1);
    expect(retry.inventories).toHaveLength(2);
    expect(retry.checkReads).toHaveLength(0);
    expect(retry.pulls.some((args) => args.includes("--jq"))).toBe(false);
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
    expect(result.pulls).toHaveLength(policy ? 2 : 1);
    expect(result.pulls.every((args) => args.includes("--jq"))).toBe(true);
  }
});

test("strict hosted merges bind the author to the initial PR read", () => {
  for (const scenario of ["hosted-own", "hosted-missing"]) {
    const held = run(scenario);
    expect(held.pulls).toHaveLength(scenario === "hosted-own" ? 0 : 1);
    expect(held.inventories).toHaveLength(0);
    expect(held.merges).toHaveLength(0);
  }
  const other = run("hosted-other");
  expect(other.pulls).toHaveLength(3);
  expect(other.merges).toHaveLength(1);
});
test("private repository PR metadata uses existing App authorization, not the inventory-only token", () => {
  const result = run("private-repo", true, true);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(1);
  expect(result.inventories).toHaveLength(1);
});
test("reuse the exact review from any inventory page and reject mismatches without a second lookup", () => {
  for (const scenario of ["review-page-two", "wrong-review-app", "wrong-review-attempt"]) {
    const result = run(scenario);
    expect(result.inventories).toHaveLength(1);
    expect(result.checkReads).toHaveLength(0);
    expect(result.merges).toHaveLength(scenario === "review-page-two" ? 1 : 0);
  }
});
test("current invocation's actual published autofixed head check is recognized, not the original check ID", () => {
  const result = run("autofix", true, true);
  expect(result.checkReads).toHaveLength(1);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(1);
});
test("run-only or historical attempt autofix checks cannot authorize merge", () => {
  for (const scenario of ["autofix-run-only", "autofix-old-attempt"]) {
    expect(run(scenario, true, true).merges).toHaveLength(0);
  }
  // Default-off consumers continue to publish intermediate checks with the old run-only URL.
  expect(run("autofix", false, true).merges).toHaveLength(1);
});
test("reusable workflow forwards the default-off CI inputs", () => {
  const action = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8"));
  const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/review.yml"), "utf8"));
  expect(action.inputs["require-green-ci"].default).toBe("false");
  expect(action.inputs["merge-ci-required-checks"].default).toBe("[]");
  const inputs = workflow.on.workflow_call.inputs;
  expect(inputs["require-green-ci"]).toMatchObject({ type: "boolean", default: false });
  expect(inputs["merge-ci-required-checks"]).toMatchObject({ type: "string", default: "[]" });
  const call = Object.values(workflow.jobs).flatMap((job) => job.steps || []).find((step) => step.with?.["merge-gate-file"]);
  expect(call.with["require-green-ci"]).toBe("${{ inputs.require-green-ci }}");
  expect(call.with["merge-ci-required-checks"]).toBe("${{ inputs.merge-ci-required-checks }}");
});

test("actual merge wrapper defers a queued rerequest with successful old check", () => {
  const result = run("suite-rerequest", true, true);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(0);
  expect(result.stderr).toContain("check suite github-actions");
});
test("actual merge wrapper accepts successful sibling when exact own job is the sole active job", () => {
  const result = run("same-workflow", true, true);
  expect(result.workflows).toHaveLength(1);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(1);
});

test("same-head retarget between trusted policy and generic inventory cannot reach merge", () => {
  for (const scenario of ["retarget-after-policy", "base-sha-after-policy", "head-ref-after-policy", "pr-id-after-policy", "tip-after-policy"]) {
    const result = run(scenario, true, true);
    expect(result.code).toBe(0);
    expect(result.merges).toHaveLength(0);
    expect(result.inventories).toHaveLength(scenario === "tip-after-policy" ? 1 : 0);
  }
  // Consumers without the opt-in still use their original repository policy.
  expect(run("retarget-after-policy", false, true).merges).toHaveLength(1);
});
test.each(["final-identity-unavailable", "final-identity-changed", "final-retarget", "final-draft", "final-missing", "final-partial"])("the final policy and PR check fails closed after green CI: %s", (scenario) => {
  const result = run(scenario, true, true);
  expect(result.code).toBe(0);
  expect(result.inventories).toHaveLength(1);
  expect(result.merges).toHaveLength(0);
});
test("same-head retarget during retry backoff cannot replace the original bridge identity", () => {
  const result = run("retarget-after-retry", true, true);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(1);
  expect(result.inventories).toHaveLength(1);
});

test("generic inventory cannot accept ABA retarget with outer identity unchanged", () => {
  const result = run("generic-aba", true, true);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(0);
  expect(result.inventories).toHaveLength(0);
  const final = run("generic-final-aba", true, true);
  expect(final.merges).toHaveLength(0);
  expect(final.inventories).toHaveLength(1);
});
test("trusted repository policy receives the same frozen identity and rejects inner ABA", () => {
  for (const scenario of ["policy-aba", "policy-final-aba"]) {
    const result = run(scenario, true, true);
    expect(result.code).toBe(0);
    expect(result.merges).toHaveLength(0);
    expect(result.inventories).toHaveLength(0);
  }
  // The trusted wrapper replaces ambient values with its actual identity;
  // callers without the opt-in receive the empty contract instead.
  expect(run("policy-env-normal", true, true).merges).toHaveLength(1);
  expect(run("policy-env-off", false, true).merges).toHaveLength(1);
});

test("a retry reads the policy tip and PR again after CI", () => {
  const retry = run("retry-tip");
  expect(retry.inventories).toHaveLength(2);
  expect(retry.queries).toHaveLength(3);
  expect(retry.merges).toHaveLength(1);
});
test("generic-only opt-in cannot retarget between a rejected merge and retry", () => {
  const result = run("retarget-after-retry", true, false);
  expect(result.code).toBe(0);
  expect(result.merges).toHaveLength(1);
  expect(result.inventories).toHaveLength(1);
  expect(run("green", true, false).merges).toHaveLength(1);
  for (const scenario of ["generic-aba", "generic-final-aba", "final-identity-unavailable"]) {
    expect(run(scenario, true, false).merges).toHaveLength(0);
  }
  expect(run("retarget-after-retry", false, false).merges).toHaveLength(2);
});
