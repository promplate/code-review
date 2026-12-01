import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, ".."), dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const marker = (pr: string, head: string, deliveries: string[]) =>
  "<!-- promplate-review-publication:v1:" + Buffer.from(JSON.stringify({pr, head, deliveries})).toString("base64") + " -->";
const check = {id:9,name:"code-review",head_sha:"head",app:{slug:"reviewer"},status:"completed",conclusion:"success",external_id:"parent-key",
  output:{title:"Innocent commit",summary:"Summary",text:"Existing details",annotations_count:2}};
function fixture() {
  const dir = mkdtempSync(join(tmpdir(),"publication-state-")); dirs.push(dir);
  mkdirSync(join(dir,"sessions"));
  writeFileSync(join(dir,"gh"), [
    "#!/bin/sh",
    'case "$*" in',
    "*'commits/'*'/check-runs?'*) cat \"$RUNNER_TEMP/checks.json\" ;;",
    "*'/check-runs/9 -X PATCH'*) cat > \"$RUNNER_TEMP/patch.json\" ;;",
    "*'/check-runs/9'*) cat \"$RUNNER_TEMP/check.json\" ;;",
    "*'/collaborators/writer/permission'*) echo write ;;",
    "*) exit 1 ;;",
    "esac",
  ].join("\n")+"\n");
  chmodSync(join(dir,"gh"),0o755);
  const env = {...process.env,PATH:dir+":"+process.env.PATH,RUNNER_TEMP:dir,CODEX_HOME:dir,GITHUB_ACTION_PATH:root,GITHUB_REPOSITORY:"owner/repo",GITHUB_SERVER_URL:"https://github.com",HEAD_SHA:"head",PR_NUMBER:"7",CHECK_ID:"9",BOT_LOGIN:"reviewer[bot]",SUPERSEDED:"false",GITHUB_RUN_ID:"12",GITHUB_ENV:join(dir,"github-env"),GITHUB_EVENT_PATH:join(dir,"event.json"),GITHUB_EVENT_NAME:"issue_comment"};
  const run = (script: string, ...args: string[]) => Bun.spawnSync(["bash",join(root,"scripts",script),...args], {env});
  const put = (name: string, value: any) => writeFileSync(join(dir,name),JSON.stringify(value));
  put("check.json",check);
  return {dir,env,run,put};
}

test("publication marker is scoped to the App, PR, and exact head; commit verdict alone is not sufficient", () => {
  const f=fixture(), own={...check,output:{...check.output,text:marker("7","head",["delivery"])}};
  const others=[
    check,
    {...own,app:{slug:"other"}},
    {...own,head_sha:"old"},
    {...own,status:"in_progress"},
    {...own,conclusion:"neutral"},
    {...own,output:{...check.output,text:marker("8","head",["wrong-pr"])}},
    {...own,output:{...check.output,text:"<!-- promplate-review-publication:v1:invalid -->"}},
  ];
  f.put("checks.json",{check_runs:others});
  let result=f.run("publication-state.sh","read");
  expect(result.exitCode,result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString()).published).toBe(false);
  f.put("checks.json",{check_runs:[own,...others]});
  result=f.run("publication-state.sh","read");
  expect(JSON.parse(result.stdout.toString())).toEqual({pr:"7",head:"head",published:true,deliveries:["delivery"]});
});

test("successful checkpoint preserves check metadata and replaces old local checkpoint files", () => {
  const f=fixture();
  writeFileSync(join(f.dir,"published-head"),"head\n");
  writeFileSync(join(f.dir,"injected-deliveries.log"),"first\nsecond\nfirst\n");
  f.put("sessions/.github-deliveries.json",["old"]);
  writeFileSync(join(f.dir,"sessions/.github-published-head"),"head\n");
  const result=f.run("checkpoint-review.sh");
  expect(result.exitCode,result.stderr.toString()).toBe(0);
  const patch=JSON.parse(readFileSync(join(f.dir,"patch.json"),"utf8"));
  expect(Object.keys(patch)).toEqual(["output"]);
  expect(Object.keys(patch.output).sort()).toEqual(["summary","text","title"]);
  expect(patch.output.title).toBe(check.output.title);
  expect(patch.output.summary).toBe(check.output.summary);
  expect(patch.output.text.startsWith("Existing details\n")).toBe(true);
  expect(existsSync(join(f.dir,"sessions/.github-deliveries.json"))).toBe(false);
  expect(existsSync(join(f.dir,"sessions/.github-published-head"))).toBe(false);
  f.put("checks.json",{check_runs:[{...check,output:patch.output}]});
  expect(JSON.parse(f.run("publication-state.sh","read").stdout.toString()).deliveries).toEqual(["second","first"]);
});

test("a failed remote checkpoint retains the legacy files and never patches another app's check", () => {
  const f=fixture();
  f.put("check.json",{...check,app:{slug:"other"}});
  writeFileSync(join(f.dir,"published-head"),"head\n");
  writeFileSync(join(f.dir,"injected-deliveries.log"),"delivery\n");
  expect(f.run("checkpoint-review.sh").exitCode).toBe(0);
  expect(existsSync(join(f.dir,"patch.json"))).toBe(false);
  expect(readFileSync(join(f.dir,"sessions/.github-published-head"),"utf8")).toBe("head\n");
  expect(JSON.parse(readFileSync(join(f.dir,"sessions/.github-deliveries.json"),"utf8"))).toEqual(["delivery"]);
});

test.each([
  ["issue_comment", "created", true, true],
  ["issue_comment", "created", false, false],
  ["pull_request_target", "synchronize", false, true],
] as const)("remote publication gates %s %s without a session snapshot", (event, action, consumed, skip) => {
  const f=fixture();
  f.put("event.json",{action,sender:{login:"writer"},comment:{id:1},issue:{number:7,pull_request:{}},pull_request:{number:7,head:{sha:"head"}}});
  // The issue-comment identity includes the current head when the event carries one.
  const delivery=new Bun.CryptoHasher("sha256").update("issue_comment:created:1:head:").digest("hex").slice(0,40);
  f.put("checks.json",{check_runs:[{...check,output:{...check.output,text:marker("7","head",consumed?[delivery]:[])}}]});
  const steps=Bun.YAML.parse(readFileSync(join(root,"action.yml"),"utf8")).runs.steps;
  const script=steps.find((entry:any)=>entry.name==="Skip activity another review already handled").run.replaceAll("${{ github.repository }}","owner/repo");
  const result=Bun.spawnSync(["bash","-eo","pipefail","-c",script],{env:{...f.env,GITHUB_EVENT_NAME:event}});
  expect(result.exitCode,result.stderr.toString()).toBe(0);
  expect(readFileSync(f.env.GITHUB_ENV,"utf8").includes("SKIP=true")).toBe(skip);
});
