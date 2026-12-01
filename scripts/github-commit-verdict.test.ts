import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test.each([false, true])("commit verdicts ignore legacy check IDs; remote verdict exists=%s", existing => {
  const dir = mkdtempSync(join(tmpdir(), "commit-verdict-")); dirs.push(dir);
  writeFileSync(join(dir, "check-runs.jsonl"), '{"sha":"child","id":"stale"}\n');
  writeFileSync(join(dir, "review.json"), JSON.stringify({ commits: [{sha:"head",conclusion:"success"},{sha:"child",conclusion:"failure"}] }));
  const page = JSON.stringify({check_runs: [
    {id:1,status:"completed",conclusion:"success",app:{slug:"other"}},
    {id:2,status:"completed",conclusion:"neutral",app:{slug:"reviewer"}},
    ...(existing ? [{id:3,status:"completed",conclusion:"success",app:{slug:"reviewer"}}] : [])
  ]});
  writeFileSync(join(dir,"gh"), "#!/bin/sh\ncase \"$*\" in\n  *'commits/child/check-runs?'*) printf '%s\\n' '" + page + "' ;;\n  *'/check-runs --input -'*) cat > \"$RUNNER_TEMP/posted.json\" ;;\n  *) exit 1 ;;\nesac\n");
  chmodSync(join(dir,"gh"),0o755);
  const result = Bun.spawnSync(["bash",join(root,"scripts/publish-commits.sh")], {env:{...process.env,PATH:dir+":"+process.env.PATH,RUNNER_TEMP:dir,CODEX_HOME:dir,GITHUB_ACTION_PATH:root,GITHUB_REPOSITORY:"owner/repo",HEAD_SHA:"head",BOT_LOGIN:"reviewer[bot]",SUPERSEDED:"false",GITHUB_SERVER_URL:"https://github.com",GITHUB_RUN_ID:"12"}});
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(dir,"posted.json"))).toBe(!existing);
  if (!existing) expect(JSON.parse(readFileSync(join(dir,"posted.json"),"utf8")).conclusion).toBe("failure");
});
