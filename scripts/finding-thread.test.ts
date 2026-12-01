import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, ".."), dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test.each([
  ["existing", false, ["Independent defect"]],
  ["existing", true, ["Reworded defect", "Independent defect"]],
  ["unknown", false, ["Reworded defect", "Independent defect"]],
  [null, false, ["Reworded defect", "Independent defect"]],
] as const)("explicit finding reference %j (resolved=%s) only suppresses an existing open discussion", (thread, resolved, expected) => {
  const dir = mkdtempSync(join(tmpdir(),"finding-thread-")); dirs.push(dir);
  writeFileSync(join(dir,"git"), "#!/bin/sh\nprintf 'head\\n'\n");
  const oldThreads = Array.from({ length: 5 }, (_, i) => ({
    id: "old-" + i, isResolved: true, path: "a.py", line: 12,
    comments: { nodes: [{ author: { login: "writer" }, body: "Resolved finding. ".repeat(2000) }] },
  }));
  const graph = JSON.stringify({data:{repository:{pullRequest:{reviewThreads:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[...oldThreads,
    {id:"existing",isResolved:resolved,path:"old.py",line:5,comments:{nodes:[{author:{login:"another-reviewer"},body:"Original wording"}]}}
  ]}}}}});
  writeFileSync(join(dir, "threads.json"), graph);
  writeFileSync(join(dir,"gh"), [
    "#!/bin/sh",
    'case "$*" in',
    "*'/pulls/7 --jq .head.sha'*) printf 'head\\n' ;;",
    "*'/reviews?'*) printf '%s\\n' '[{\"user\":{\"login\":\"reviewer[bot]\"},\"state\":\"CHANGES_REQUESTED\",\"commit_id\":\"head\"}]' ;;",
    "*'/files?'*) printf '%s\\n' '{\"a.py\":[[10,14]]}' ;;",
    "*'api graphql'*) cat \"$RUNNER_TEMP/threads.json\" ;;",
    "*'/reviews --input'*) while [ $# -gt 1 ]; do shift; done; cp \"$1\" \"$RUNNER_TEMP/posted.json\" ;;",
    "*) exit 1 ;;",
    "esac",
  ].join("\n")+"\n");
  for (const file of ["gh","git"]) chmodSync(join(dir,file),0o755);
  writeFileSync(join(dir,"review.json"),JSON.stringify({
    conclusion:"failure",summary:"",commits:[{sha:"head",conclusion:"failure"}],
    annotations:[
      {path:"a.py",line:12,level:"failure",message:"Reworded defect",thread_id:thread},
      {path:"a.py",line:12,level:"failure",message:"Independent defect",thread_id:null},
    ],
  }));
  const result = Bun.spawnSync(["bash",join(root,"scripts/publish-pr.sh")], {env:{...process.env,PATH:dir+":"+process.env.PATH,RUNNER_TEMP:dir,CODEX_HOME:dir,GITHUB_ACTION_PATH:root,GITHUB_REPOSITORY:"owner/repo",GITHUB_SERVER_URL:"https://github.com",PR_NUMBER:"7",PR_AUTHOR:"author",HEAD_SHA:"head",BOT_LOGIN:"reviewer[bot]",REVIEW_HOSTED:"false",GITHUB_EVENT_NAME:"issue_comment"}});
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(existsSync(join(dir,"posted.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir,"posted.json"),"utf8")).comments.map((c: any) => c.body)).toEqual([...expected]);
});
