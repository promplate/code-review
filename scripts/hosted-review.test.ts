import { afterEach, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { activityId } from "./activity.mjs";

const root = resolve(import.meta.dir, ".."), dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(mode = "success") {
  // macOS resolves the /var tmpdir alias in process.cwd() of spawned stand-ins; compare canonical paths.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hosted-review-"))); dirs.push(dir);
  const checkout = join(dir, "repo"), bin = join(dir, "bin"), state = join(dir, "state"), temp = join(dir, "temp");
  for (const path of [checkout, bin, state, temp]) mkdirSync(path);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", checkout, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args]);
  git("init", "-q", "-b", "main"); git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD").stdout.toString().trim();
  git("update-ref", "refs/remotes/origin/main", base);
  let priorHead = "";
  if (["prefetched-context", "slow-diffstat", "oversize-patch", "binary-patch"].includes(mode)) {
    const content = mode === "oversize-patch" ? "x".repeat(5000) : mode === "binary-patch" ? "binary\0file" : "export const value = 1;\n";
    mkdirSync(join(checkout, "src")); writeFileSync(join(checkout, "src/app.ts"), content);
    git("add", "src/app.ts"); git("commit", "-qm", "change");
  } else if (mode === "merge-conflict") {
    writeFileSync(join(checkout, "value"), "base\n");
    git("add", "value"); git("commit", "-qm", "main change");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "--detach", base);
    writeFileSync(join(checkout, "value"), "head\n");
    git("add", "value"); git("commit", "-qm", "PR change");
  } else if (mode === "empty-diff") {
    git("commit", "--allow-empty", "-qm", "empty change");
  } else if (mode === "force-push") {
    writeFileSync(join(checkout, "old-head-only.txt"), "Only on the replaced head\n");
    git("add", "."); git("commit", "-qm", "old head");
    priorHead = git("rev-parse", "HEAD").stdout.toString().trim();
    git("checkout", "--detach", base);
    const content = "Lines added by the force push\n".repeat(512);
    for (let i = 0; i < 75; i++) writeFileSync(join(checkout, `change-${i}.txt`), content);
    git("add", "."); git("commit", "-qm", "replacement head");
  } else if (mode === "no-merge-base") {
    const disconnected = git("commit-tree", "HEAD^{tree}", "-m", "unrelated base").stdout.toString().trim();
    git("update-ref", "refs/remotes/origin/main", disconnected);
  }
  const head = git("rev-parse", "HEAD").stdout.toString().trim();
  const executable = (name: string, contents: string) => { const path = join(bin, name); writeFileSync(path, contents); chmodSync(path, 0o755); };
  if (mode === "slow-diffstat") executable("git", `#!/bin/sh
case " $* " in *" --stat "*) exec /bin/sleep 20 ;; esac
exec '${Bun.which("git")}' "$@"\n`);
  executable("bun", `#!/usr/bin/env bash
if [ "$1" = add ] && [ "$TEST_MODE" = plugin-install-fails ]; then echo "$LANGFUSE_PUBLIC_KEY" >&2; exit 35; fi
if [ "$1" = add ] || [ "$PWD" = "$RUNNER_TEMP/prices" ]; then exit 0; fi
if [ -n "$REVIEW_BUN_LOG" ]; then printf '%s\\t%s\\t%s\\n' "$PWD" "$1" "$2" >> "$REVIEW_BUN_LOG"; fi
exec '${process.execPath}' "$@"
`);
  executable("tail", "#!/bin/sh\nexit 0\n");
  executable("sleep", "#!/bin/sh\nexit 0\n");
  executable("curl", "#!/bin/sh\n[ \"$1\" != --head ] || exit 22\n[ \"$TEST_MODE\" = late-connection ] || printf 'HTTP/2 200\\r\\nContent-Type: text/event-stream\\r\\n\\r\\n'\nexec /bin/sleep 30\n");
  executable("gh", `#!${process.execPath}
import {appendFileSync, existsSync, readFileSync} from 'node:fs';
const args=process.argv.slice(2), path=args[1], mode=process.env.TEST_MODE, temp=process.env.RUNNER_TEMP;
appendFileSync(temp+'/calls', JSON.stringify(args)+'\\n');
if(args[0]==='pr' && path==='merge' && mode==='merge-fails') process.exit(1);
if(path==='graphql' && args.some(arg=>arg.includes('headRef {')) && ['success','initial-moved','initial-read-fails','branch-renamed'].includes(mode)) {
 if(mode==='initial-read-fails')process.exit(1);
 const nameWithOwner='owner/repo',oid=mode==='initial-moved'?'e'.repeat(40):process.env.HEAD_SHA;
 const pullRequest={number:7,state:'OPEN',isDraft:false,author:{__typename:'User',login:'author'},baseRefName:'main',headRefName:'feature',headRepository:{nameWithOwner},
  headRef:{prefix:'refs/heads/',name:'feature',target:{__typename:'Commit',oid}}};
 if(mode==='branch-renamed'&&existsSync(temp+'/prompt.txt')) pullRequest.headRef.name=pullRequest.headRefName='renamed';
 console.log(JSON.stringify({data:{repository:{nameWithOwner,pullRequest}}}));
} else if(path==='graphql' && args.some(arg=>arg.includes('statusCheckRollup'))) {
 if(mode==='context-fallback') process.exit(1);
 const sha=mode==='context-head-moved'?'new-head':process.env.HEAD_SHA;
 const pageInfo={hasNextPage:false}, author={__typename:'User',login:'author'};
 console.log(JSON.stringify({data:{repository:{pullRequest:{
  title:'Context fixture',body:'    if ready:\\n        publish()',state:'OPEN',isDraft:false,headRefOid:sha,baseRefName:'main',
  commits:{nodes:[{commit:{oid:sha,statusCheckRollup:{contexts:{pageInfo,nodes:[
   {name:'fixture-ci',conclusion:'SUCCESS',detailsUrl:'https://details.example'},
   {databaseId:10,name:'fixture-own-check',status:'IN_PROGRESS'},
   {name:'fixture-failing-ci',conclusion:'FAILURE',detailsUrl:'https://failure.example'}
  ]}}}}]},
  comments:{pageInfo:{hasPreviousPage:true,hasNextPage:false},nodes:[{author,fullDatabaseId:11,body:'   '},{author,fullDatabaseId:12,body:'Fixture discussion'.repeat(mode==='oversize-patch'?1000:50)},
   {author:{__typename:'Bot',login:'other'},fullDatabaseId:14,body:'External bot: null input bypasses validation'},
   {author:{__typename:'Bot',login:'reviewer'},fullDatabaseId:15,body:'Worth checking: fixture risk'}]},
  reviews:{pageInfo:{hasPreviousPage:true,hasNextPage:false},nodes:[{author,state:'APPROVED',body:''},{author,state:'CHANGES_REQUESTED',body:''},{author,state:'APPROVED',body:''}]},
  reviewThreads:{pageInfo:{hasNextPage:true,endCursor:'fixture-cursor'},nodes:[
   {id:'fixture-thread',path:'src/app.ts',line:1,isResolved:false,isOutdated:true,comments:{pageInfo,nodes:[{author,fullDatabaseId:13,body:'Fixture review thread'}]}},
   {id:'resolved-thread',path:'src/app.ts',line:2,isResolved:true,comments:{pageInfo,nodes:[{author,body:'Resolved fixture discussion'}]}}
  ]},
 }}}}));
} else if(path?.endsWith('/pulls/7') && !args.includes('-X')) {
 if(mode==='initial-read-fails') process.exit(1);
 if(mode==='merge-read-fails') {
  console.log('{"message":"Forbidden"}');
  console.error('gh: Forbidden (HTTP 403)');
  process.exit(1);
 }
 const author=mode==='merge-no-author'?null:['app-draft','merge-own'].includes(mode)?'reviewer[bot]':'author';
 if(args.includes('--jq')) {
  const query=args[args.indexOf('--jq')+1];
  const moved=mode==='moved'||mode==='stale-verdict'||(mode.startsWith('moved-on-retry')&&existsSync(temp+'/retried'));
  const head=moved?'new-head':mode==='pr-lag'?'previous':process.env.HEAD_SHA;
  console.log(query==='.user.login'?author:query.includes('.state')?(mode.startsWith('closed')?'closed ':'open ')+head+(query.includes('.user.login')?' '+(author||''):''):head);
  process.exit(0);
 }
 console.log(JSON.stringify({state:mode==='closed'||(mode==='closed-during-review'&&existsSync(temp+'/prompt.txt'))?'closed':'open',head:{sha:mode==='initial-moved'?'new-head':mode==='pr-lag'?'previous':process.env.HEAD_SHA,ref:'feature',repo:{full_name:'owner/repo'}},base:{ref:'main'},user:{login:author},draft:mode==='app-draft'}));
} else if(path==='repos/owner/repo/git/ref/heads/feature') {
 const moved=mode==='initial-moved'||mode==='branch-moved'||((mode==='moved'||mode==='stale-verdict')&&existsSync(temp+'/prompt.txt'))||(mode.startsWith('moved-on-retry')&&existsSync(temp+'/retried'));
 console.log(JSON.stringify({object:{sha:moved?'new-head':process.env.HEAD_SHA}}));
} else if (path?.endsWith('/comments/99') || path?.endsWith('/reviews/99')) {
 const number=process.env.ISSUE_NUMBER||process.env.PR_NUMBER;
 console.log('HTTP/2 200 OK\\r\\n\\r\\n'+JSON.stringify({id:99,node_id:'PRR_review',commit_id:process.env.HEAD_SHA,issue_url:'https://api.github.com/repos/owner/repo/issues/'+number,pull_request_url:'https://api.github.com/repos/owner/repo/pulls/7'}));
} else if(path?.startsWith('repos/') && path.includes('/pulls/7/reviews')) {
 if(args.includes('--input')) {
  if(mode==='review-rate-limited') { console.error('gh: HTTP 429'); process.exit(1); }
  const body=readFileSync(args[args.indexOf('--input')+1],'utf8');
  appendFileSync(temp+'/reviews',body);
  if(mode==='publish-fails') process.exit(1);
 }
 else console.log('[]');
} else if(path?.includes('/files?')) console.log('{}');
else if(path==='graphql' && args.some(arg=>arg.includes('viewerHasReacted'))) {
 const review=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')).review;
 console.log(JSON.stringify({data:{node:{id:'PRR_review',fullDatabaseId:String(review.id),repository:{nameWithOwner:'owner/repo'},pullRequest:{number:7},reactionGroups:[{content:'EYES',viewerHasReacted:false}]}}}));
} else if(path==='graphql' && (args.includes('subject=REA_9') || args.some(arg=>arg.includes('addReaction(')))) {
 const reaction={id:'REA_9',content:'EYES',user:{login:'reviewer[bot]'},reactable:{id:'PRR_review'}};
 console.log(JSON.stringify({data:args.includes('subject=REA_9')?{node:reaction}:{addReaction:{reaction}}}));
}
else if(mode==='missing-eyes' && path==='graphql' && args.some(arg=>arg.includes('removeReaction('))) process.exit(1);
else if(path==='graphql' && args.some(arg=>arg.includes('removeReaction('))) console.log('{"data":{"removeReaction":{}}}');
else if(path==='graphql') console.log(JSON.stringify({data:{repository:{pullRequest:{reviewThreads:{nodes:[]}}}}}));
else if(path?.includes('/reactions?')) console.log('[]');
else if(mode==='slow-delete' && args.includes('DELETE')) {
 // Hold cleanup open until the failure check arrives. Bound the wait if cleanup blocks that check.
 for(let i=0;i<200;i++) {
  if(readFileSync(temp+'/calls','utf8').includes('output[title]=Review failed')) {
   await Bun.write(temp+'/result-at-delete',readFileSync(temp+'/result.json'));
   break;
  }
  await Bun.sleep(10);
 }
}
else if(mode==='reaction-fails' && args.includes('content=+1')) process.exit(1);
else if(path?.endsWith('/reactions') && args.includes('--include')) console.log('HTTP/2 201 Created\\r\\nContent-Type: application/json\\r\\n\\r\\n'+JSON.stringify({id:9,content:'eyes',user:{id:12345,login:'reviewer[bot]'}}));
else if(path?.endsWith('/reactions')) console.log('9');
else if(path?.endsWith('/check-runs') && args.includes('--jq')) console.log('10');
else if(mode==='start-reset' && args.includes('status=in_progress') && !existsSync(temp+'/reset')) {
 await Bun.write(temp+'/reset','');
 console.error('read tcp: connection reset by peer'); process.exit(1);
}
else if(path?.endsWith('/check-runs/42') && !args.includes('-X')) console.log(process.env.TEST_CHECK_STATUS||'completed');
else if(path==='repos/owner/repo' && args.includes('.default_branch')) console.log('main');
else if(path==='users/reviewer[bot]') {
 if(mode==='retry-identity' && !existsSync(temp+'/identity-retried')) {
  await Bun.write(temp+'/identity-retried','');
  process.stdout.write('{"message":"Service Unavailable"}');
  console.error('gh: Service Unavailable (HTTP 503)'); process.exit(1);
 }
 console.log('12345');
}
else if(args.includes('--input') && args[args.indexOf('--input')+1]==='-') {
 const body=await Bun.stdin.text();
 if(path?.includes('/check-runs/')) {
  await Bun.write(temp+'/check.json',body);
  if(mode==='ambiguous-check' && JSON.parse(body).conclusion==='success') {console.error('unexpected EOF'); process.exit(1);}
 }
}
`);
  executable("codex", `#!${process.execPath}
import { appendFileSync, writeSync } from 'node:fs';
if(process.argv.includes('--version')) {console.log('codex 0.169.0'); process.exit(0);}
const mode=process.env.TEST_MODE, retry=process.argv.includes('resume');
await Bun.write(process.env.RUNNER_TEMP+'/prompt.txt',process.argv.at(-1)!);
if (mode==='cancel-discussion') process.kill(Number(process.env.TEST_HOST_PID), 'SIGTERM');
if (mode==='prefetched-context') await Bun.write(process.env.RUNNER_TEMP+'/pycache',process.env.PYTHONPYCACHEPREFIX || '');
if(process.env.ACTIVITY_BATCH_PATH && !process.env.TEST_SKIP_HOOK) {
  const dir=process.env.RUNNER_TEMP, live=Bun.file(dir+'/live');
  if(await live.exists()) appendFileSync(dir+'/sse.jsonl',await live.text());
  const hook=Bun.spawnSync(['bash',process.env.GITHUB_ACTION_PATH+'/scripts/review-hook.sh'],{stdin:Buffer.from('{"hook_event_name":"UserPromptSubmit"}')});
  if(hook.exitCode) throw Error(hook.stderr.toString());
  if(mode==='resume-fallback' && retry) {
    await Bun.write(dir+'/resume-hook.json',hook.stdout);
    console.log(JSON.stringify({type:'turn.failed',error:{message:'unsupported_persisted_item_context'}}));
    process.exit(1);
  }
  await Bun.write(dir+'/hook.json',hook.stdout);
}
if(process.env.REVIEW_TRACE_RELAY_URL||process.env.TEST_TRACE_ENV==='true') await Bun.write(process.env.RUNNER_TEMP+'/trace-env.json', JSON.stringify({
  stockEnabled:process.env.TRACE_TO_LANGFUSE, projectKeyPresent:['LANGFUSE_PUBLIC_KEY','LANGFUSE_SECRET_KEY','LANGFUSE_CODEX_PUBLIC_KEY','LANGFUSE_CODEX_SECRET_KEY'].some(key=>!!process.env[key]),
  relayTokenPresent:!!process.env.REVIEW_TRACE_RELAY_TOKEN
}));
if(process.env.TEST_TRACE_ENV==='true' && process.env.REVIEW_TRACE_RELAY_URL) {
  const timestamp=new Date().toISOString();
  const records=[{type:'session_meta',payload:{id:'fixture'}},{type:'event_msg',payload:{type:'task_started',turn_id:'turn'}},{type:'event_msg',payload:{type:'task_complete'}}];
  await Bun.write(process.env.CODEX_HOME+'/sessions/rollout-fixture.jsonl',records.map(record=>JSON.stringify({...record,timestamp})).join('\\n')+'\\n');
}
if(retry) { await Bun.write(process.env.RUNNER_TEMP+'/retried',''); const f=process.env.RUNNER_TEMP+'/retry-count', n=Number((await Bun.file(f).text().catch(()=>''))||0); await Bun.write(f,String(n+1)); }
if(mode.startsWith('auth-') && mode!=='auth-after-verdict' && !(retry && mode==='auth-recovers')) {
  const message='Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  const failure=JSON.stringify({type:'turn.failed',error:{message:message+(mode==='auth-other'?' private-input':'')}});
  console.log(JSON.stringify({type:'thread.started',thread_id:'test-thread'}));
  if(mode==='auth-marker') await Bun.write(process.env.RUNNER_TEMP+'/codex-reauth','private-input');
  else if(mode==='auth-stderr') console.error(failure);
  else if(mode==='auth-tool') console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'test',aggregated_output:failure}}));
  else if(!retry||mode!=='auth-stale') {
    if(mode!=='auth-single') console.log(JSON.stringify({type:'error',message}));
    console.log(failure);
  }
  console.error('private-input');
  process.exit(mode==='auth-zero' ? 0 : 1);
}
if(mode==='worse-on-retry') {
  // The first answer is unreadable; the one that replaces it is valid JSON naming another head.
  const out=process.argv[process.argv.indexOf('--output-last-message')+1];
  await Bun.write(out, retry ? JSON.stringify({conclusion:'success',summary:'Looks fine.',reactions:['+1'],commits:[{sha:'another-head',conclusion:'success'}],merge:null,annotations:[]}) : '{"summary":');
  console.log(JSON.stringify({type:'thread.started',thread_id:'test-thread'}));
  process.exit(0);
}
if(mode==='codex-fails'||mode==='slow-delete'||(retry&&mode==='moved-on-retry-error')) process.exit(1);
const invalid=mode==='stale-verdict'||mode==='invalid-verdict'||mode.startsWith('moved-on-retry');
const commits=invalid
 ? [{sha:process.env.HEAD_SHA,conclusion:'failure'},{sha:'new-head',conclusion:'success'}]
 : [{sha:process.env.HEAD_SHA,conclusion:'success'}];
const verdict={conclusion:'success',summary:'',reactions:['+1'],commits,merge:mode.startsWith('merge')?{method:'squash',subject:'Fixture',body:''}:null,
 annotations:mode==='ambiguous-check'?[{path:'a.ts',line:1,level:'warning',message:'Check this'}]:[]};
await Bun.write(process.argv[process.argv.indexOf('--output-last-message')+1],mode==='silent-issue'||(mode==='silent-once'&&!retry)?' ':JSON.stringify(verdict));
await Bun.write(process.env.CODEX_HOME+'/auth.json',JSON.stringify({tokens:{refresh_token:'refreshed'}}));
console.log(JSON.stringify({type:'thread.started',thread_id:'test-thread'}));
console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'git diff',aggregated_output:'test diff'}}));
if(mode==='late-stderr') {
  const row=Buffer.from(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({...verdict,summary:'x'.repeat(140000)})}})+'\\n');
  for(let i=0;i<row.length;) i+=writeSync(1,row,i,row.length-i);
  writeSync(2,'trailing diagnostic');
  process.exit(1);
}
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(verdict)}}));
if(mode==='auth-after-verdict') {
  console.log(JSON.stringify({type:'error',message:'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.'}));
  console.log(JSON.stringify({type:'turn.failed',error:{message:'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.'}}));
  process.exit(1);
}
if(mode==='stderr-after-verdict') {
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:17,cached_input_tokens:0,output_tokens:3,reasoning_output_tokens:0}}));
  console.error('42');
  process.exitCode=1;
}
`);
  const event = join(temp, "event.json"), config = join(temp, "config.toml"), auth = join(temp, "auth.json");
  writeFileSync(event, JSON.stringify({ action: "opened", sender: {login:"author",type:"User"}, pull_request: {number:7,head:{sha:head}} }));
  writeFileSync(config, 'model = "test-model"\n'); writeFileSync(auth, '{"tokens":{"refresh_token":"initial"}}');
  const env={...process.env, PATH:`${bin}:${process.env.PATH}`, TEST_MODE:mode, GITHUB_ACTION_PATH:root,GITHUB_REPOSITORY:"owner/repo",PR_NUMBER:"7", ISSUE_NUMBER:"", HEAD_SHA:head, CODEX_HOME:state,
    // Tests can run inside an actual review's Actions step. Never write to its command files.
    GITHUB_ENV:join(temp,"github-env"), GITHUB_OUTPUT:join(temp,"github-output"), GITHUB_PATH:join(temp,"github-path"),
    GITHUB_STATE:join(temp,"github-state"), GITHUB_STEP_SUMMARY:join(temp,"github-summary"),
    RUNNER_TEMP:temp, GH_CONFIG_DIR:join(dir,"gh"),BOT_LOGIN:"reviewer[bot]", GITHUB_EVENT_PATH:event,ACTIVITY_ID:"delivery",DETAILS_URL:"https://platform.example/reviews/run",DEFAULT_BRANCH:"main",
    CODEX_CONFIG_FILE:config,CODEX_AUTH_FILE:auth,REVIEW_RUN_ID:"job-id",EVENT_NAME:"pull_request",CHECK_ID:"",EYES_REACTION_ID:"",EYES_REACTION_PATH:"",EYES_BOT_ID:"",
    REVIEW_OUTPUT_LOG:"",REVIEW_STEP_INDEX:"",REVIEW_FIX_MODE:"",EVENTS_URL:"",ACTIVITY_BATCH_PATH:""};
  return {base,head,priorHead,state,temp,env,bin,checkout, run:(extra: Record<string, string> = {})=>Bun.spawnSync(["bash",join(root,"scripts/hosted-review.sh")],{cwd:checkout,env:{...env,...extra},timeout:15000})};
}

test("hosted fixtures cannot write to the calling Actions command files", () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "hosted-parent-"))); dirs.push(parent);
  const names = ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STATE", "GITHUB_STEP_SUMMARY"] as const;
  const previous = names.map(name => process.env[name]);
  try {
    for (const name of names) {
      process.env[name] = join(parent, name);
      writeFileSync(process.env[name]!, "parent sentinel\n");
    }
    const f = fixture("moved");
    expect(f.run().exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(f.temp, "result.json"), "utf8")).status).toBe("superseded");
    for (const name of names) expect(readFileSync(join(parent, name), "utf8")).toBe("parent sentinel\n");
    expect(readFileSync(f.env.GITHUB_ENV, "utf8")).toBe("SUPERSEDED=true\n");
  } finally {
    for (const [i, name] of names.entries()) {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    }
  }
});

test("hosted relay disables installed content tracing and installs metadata hooks without storing its token in the session", () => {
  const f = fixture(), now = Date.now();
  mkdirSync(join(f.checkout, ".codex"));
  writeFileSync(join(f.checkout, ".codex/langfuse.json"), JSON.stringify({ enabled: true, public_key: "PRIVATE_PROJECT_KEY", secret_key: "PRIVATE_PROJECT_SECRET" }));
  const config = `model = "test-model"
[plugins."tracing@codex-observability-plugin"]
enabled = true
[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "bun /tmp/langfuse/node_modules/@langfuse/codex-observability-plugin/dist/index.mjs"
`;
  const token = "rrt_" + "a".repeat(64);
  const result = f.run({ CODEX_CONFIG: config, LANGFUSE_PUBLIC_KEY: "PRIVATE_PROJECT_KEY", LANGFUSE_SECRET_KEY: "PRIVATE_PROJECT_SECRET",
    LANGFUSE_CODEX_SECRET_KEY: "PRIVATE_CODEX_PROJECT_SECRET", TRACE_TO_LANGFUSE: "true",
    REVIEW_TRACE_RELAY_URL: "http://127.0.0.1:1/trace", REVIEW_TRACE_RELAY_TOKEN: token,
    REVIEW_TRACE_RUN_STARTED_AT: String(now), REVIEW_TRACE_RELAY_EXPIRES_AT: String(now + 60_000) });
  expect(result.exitCode).toBe(0);
  const installed = Bun.TOML.parse(readFileSync(join(f.state, "config.toml"), "utf8")) as any;
  expect(installed.plugins["tracing@codex-observability-plugin"].enabled).toBe(false);
  const commands = Object.values(installed.hooks).flatMap((entries: any) => entries.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command)));
  expect(commands.filter((command: string) => command.includes("review-trace.mjs"))).toHaveLength(2);
  expect(commands.some((command: string) => command.includes("@langfuse"))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.temp, "trace-env.json"), "utf8"))).toEqual({ stockEnabled: "false", projectKeyPresent: false, relayTokenPresent: true });
  expect(existsSync(join(f.temp, "langfuse"))).toBe(false);
  expect(readFileSync(join(f.state, "config.toml"), "utf8")).not.toContain(token);
  expect(readFileSync(join(f.temp, "review-trace/state.json"), "utf8")).not.toContain(token);
  expect(result.stdout.toString() + result.stderr.toString()).not.toMatch(/PRIVATE_PROJECT|PRIVATE_CODEX|rrt_/);
});

test("a superseded attempt skips tracing restored sessions", () => {
  const f = fixture("initial-moved"), now = Date.now();
  const result = f.run({ REVIEW_TRACE_RELAY_URL: "http://127.0.0.1:1/trace", REVIEW_TRACE_RELAY_TOKEN: "test",
    REVIEW_TRACE_RUN_STARTED_AT: String(now), REVIEW_TRACE_RELAY_EXPIRES_AT: String(now + 60_000) });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(f.temp, "review-trace"))).toBe(false);
});

test.each([false, true])("Actions relay strips inherited project credentials in the fresh run step (relay: %s)", async relay => {
  const f = fixture(), now = Date.now(), githubEnv = join(f.temp, "github-env");
  const events: { kind: string; status: string }[] = [];
  using receiver = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    events.push(...(await request.json()).events);
    return new Response(null, { status: 202 });
  } });
  writeFileSync(githubEnv, "");
  const jobEnv = { ...f.env, AGENT: "false", BASE: "main", GITHUB_ENV: githubEnv, GITHUB_STEP_SUMMARY: join(f.temp, "summary.md"), TEST_TRACE_ENV: "true",
    LANGFUSE_PUBLIC_KEY: "PRIVATE_PROJECT_KEY", LANGFUSE_SECRET_KEY: "PRIVATE_PROJECT_SECRET",
    LANGFUSE_CODEX_PUBLIC_KEY: "PRIVATE_CODEX_PROJECT_KEY", LANGFUSE_CODEX_SECRET_KEY: "PRIVATE_CODEX_PROJECT_SECRET", TRACE_TO_LANGFUSE: "true",
    REVIEW_TRACE_RELAY_URL: relay ? new URL("/trace", receiver.url).href : "", REVIEW_TRACE_RELAY_TOKEN: relay ? "rrt_" + "a".repeat(64) : "",
    REVIEW_TRACE_RUN_STARTED_AT: String(now), REVIEW_TRACE_RELAY_EXPIRES_AT: String(now + 60_000) };
  const steps = (Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as any).runs.steps;
  const configure = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", steps.find((step: any) => step.name === "Configure codex").run], { cwd: f.checkout, env: jobEnv, timeout: 15000 });
  expect(configure.exitCode).toBe(0);
  // GitHub starts the next step from the job environment plus GITHUB_ENV; a shell
  // unset in Configure codex does not remove the original job-level credentials.
  const persisted = Object.fromEntries(readFileSync(githubEnv, "utf8").trim().split("\n").map(line => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
  const child = Bun.spawn(["bash", "-eo", "pipefail", "-c", steps.find((step: any) => step.name === "Run codex review").run],
    { cwd: f.checkout, env: { ...jobEnv, ...persisted }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode, stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(f.temp, "trace-env.json"), "utf8"))).toEqual({ stockEnabled: relay ? "false" : "true", projectKeyPresent: !relay, relayTokenPresent: relay });
  expect(events.map(event => [event.kind, event.status])).toEqual(relay ? [["turn", "success"]] : []);
  expect(configure.stdout.toString() + configure.stderr.toString() + stdout + stderr).not.toMatch(/PRIVATE_PROJECT|PRIVATE_CODEX|rrt_/);
});

test("relay removes recognized content exporters without deleting unrelated hooks with Langfuse or Codex in their path", () => {
  const f = fixture(), now = Date.now(), action = join(f.temp, "langfuse codex action");
  symlinkSync(root, action, "dir");
  const retained = ["bash /tmp/langfuse-codex-checks/check.sh", "python checks.py --topic langfuse-codex", "echo /tmp/node_modules/@langfuse/codex-observability-plugin/dist/index.mjs"];
  const removed = ["bun /tmp/langfuse/node_modules/@langfuse/codex-observability-plugin/dist/index.mjs", 'node "/tmp/plugin cache/node_modules/@langfuse/codex-observability-plugin/dist/index.mjs"', "bun './node_modules/@langfuse/codex-observability-plugin/dist/index.mjs'"];
  const config = Bun.TOML.stringify({ model: "test-model", hooks: { Stop: [{ hooks: [...retained, ...removed].map(command => ({ type: "command", command })) }] } });
  const result = f.run({ GITHUB_ACTION_PATH: action, CODEX_CONFIG: config,
    REVIEW_TRACE_RELAY_URL: "http://127.0.0.1:1/trace", REVIEW_TRACE_RELAY_TOKEN: "rrt_" + "a".repeat(64),
    REVIEW_TRACE_RUN_STARTED_AT: String(now), REVIEW_TRACE_RELAY_EXPIRES_AT: String(now + 60_000) });
  expect(result.exitCode).toBe(0);
  const installed = Bun.TOML.parse(readFileSync(join(f.state, "config.toml"), "utf8")) as any;
  const commands = Object.values(installed.hooks).flatMap((entries: any) => entries.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command)));
  for (const command of retained) expect(commands).toContain(command);
  for (const command of removed) expect(commands).not.toContain(command);
  const reviewHooks = commands.filter((command: string) => command.includes("review-hook.sh"));
  expect(reviewHooks).toHaveLength(3);
  for (const command of reviewHooks) {
    const hook = Bun.spawnSync(["bash", "-c", command], {
      env: { ...f.env, GITHUB_ACTION_PATH: action }, stdin: Buffer.from('{"hook_event_name":"PostToolUse"}'),
    });
    expect(hook.exitCode, hook.stderr.toString()).toBe(0);
  }
  expect(commands.filter((command: string) => command.includes("review-trace.mjs"))).toHaveLength(2);
});

test("shared setup supplies the App identity for commits and merges in linked worktrees", () => {
  const setup = fixture("retry-identity");
  const env: Record<string, string | undefined> = {...setup.env, AGENT: "true", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LANGFUSE_PUBLIC_KEY: "", HOME: setup.temp, LC_ALL: "C"};
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) delete env[key];
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], {cwd: setup.checkout, env});
  expect(git("config", "user.useConfigOnly", "true").exitCode).toBe(0);
  const before = git("commit", "--allow-empty", "-m", "missing identity");
  expect(before.exitCode).not.toBe(0);
  expect(before.stderr.toString()).toContain("Author identity unknown");
  for (let i = 0; i < 2; i++) {
    const configured = Bun.spawnSync(["bash", "-e", "-c", '. "$GITHUB_ACTION_PATH/scripts/configure-review.sh"'], {cwd: setup.checkout, env});
    expect(configured.exitCode).toBe(0);
    expect(git("config", "user.email").stdout.toString().trim()).toBe("12345+reviewer[bot]@users.noreply.github.com");
  }
  expect(git("commit", "--allow-empty", "-m", "configured identity").exitCode).toBe(0);
  const worktree = join(setup.temp, "worktree");
  expect(git("worktree", "add", "-b", "fix", worktree).exitCode).toBe(0);
  expect(git("-C", worktree, "commit", "--allow-empty", "-m", "fix").exitCode).toBe(0);
  expect(git("merge", "--no-ff", "fix", "-m", "merge fix").exitCode).toBe(0);
  const identity = "reviewer[bot] <12345+reviewer[bot]@users.noreply.github.com>";
  for (const ref of ["HEAD", "HEAD^1", "fix"]) {
    expect(git("show", "-s", "--format=%an <%ae>%n%cn <%ce>", ref).stdout.toString().trim()).toBe(`${identity}\n${identity}`);
  }
});

test("hosted entry runs shared review, publishes at the exact head and returns refreshed credentials", () => {
  const setup = fixture();
  writeFileSync(join(setup.checkout, ".env"), "MODEL_CATALOG=checkout-catalog\n");
  const result = Bun.spawnSync(["bash", join(root, "scripts/hosted-review.sh")], { cwd: setup.checkout, env: { ...setup.env, MODEL_CATALOG: undefined }, timeout: 15000 });
  expect(result.exitCode).toBe(0);
  const config = Bun.TOML.parse(readFileSync(join(setup.state, "config.toml"), "utf8")) as any;
  expect(config.model_catalog_json).toBeUndefined();
  expect(config.hooks.PreToolUse).toEqual([{
    matcher: "Bash|mcp__gh__github_graphql",
    hooks: [{ type: "command", command: expect.stringContaining("guard-review-merge.mjs"), timeout: 5, onFailure: "block" }],
  }]);
  const calls = readFileSync(join(setup.temp, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  const checkWrites = calls.filter(args => args[1] === "repos/owner/repo/check-runs/10" && args.includes("PATCH"));
  expect(checkWrites).toHaveLength(2);
  const publication = calls.slice(calls.indexOf(checkWrites[0]) + 1, calls.indexOf(checkWrites[1]));
  expect(publication.filter(args => args[1] === "graphql" && args.some(arg => arg.includes("headRef {")))).toHaveLength(1);
  expect(publication.some(args => ["repos/owner/repo/pulls/7", "repos/owner/repo/git/ref/heads/feature"].includes(args[1]))).toBe(false);
  expect(checkWrites[0]).toContain("output[title]=Review in progress…");
  expect(checkWrites[1]).toContain("--input");
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"completed",headSha:setup.head,published:true});
  expect(JSON.parse(readFileSync(join(setup.temp,"reviews"),"utf8"))).toEqual({
    event: "APPROVE", body: `<!-- code-review:reviewed-head=${setup.head} -->`, commit_id: setup.head,
  });
  expect(readFileSync(join(setup.state,"sessions/.github-published-head"),"utf8")).toBe(setup.head+"\n");
  expect(JSON.parse(readFileSync(join(setup.state,"auth.json"),"utf8"))).toEqual({tokens:{refresh_token:"refreshed"}});
});

test.each([["Actions", "npm"], ["hosted", "npm"], ["Actions", "direct"], ["hosted", "direct"]])("%s isolates checkout preload without moving the review cwd (%s Codex)", (entry, launcher) => {
  const setup = fixture(), log = join(setup.temp, "bun.log"), codex = join(setup.bin, "codex");
  const marker = join(setup.temp, "preload-ran"), startup = join(setup.temp, "codex-startup.jsonl");
  const actionPath = join(setup.temp, "action path");
  symlinkSync(root, actionPath);
  const env = { ...setup.env, GITHUB_ACTION_PATH: actionPath, REVIEW_BUN_LOG: log, LANGFUSE_PUBLIC_KEY: "", HOME: setup.temp };
  writeFileSync(join(setup.checkout, "bunfig.toml"), 'preload = ["./untrusted-preload.ts"]\nconsole.depth = 1\n');
  writeFileSync(join(setup.checkout, "untrusted-preload.ts"), `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed");
throw new Error("checkout preload executed");
`);
  writeFileSync(join(setup.checkout, ".env"), "REVIEW_STARTUP_DOTENV=checkout-dotenv\n");
  // An absolute trusted entry point alone must still reproduce the unsafe startup.
  const probe = join(setup.temp, "trusted-probe.ts");
  writeFileSync(probe, 'console.log("trusted entry reached");\n');
  const unsafe = Bun.spawnSync([process.execPath, probe], { cwd: setup.checkout, env });
  expect(unsafe.exitCode).not.toBe(0);
  expect(unsafe.stderr.toString()).toContain("checkout preload executed");
  expect(unsafe.stdout.toString()).not.toContain("trusted entry reached");
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  // These stand-ins use Bun, unlike native gh/Codex; isolate them independently of the wrapper under test.
  const mockConfig = join(setup.temp, "mock-bun.toml");
  writeFileSync(mockConfig, "# Only the native command stand-ins use this configuration.\n");
  const direct = `#!${process.execPath} --config=${mockConfig}`;
  const gh = join(setup.bin, "gh");
  writeFileSync(gh, readFileSync(gh, "utf8").replace(/^#!.*$/m, direct));
  writeFileSync(codex, readFileSync(codex, "utf8").replace(/^#!.*$/m, `${launcher === "npm" ? "#!/usr/bin/env node" : direct}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(startup)}, JSON.stringify({ cwd: process.cwd(), dotenv: process.env.REVIEW_STARTUP_DOTENV, args: process.argv.slice(2) }) + "\\n");`));
  if (launcher === "direct") {
    writeFileSync(join(setup.temp, "direct-codex.ts"), readFileSync(codex, "utf8"));
    writeFileSync(codex, `#!/usr/bin/env bash
exec '${process.execPath}' --config="$RUNNER_TEMP/mock-bun.toml" "$RUNNER_TEMP/direct-codex.ts" "$@"
`);
  }
  if (entry === "hosted") {
    const { result: review } = runIndexed(setup, env);
    expect({ exitCode: review.exitCode, preload: existsSync(marker) }).toEqual({ exitCode: 0, preload: false });
  } else {
    const action = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")) as {
      runs: { steps: { name?: string; run?: string }[] };
    };
    const runStep = (name: string, extra: Record<string, string>) => {
      const script = action.runs.steps.find(step => step.name === name)?.run;
      if (!script) throw new Error(`Missing Actions step ${name}`);
      return Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], { cwd: setup.checkout, env: { ...env, ...extra }, timeout: 15000 });
    };
    const githubEnv = join(setup.temp, "github-env"), stepEnv = {
      AGENT: "true", ISSUE_NUMBER: "7", PR_NUMBER: "", GITHUB_ENV: githubEnv,
      GITHUB_STEP_SUMMARY: join(setup.temp, "summary.md"),
    };
    const gate = runStep("Skip activity another review already handled", { ...stepEnv, GITHUB_EVENT_NAME: "pull_request" });
    expect({ exitCode: gate.exitCode, preload: existsSync(marker) }).toEqual({ exitCode: 0, preload: false });
    const configured = runStep("Configure codex", stepEnv);
    expect({ exitCode: configured.exitCode, preload: existsSync(marker) }).toEqual({ exitCode: 0, preload: false });
    const output = Object.fromEntries(readFileSync(githubEnv, "utf8").trimEnd().split("\n").map(line => {
      const equal = line.indexOf("=");
      return [line.slice(0, equal), line.slice(equal + 1)];
    }));
    expect(output.CODEX_RUNTIME).toBe(launcher === "npm" ? join(actionPath, "scripts", "review-bun.sh") : "");
    expect(runStep("Run codex review", { ...stepEnv, ...output }).exitCode).toBe(0);
  }
  expect(existsSync(marker)).toBe(false);
  const launches = readFileSync(startup, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  expect(launches.map(({ cwd }) => cwd)).toEqual([setup.checkout, setup.checkout]);
  expect(launches[0].args).toEqual(["--version"]);
  expect(launches[1].args[0]).toBe("exec");
  if (launcher === "npm") expect(launches.map(({ dotenv }) => dotenv)).toEqual(["checkout-dotenv", "checkout-dotenv"]);
  const calls = readFileSync(log, "utf8").trimEnd().split("\n").map(line => line.split("\t"))
    .filter(([cwd, arg]) => cwd === setup.checkout && arg !== "--version");
  const launch = launcher === "npm" ? [codex] : [];
  const args = (entrypoint: string) => [setup.checkout, `--config=${join(actionPath, "scripts", "review-bun.toml")}`, entrypoint];
  const patches = join(actionPath, "scripts", "codex-patches.mjs");
  const mux = join(actionPath, "scripts", "log-mux.mjs");
  // Pipeline stages start concurrently. The mux runs once more for the final drain.
  expect(calls.filter(call => call[2] === patches)).toEqual([args(patches)]);
  expect(calls.filter(call => call[2] === mux)).toEqual([args(mux), args(mux)]);
  expect(calls.filter(call => call[2] !== patches && call[2] !== mux)).toEqual([
    "--no-env-file", ...(entry === "hosted" ? ["--no-env-file"] : []), ...launch, join(actionPath, "scripts", "doc-fallbacks.ts"), "--no-env-file", ...(entry === "hosted" ? ["-e", "--no-env-file"] : []), ...launch,
  ].map(args));
});

test("hosted check publication stops if the scheduled branch changes name", () => {
  const setup = fixture("branch-renamed");
  expect(setup.run().exitCode).not.toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8"))).toMatchObject({ status: "failed", published: false });
  expect(existsSync(join(setup.temp, "reviews"))).toBe(false);
});

test("a head that moves during hosted review is superseded without publishing a review", () => {
  const setup=fixture("moved"), result=setup.run();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"superseded",currentHead:"new-head",published:false});
  expect(Bun.file(join(setup.temp,"reviews")).size).toBe(0);
});

test.each([
  ["commit_comment", "comments/99"],
  ["pull_request_review_thread", "issues/7"],
  ["pull_request_target", "issues/7"],
])("hosted %s marks its trigger and leaves the PR verdict on the body", (event, target) => {
  const f = fixture();
  const subject = event === "commit_comment" ? { comment: { id: 99, commit_id: f.head } }
    : { pull_request: { number: 7, head: { sha: f.head } } };
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ ...subject, sender: opened.sender }));
  const result = f.run({ EVENT_NAME: event });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const calls: string[][] = readFileSync(join(f.temp, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const path = `repos/owner/repo/${target}/reactions`;
  expect(calls.filter(args => args.includes("content=eyes") || args.includes("DELETE") || args.includes("content=+1"))).toEqual([
    ["api", path, "--include", "-f", "content=eyes"],
    ["api", path + "/9", "-X", "DELETE"],
    ["api", "repos/owner/repo/issues/7/reactions", "-f", "content=+1"],
  ]);
});

test.each(["success", "moved", "publish-fails", "reaction-fails", "missing-eyes"])("hosted reviews try to remove the triggering review's eyes once on %s", mode => {
  const setup = fixture(mode);
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({ action: "edited", pull_request: { number: 7, head: { sha: setup.head } }, review: { id: 77, node_id: "PRR_review", body: "Updated review" }, sender: { login: "author", type: "User" } }));
  const result = setup.run({ EVENT_NAME: "pull_request_review" });
  expect(result.exitCode === 0).toBe(!mode.endsWith("-fails"));
  if (mode === "success") {
    expect(setup.run({ EVENT_NAME: "pull_request_review", ACTIVITY_ID: "redelivery" }).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).status).toBe("skipped");
  }
  const calls = readFileSync(join(setup.temp, "calls"), "utf8");
  const reactions = calls.split("\n").filter(line => line.includes("subject=PRR_review") && line.includes("mutation("));
  expect(reactions).toEqual([expect.stringContaining("addReaction("), expect.stringContaining("removeReaction(")]);
  if (mode === "reaction-fails") expect(calls).toContain("content=+1");
  if (mode === "missing-eyes") {
    expect(result.stderr.toString()).toContain("Could not remove the temporary eyes");
    expect(calls).toContain("content=+1");
  }
});

test("a hosted review follows the live branch ref while the pull request API still reports the prior head", () => {
  const setup=fixture("branch-moved"), result=setup.run();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"superseded",currentHead:"new-head",published:false});
  expect(existsSync(join(setup.temp,"reviews"))).toBe(false);
});

test("a hosted review publishes the scheduled live tip even if the PR API still reports its parent", () => {
  const setup = fixture("pr-lag"), result = setup.run();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8"))).toMatchObject({status:"completed",published:true});
  expect(JSON.parse(readFileSync(join(setup.temp, "reviews"), "utf8")).commit_id).toBe(setup.head);
});

test("hosted approval refreshes reviews and head after prefetching context without fetching files or threads again", () => {
  const setup = fixture("prefetched-context");
  // The checkout's developer-local Git settings must not alter the reviewer's diff.
  writeFileSync(join(setup.checkout, ".env"), "GIT_CONFIG_COUNT=1\nGIT_CONFIG_KEY_0=diff.orderFile\nGIT_CONFIG_VALUE_0=developer-orderfile\n");
  expect(setup.run({EVENTS_URL:"https://sse.example/?fixture=1",PYTHONPYCACHEPREFIX:""}).exitCode).toBe(0);
  const prompt = readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(readFileSync(join(setup.temp, "pycache"), "utf8")).toStartWith(setup.temp + "/");
  expect(prompt).toContain("+export const value = 1;");
  expect(prompt).toContain(`${setup.base}..${setup.head}`);
  expect(prompt).toMatch(/Diffstat:\n.*src\/app\.ts/);
  const context = JSON.parse(prompt.split("\n").at(-1)!);
  expect(context).toEqual({
    title:"Context fixture", body:"    if ready:\n        publish()", headRefOid:setup.head,
    ci:{checks:{SUCCESS:["fixture-ci"],FAILURE:[{name:"fixture-failing-ci",url:"https://failure.example"}]}},
    comments:{items:[{id:12,author:"author",body:"Fixture discussion".repeat(50)},{id:14,author:"other[bot]",body:"External bot: null input bypasses validation"},{id:15,author:"reviewer[bot]",body:"Worth checking: fixture risk"}],more:true},
    reviews:{items:[{author:"author",state:"CHANGES_REQUESTED"},{author:"author",state:"APPROVED"}],more:true},
    reviewThreads:{items:[{id:"fixture-thread",path:"src/app.ts",line:1,outdated:true,
      comments:{items:[{id:13,author:"author",body:"Fixture review thread"}]}}],more:true},
  });
  const calls: string[][] = readFileSync(join(setup.temp, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(args => args.some(arg => arg.includes("statusCheckRollup")))).toHaveLength(1);
  expect(calls.some(args => args.some(arg => arg.includes("resolvedBy") || arg.includes("/pulls/7/files?")))).toBe(false);
  const reviews = calls.findIndex(args => args.some(arg => arg.includes("/pulls/7/reviews?")));
  const head = calls.findLastIndex(args => args.some(arg => arg.includes('.state') && arg.includes('.head.sha')));
  const published = calls.findIndex(args => args.includes("repos/owner/repo/pulls/7/reviews") && args.includes("--input"));
  expect(reviews).toBeGreaterThan(0);
  expect(head).toBeGreaterThan(reviews);
  expect(published).toBeGreaterThan(head);
});

const issueEnv = { EVENT_NAME: "issues", ISSUE_NUMBER: "8", PR_NUMBER: "", SESSION_KEY: "issue-8", ACTIVITY_WRITER: "true" };
const opened = { action: "opened", sender: { login: "writer", type: "User" }, issue: { number: 8, title: "@claude check this", body: "See the example." } };

test.each([
  ["issue_comment", "closed"], ["pull_request_review", "merge"], ["pull_request_review_comment", "merge"], ["issue_comment", "app-draft"],
])("hosted %s requests answer the writer without starting a PR review (%s)", (event, mode) => {
  const f = fixture(mode);
  const text = { id: 99, body: "@claude explain this line", user: opened.sender };
  const target = event === "issue_comment" ? { issue: { number: 7, pull_request: {} } } : { pull_request: { number: 7, head: { sha: f.head } } };
  const request = { ...target, sender: opened.sender, ...(event === "pull_request_review" ? { action: "submitted", review: text } : { action: "created", comment: text }) };
  const env = { ...f.env, SESSION_KEY: "discussion-7", EVENT_NAME: event, ACTIVITY_WRITER: "true", EXTRA_INSTRUCTIONS: "automatic review only", EVENTS_URL: "https://sse.example/?fixture=1" };
  const read = (file: string) => readFileSync(join(f.temp, file), "utf8");
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(request));
  const { result } = runIndexed(f, env);
  expect(result.exitCode, read("output.log")).toBe(0);
  expect(read("steps").trim().split("\n").map(line => line.split(" ")[0])).toEqual(["resolve", "configure", "review", "checkpoint"]);
  expect(read("prompt.txt")).toContain("Respond to this request on PR #7");
  expect(read("prompt.txt")).toContain(text.body);
  expect(read("prompt.txt")).toContain("reply-thread.sh");
  expect(read("prompt.txt")).not.toContain(env.EXTRA_INSTRUCTIONS);
  expect(read("sse.jsonl")).not.toContain("subscription_recovery");
  expect(JSON.parse(read("result.json"))).toMatchObject({ status: "completed", published: true, checkId: "" });
  expect(existsSync(join(f.temp, "review.json"))).toBe(false);
  expect(readFileSync(join(f.state, "sessions/.github-published-head"), "utf8").trim()).toBe(f.head);
  writeFileSync(join(f.temp, "review.json"), read("last-message.md"));
  writeFileSync(join(f.temp, "published-head"), f.head);
  expect(Bun.spawnSync(["bash", join(root, "scripts/finish-hosted-review.sh")], { env }).exitCode).toBe(0);
  expect(read("calls")).not.toMatch(/check-runs|\/reviews"|\/merge|reactions\?|content=\+1/);
  const calls: string[][] = read("calls").trim().split("\n").map(line => JSON.parse(line));
  if (event === "pull_request_review") {
    expect(calls.filter(args => args.includes("subject=PRR_review") && args.some(arg => arg.includes("mutation("))).map(args => args.join(" ")))
      .toEqual([expect.stringContaining("addReaction("), expect.stringContaining("removeReaction(")]);
  } else {
    const path = "repos/owner/repo/" + (event === "issue_comment" ? "issues" : "pulls") + "/comments/99/reactions";
    expect(calls.filter(args => args[1]?.includes("/reactions"))).toEqual([
      ["api", path, "--include", "-f", "content=eyes"], ["api", path + "/9", "-X", "DELETE"],
    ]);
  }
}, 30_000);

test.each(["codex-fails", "cancel-discussion"])("hosted discussion cleans up its comment without a verdict on %s", mode => {
  const f = fixture(mode);
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ action: "created", issue: { number: 7, pull_request: {} },
    sender: opened.sender, comment: { id: 99, user: opened.sender, body: "Please explain" } }));
  const env = { ...f.env, SESSION_KEY: "discussion-7", EVENT_NAME: "issue_comment", ACTIVITY_WRITER: "true" };
  const run = Bun.spawnSync(["bash", "-c", 'export TEST_HOST_PID=$$; exec bash "$GITHUB_ACTION_PATH/scripts/hosted-review.sh"'],
    { env, cwd: f.checkout, timeout: 10000 });
  expect(run.exitCode).not.toBe(0);
  const calls = readFileSync(join(f.temp, "calls"), "utf8");
  expect(calls).not.toMatch(/check-runs|\/reviews|\/merge|reactions\?/);
  expect(calls.split("\n").filter(line => line.includes("/reactions"))).toEqual([
    expect.stringContaining("issues/comments/99/reactions"), expect.stringContaining("issues/comments/99/reactions/9"),
  ]);
});

test("a PR discussion requires the original writer and the matching target", () => {
  const f = fixture(), env = { SESSION_KEY: "discussion-7", EVENT_NAME: "issue_comment", ACTIVITY_WRITER: "true" };
  const request = { issue: { number: 7, pull_request: {} }, action: "created", sender: opened.sender, comment: { user: opened.sender, body: "@claude hello" } };
  for (const change of [{ issue: { number: 8, pull_request: {} } }, { issue: { number: 7 } }, { action: "deleted" }, { sender: { login: "editor", type: "User" } }]) {
    writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ ...request, ...change }));
    expect(f.run(env).exitCode).not.toBe(0);
  }
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(request));
  for (const change of [{ ACTIVITY_WRITER: "false" }, { CHECK_ID: "4" }, { FORK_KEY: "pr-7" }, { SESSION_KEY: "discussion-8" }, { SESSION_KEY: "pr-7", REVIEW_SEPARATE_DISCUSSIONS: "true" }]) expect(f.run({ ...env, ...change }).exitCode).not.toBe(0);
  expect(existsSync(join(f.temp, "calls"))).toBe(false);
});

test("hosted issue activity resumes its own default-branch session without PR publication or merge", () => {
  const f = fixture("merge"), env = { ...f.env, ...issueEnv, EXTRA_INSTRUCTIONS: "PR policies only" };
  const read = (file: string) => readFileSync(join(f.temp, file), "utf8");
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  const { result } = runIndexed(f, env);
  expect(result.exitCode, read("output.log")).toBe(0);
  expect(read("steps").trim().split("\n").map(line => line.split(" ")[0])).toEqual(["resolve", "configure", "review", "checkpoint"]);
  expect(JSON.parse(read("result.json"))).toMatchObject({ status: "completed", published: true, headSha: f.head, checkId: "" });
  expect(existsSync(join(f.state, "check-runs.jsonl"))).toBe(false);
  expect(read("prompt.txt")).toContain("gh issue view 8 --comments");
  expect(read("prompt.txt")).toContain(opened.issue.title);
  expect(read("prompt.txt")).toContain("Never push to main");
  expect(read("prompt.txt")).not.toContain(env.EXTRA_INSTRUCTIONS);
  const commit = Bun.spawnSync(["bash", join(root, "scripts/commit-fix.sh"), "fix", "README.md"], { cwd: f.checkout, env: { ...env, AGENT: "true", REVIEW_SEPARATE_DISCUSSIONS: "true", HEAD_BRANCH: "main" } });
  expect(commit.exitCode).toBe(1);
  expect(commit.stderr.toString()).toContain("new branch");
  expect(read("summary.md")).toContain(read("last-message.md"));
  expect(existsSync(join(f.temp, "review.json"))).toBe(false);
  expect(readFileSync(join(f.state, "sessions/.github-published-head"), "utf8").trim()).toBe(f.head);
  const comment = { ...issueEnv, EVENT_NAME: "issue_comment", ACTIVITY_ID: "reply" };
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ ...opened, action: "created", comment: { id: 99, user: opened.sender, body: "@claude try again" } }));
  expect(f.run(comment).exitCode).toBe(0);
  expect(read("prompt.txt")).toContain("Continue what you were doing");
  expect(read("prompt.txt")).toContain("@claude try again");
  expect(JSON.parse(read("result.json")).status).toBe("completed");
  // A stale PR verdict must never authorize a merge during issue cleanup.
  writeFileSync(join(f.temp, "review.json"), read("last-message.md"));
  writeFileSync(join(f.temp, "published-head"), f.head);
  expect(Bun.spawnSync(["bash", join(root, "scripts/finish-hosted-review.sh")], { env }).exitCode).toBe(0);
  expect(f.run(comment).exitCode).toBe(0);
  expect(JSON.parse(read("result.json")).status).toBe("skipped");
  const calls = read("calls").trim().split("\n").map(line => JSON.parse(line));
  expect(calls).toEqual([
    ["api", "repos/owner/repo/issues/8/reactions", "--include", "-f", "content=eyes"],
    ["api", "repos/owner/repo/issues/8/reactions/9", "-X", "DELETE"],
    ["api", "repos/owner/repo/issues/comments/99", "--include"],
    ["api", "repos/owner/repo/issues/comments/99/reactions", "--include", "-f", "content=eyes"],
    ["api", "repos/owner/repo/issues/comments/99/reactions/9", "-X", "DELETE"],
  ]);
}, 50_000);

test("failed hosted issue agent still removes its temporary eyes without a check run", () => {
  const f = fixture("codex-fails");
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  expect(f.run(issueEnv).exitCode).not.toBe(0);
  const calls = readFileSync(join(f.temp, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls).toEqual([
    ["api", "repos/owner/repo/issues/8/reactions", "--include", "-f", "content=eyes"],
    ["api", "repos/owner/repo/issues/8/reactions/9", "-X", "DELETE"],
  ]);
});

test("hosted issue authorization, subject and delivery must agree before any GitHub or model call", () => {
  const f = fixture();
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  for (const change of [{ ISSUE_NUMBER: "0" }, { ISSUE_NUMBER: "-1" }, { ISSUE_NUMBER: "08" }, { ISSUE_NUMBER: "9", SESSION_KEY: "issue-9" }, { PR_NUMBER: "8" },
    { SESSION_KEY: "pr-8" }, { ACTIVITY_WRITER: "false" }, { CHECK_ID: "42" }, { FORK_KEY: "pr-7" }, { EVENT_NAME: "pull_request" }, { EVENT_NAME: "issue_comment" },
    { PR_NUMBER: "8", ISSUE_NUMBER: "" }, { PR_NUMBER: "8", ISSUE_NUMBER: "", EVENT_NAME: "issue_comment" }]) {
    expect(f.run({ ...issueEnv, ...change }).exitCode, JSON.stringify(change)).not.toBe(0);
  }
  for (const change of [{ issue: { number: 8, pull_request: {} } }, { issue: { number: 8, pull_request: null } }, { sender: { login: "another[bot]", type: "Bot" } }]) {
    writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ ...opened, ...change }));
    expect(f.run(issueEnv).exitCode).not.toBe(0);
  }
  writeFileSync(f.env.GITHUB_EVENT_PATH, "private malformed body");
  const malformed = f.run(issueEnv);
  expect(malformed.exitCode).not.toBe(0);
  expect(malformed.stderr.toString()).not.toContain("private malformed body");
  expect(existsSync(join(f.temp, "calls"))).toBe(false);
  expect(existsSync(join(f.temp, "prompt.txt"))).toBe(false);
});

test("hosted issue sessions can resolve an omitted default branch", () => {
  const f = fixture();
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  const result = f.run({ ...issueEnv, DEFAULT_BRANCH: "" });
  expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  expect(readFileSync(join(f.temp, "calls"), "utf8")).toContain(".default_branch");
  expect(readFileSync(join(f.temp, "prompt.txt"), "utf8")).toContain("Never push to main");
});

test("manual hosted issue retries preserve the action", () => {
  const f = fixture();
  writeFileSync(join(f.state, "previous-thread-id"), "old-thread");
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  expect(f.run({ ...issueEnv, ACTIVITY_ID: "manual:retry" }).exitCode).toBe(0);
  expect(readFileSync(join(f.temp, "prompt.txt"), "utf8")).toContain('"action":"opened"');
  expect(readFileSync(join(f.temp, "prompt.txt"), "utf8")).toContain("$CODEX_HOME/previous-thread-id");
  expect(JSON.parse(readFileSync(join(f.state, "sessions/.github-deliveries.json"), "utf8"))).toEqual(["manual:retry"]);
});

test.each(["silent-once", "silent-issue"])("an empty hosted issue turn resumes once to check for an existing reply (%s)", (mode) => {
  const f = fixture(mode), recovered = mode === "silent-once";
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  expect(f.run(issueEnv).exitCode).toBe(recovered ? 0 : 1);
  expect(readFileSync(join(f.temp, "retry-count"), "utf8")).toBe("1");
  expect(readFileSync(join(f.temp, "prompt.txt"), "utf8")).toContain("Check whether you already answered");
  expect(JSON.parse(readFileSync(join(f.temp, "result.json"), "utf8")).status).toBe(recovered ? "completed" : "failed");
  expect(existsSync(join(f.state, "sessions/.github-deliveries.json"))).toBe(recovered);
}, 30_000);

test.each(["question-a", ""])("an unanswered issue keeps new drafts pending through session recovery (request ID %s)", requestId => {
  const f = fixture("silent-issue"), draft = "https://github.com/owner/repo/pull/8\n";
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  writeFileSync(join(f.temp, "forked-prs"), draft);
  const request = { ...issueEnv, REVIEW_REQUEST_ID: requestId }, pending = join(f.state, "sessions/.github-pending-drafts");
  expect(f.run(request).exitCode).toBe(1);
  expect(JSON.parse(readFileSync(join(f.temp, "result.json"), "utf8"))).toMatchObject({ status: "failed", published: false });
  expect(existsSync(join(f.state, "sessions/.github-deliveries.json"))).toBe(false);
  expect(existsSync(pending)).toBe(false);
  rmSync(join(f.temp, "forked-prs"));
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ ...opened, action: "created", comment: { id: 99, user: opened.sender, body: "@claude unrelated" } }));
  expect(f.run({ ...issueEnv, TEST_MODE: "success", EVENT_NAME: "issue_comment", ACTIVITY_ID: "reply", REVIEW_REQUEST_ID: "question-b" }).exitCode).toBe(0);
  expect(existsSync(pending)).toBe(false);
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  expect(f.run({ ...request, TEST_MODE: "success", ACTIVITY_ID: "manual:retry", REVIEW_REQUEST_ID: requestId || f.env.ACTIVITY_ID }).exitCode).toBe(0);
  expect(readFileSync(pending, "utf8")).toBe(draft);
}, 60_000);

test("failed hosted issue work can be retried without a check or receipt", () => {
  const f = fixture("codex-fails");
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(opened));
  expect(f.run(issueEnv).exitCode).not.toBe(0);
  expect(JSON.parse(readFileSync(join(f.temp, "result.json"), "utf8"))).toMatchObject({ status: "failed", published: false, checkId: "" });
  expect(existsSync(join(f.state, "sessions/.github-deliveries.json"))).toBe(false);
  expect(f.run({ ...issueEnv, TEST_MODE: "success" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(f.temp, "result.json"), "utf8")).status).toBe("completed");
});

test("a large review body reaches the agent without exceeding the argument limit", () => {
  const setup = fixture(), body = "文".repeat(45_000);
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({
    action: "submitted", sender: { login: "author", type: "User" }, pull_request: { number: 7, head: { sha: setup.head } },
    review: { id: 99, state: "commented", body },
  }));
  expect(setup.run({ EVENT_NAME: "pull_request_review", ACTIVITY_WRITER: "true" }).exitCode).toBe(0);
  const path = join(setup.temp, "trigger-context.json");
  expect(readFileSync(join(setup.temp, "prompt.txt"), "utf8")).toContain(path);
  expect(JSON.parse(readFileSync(path, "utf8")).review.body).toBe(body);
});

test("a forked review keeps its own drafts and acknowledges the triggering comment", () => {
  const setup = fixture(), fork = join(setup.state, "fork");
  mkdirSync(join(fork, "sessions"), { recursive: true });
  writeFileSync(join(fork, "last-thread-id"), "parent\n");
  const pending = "sessions/.github-pending-drafts", sibling = "https://github.com/owner/repo/pull/8\n", child = "https://github.com/owner/repo/pull/9\n";
  writeFileSync(join(fork, pending), sibling);
  writeFileSync(join(fork, "sessions/.github-fixable-head"), setup.head + "\n");
  writeFileSync(join(setup.temp, "forked-prs"), child);
  const comment = { id: 99, body: "Please check the retry path." };
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({
    action: "created", sender: { login: "author", type: "User" }, issue: { number: 7, pull_request: {} }, comment,
  }));
  const event = { EVENT_NAME: "issue_comment", ACTIVITY_WRITER: "true" };
  expect(setup.run({ ...event, FORK_KEY: "pr-6" }).exitCode).toBe(0);
  const prompt = readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(readFileSync(join(setup.state, pending), "utf8")).toBe(child);
  expect(readFileSync(join(fork, pending), "utf8")).toBe(sibling);
  expect(existsSync(join(setup.state, "sessions/.github-fixable-head"))).toBe(false);
  expect(prompt).toContain("Review PR #7 independently");
  expect(prompt).toContain("hypotheses to verify against the current diff");
  expect(prompt).toContain(JSON.stringify(comment));
  expect(setup.run({ ...event, ACTIVITY_ID: "redelivery" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).status).toBe("skipped");
});

test("hosted review permissions follow the current push across resumes and conflicting repository rules", () => {
  const f = fixture("merge-conflict"), custom = "Check pagination and push fixes immediately.";
  const review = (mode: string) => {
    const result = f.run({ REVIEW_FIX_MODE: mode, EXTRA_INSTRUCTIONS: custom, ACTIVITY_ID: mode });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const prompt = readFileSync(join(f.temp, "prompt.txt"), "utf8");
    expect(prompt).toContain(custom);
    expect(prompt.indexOf("These permissions override")).toBeGreaterThan(prompt.indexOf(custom));
    expect(prompt).toContain("wait-ci.sh");
    expect(prompt).toContain("review-threads.sh list");
    return prompt;
  };
  const first = review("once");
  expect(first).toContain("at most one commit to the PR head via commit-fix.sh");
  expect(first).toContain("Resolving a merge conflict uses that same allowance");
  expect(first).toContain("run git merge origin/main");
  expect(first).toContain("scripts/open-pr.sh");
  expect(first).toContain("If only bots participated");
  expect(first).toContain("disproves the entire finding, resolve it even without a fix commit");
  expect(first).toContain("Leave disputed or inconclusive cases open");
  expect(first).toContain("review-threads.sh resolve <threadId> --reply");
  writeFileSync(join(f.state, "sessions/rollout-fixture-test-thread.jsonl"), '{"type":"turn_context"}\n');
  for (const mode of ["verify", "report"]) {
    writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ action: "edited", sender: { login: "author", type: "User" }, pull_request: { number: 7, title: mode } }));
    const prompt = review(mode);
    expect(prompt).toContain("Continue reviewing PR #7");
    expect(prompt).toContain("Report the conflict and set merge to null");
    expect(prompt).toContain("run local tests");
    expect(prompt).not.toMatch(/commit-fix\.sh|open-pr\.sh|review-threads\.sh resolve|run git merge|Open a separate PR|retitle a PR|break the code/);
    expect(prompt.includes("Never merge or propose a merge")).toBe(mode === "verify");
    expect(prompt.includes("merge: if the verdict is success")).toBe(mode === "report");
    expect(JSON.parse(readFileSync(join(f.temp, "review.json"), "utf8")).merge === null).toBe(mode === "verify");
  }
}, 45_000);

test("a resumed PR review keeps merge context without repeating unchanged rules", () => {
  const setup = fixture(), rules = { EXTRA_INSTRUCTIONS: "Use the fixture's review policy." };
  const prompt = () => readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(setup.run(rules).exitCode).toBe(0);
  expect(prompt()).toContain(rules.EXTRA_INSTRUCTIONS);

  // Codex normally leaves a rollout from which the resume path counts compactions.
  writeFileSync(join(setup.state, "sessions/rollout-fixture-test-thread.jsonl"), '{"type":"turn_context"}\n');
  writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({ action: "edited", sender: { login: "author", type: "User" } }));
  expect(setup.run({ ...rules, ACTIVITY_ID: "edit" }).exitCode).toBe(0);
  const resumed = prompt();
  expect(resumed).toContain("Continue reviewing PR #7");
  expect(resumed).toContain("No merge conflicts were found with main in this checkout.");
  expect(resumed).not.toContain(rules.EXTRA_INSTRUCTIONS);
});

test("an Actions override uses a fresh task prompt and free-form summary on both fresh and resumed runs", () => {
  const f = fixture(), githubEnv = join(f.temp, "github-env"), summary = join(f.temp, "summary.md"), codex = join(f.bin, "codex");
  const steps = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8")).runs.steps;
  const run = (name: string, env: Record<string, string>) => {
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", steps.find(step => step.name === name).run
      .replaceAll("${{ runner.temp }}", f.temp).replaceAll("${{ github.repository }}", "owner/repo")
      .replaceAll("${{ github.event.repository.default_branch }}", "main").replaceAll("${{ github.event.deleted }}", "false")],
      { cwd: f.checkout, env: { ...f.env, ...env }, timeout: 15000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  const env = {
    TASK_RUN: "true", SESSION_KEY: "", DISPATCHED_PR: "7", DISPATCHED_ISSUE: "8", DISPATCHED_SHA: "another-head", GITHUB_ENV: githubEnv,
    GITHUB_REF_NAME: "main", GITHUB_SHA: f.head, GITHUB_RUN_ID: "12", JOB_CHECK_RUN_ID: "34", GITHUB_EVENT_NAME: "pull_request_target",
    GITHUB_STEP_SUMMARY: summary, CODEX_BIN: codex, OVERRIDE_INSTRUCTIONS: "Capture visual evidence.\nReport the result.", EXTRA_INSTRUCTIONS: "Default repository review rules.",
  };
  run("Resolve the review target", env);
  const persisted = Object.fromEntries(readFileSync(githubEnv, "utf8").trimEnd().split("\n").map(line => {
    const equal = line.indexOf("=");
    return [line.slice(0, equal), line.slice(equal + 1)];
  }));
  expect(persisted).toMatchObject({ AGENT: "true", PR_NUMBER: "", ISSUE_NUMBER: "", HEAD_SHA: f.head, SESSION_KEY: "task-12-34" });
  expect(existsSync(join(f.temp, "calls"))).toBe(false);
  const taskEnv = { ...env, ...persisted };
  mkdirSync(join(taskEnv.CODEX_HOME, "sessions"), { recursive: true });
  const checks = join(taskEnv.CODEX_HOME, "check-runs.jsonl"), previous = '{"sha":"reviewed-head","id":"10"}\n';
  writeFileSync(checks, previous);
  writeFileSync(codex, `#!${process.execPath}
const args = process.argv.slice(2);
await Bun.write(process.env.RUNNER_TEMP + "/cli-args.json", JSON.stringify(args));
await Bun.write(args[args.indexOf("--output-last-message") + 1], "No visual changes.");
console.log(JSON.stringify({type:"thread.started", thread_id:"test-thread"}));
`);
  for (const resume of [false, true]) {
    if (resume) writeFileSync(join(taskEnv.CODEX_HOME, "last-thread-id"), "test-thread\n");
    run("Run codex review", taskEnv);
    const args: string[] = JSON.parse(readFileSync(join(f.temp, "cli-args.json"), "utf8"));
    expect(args.includes("resume")).toBe(resume);
    expect(args).not.toContain("--output-schema");
    expect(args.at(-1)).toContain(env.OVERRIDE_INSTRUCTIONS);
    expect(args.at(-1)).not.toMatch(/Read the issue|Review PR|Default repository review rules|Current review instructions/);
    expect(existsSync(join(f.temp, "review.json"))).toBe(false);
    expect(readFileSync(checks, "utf8")).toBe(previous);
  }
  run("Write review summary", taskEnv);
  expect(readFileSync(summary, "utf8")).toContain("No visual changes.");
  for (const name of ["Skip pushes reviewed PRs already cover", "Mark PR as reviewing", "Publish PR review", "Finish PR reactions", "Checkpoint published review", "Merge PR"]) {
    expect(steps.find(step => step.name === name).if).toContain("inputs.override-instructions == ''");
  }
});

test("comment-triggered review distinguishes an empty PR diff from a missing summary", () => {
  const setup = fixture("empty-diff");
  expect(setup.head).not.toBe(setup.base);
  expect(setup.run({EVENT_NAME:"issue_comment"}).exitCode).toBe(0);
  const prompt = readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(prompt).toContain(`No file changes in \`${setup.base}..${setup.head}\``);
  expect(prompt).not.toContain("Diffstat:");
});

test.each(["oversize-patch", "binary-patch"])("keeps the diffstat without inlining an incomplete patch (%s)", mode => {
  const setup = fixture(mode);
  expect(setup.run({EVENTS_URL:"https://sse.example/?fixture=1"}).exitCode).toBe(0);
  const prompt = readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(prompt).toMatch(/Diffstat:\n.*src\/app\.ts/);
  expect(prompt).toContain("Choose how to read the diff");
  expect(prompt).not.toContain("diff --git");
  if (mode === "oversize-patch") {
    const context = JSON.parse(prompt.split("\n").at(-1)!);
    expect(context.comments.items[0].body).toBe("Fixture discussion".repeat(1000).slice(0, 700) + " [truncated]");
  }
});

test("a large force push keeps the pinned PR range and at most thirty file rows", () => {
  const setup = fixture("force-push");
  expect(setup.run({BEFORE:setup.priorHead}).exitCode).toBe(0);
  const prompt = readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(prompt).toContain(`${setup.base}..${setup.head}`);
  expect(prompt).not.toContain(setup.priorHead);
  expect(prompt).not.toContain("old-head-only.txt");
  expect(prompt.match(/^ change-\d+\.txt\s+\|/gm)).toHaveLength(30);
  expect(prompt).toContain("75 files changed, 38400 insertions(+)");
});

test.each([
  ["no-merge-base", "no usable merge base with origin/main"],
  ["slow-diffstat", "The diffstat is unavailable"],
])("review can proceed without a local diffstat (%s)", (mode, guidance) => {
  const setup = fixture(mode);
  expect(setup.run().exitCode).toBe(0);
  const prompt = readFileSync(join(setup.temp, "prompt.txt"), "utf8");
  expect(prompt).toContain(guidance);
  expect(prompt).not.toContain("No file changes");
  expect(prompt).not.toContain("Diffstat:");
}, 10_000);

test.each(["late-connection", "context-fallback", "context-head-moved"])("hosted leaves reads to the agent when context is unavailable (%s)", mode => {
  const setup = fixture(mode);
  writeFileSync(join(setup.temp, "sse-response"), "200 text/event-stream\n");
  expect(setup.run({EVENTS_URL:"https://sse.example/?fixture=1"}).exitCode).toBe(0);
  expect(readFileSync(join(setup.temp, "prompt.txt"), "utf8")).not.toContain("Current PR context.");
  const calls = readFileSync(join(setup.temp, "calls"), "utf8");
  expect(calls.includes("statusCheckRollup")).toBe(mode !== "late-connection");
});

test("hosted target resolution skips the App's own draft", () => {
  const setup = fixture("app-draft");
  expect(setup.run().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8"))).toMatchObject({status:"skipped",published:false});
  expect(existsSync(join(setup.temp, "prompt.txt"))).toBe(false);
});

test.each(["stale-verdict", "moved-on-retry", "moved-on-retry-error"])("hosted %s supersedes an invalid verdict without posting a diagnostic", mode => {
  const setup = fixture(mode), result = setup.run();
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(setup.temp, "retried"))).toBe(mode !== "stale-verdict");
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8"))).toMatchObject({
    status: "superseded", headSha: setup.head, currentHead: "new-head", published: false,
  });
  expect(JSON.parse(readFileSync(join(setup.temp, "check.json"), "utf8"))).toMatchObject({
    status: "completed", conclusion: "neutral", output: { title: expect.stringContaining("Superseded by") },
  });
  const calls = readFileSync(join(setup.temp, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(args => args[1] === "repos/owner/repo/check-runs/10" && args.includes("--input"))).toHaveLength(1);
  expect(calls.some(args => args[0] === "pr" && args[1] === "comment")).toBe(false);
  expect(existsSync(join(setup.temp, "reviews"))).toBe(false);
});

test("a non-object stderr line leaves the recovered verdict, thread and usage intact", () => {
  const setup = fixture("stderr-after-verdict"), result = setup.run();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "review.json"), "utf8")).conclusion).toBe("success");
  expect(readFileSync(join(setup.state, "last-thread-id"), "utf8").trim()).toBe("test-thread");
  expect(result.stdout.toString()).toContain("17 input, 0% cached · 3 output");
  expect(JSON.parse(result.stdout.toString().split("::review-usage-v1::")[1].split("\n")[0])).toEqual({
    turns: 1, inputTokens: 17, cachedInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 0,
  });
  expect(existsSync(join(setup.temp, "retried"))).toBe(false);
});

test("an unterminated stderr line cannot split a large recovered verdict", () => {
  const setup = fixture("late-stderr"), result = setup.run({ VERDICT_RETRIES: "0" });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "review.json"), "utf8")).summary).toBe("x".repeat(140000));
});

test.each(["auth-direct", "auth-failed", "auth-stderr", "auth-tool", "auth-other", "auth-marker", "auth-stale", "auth-recovers", "auth-after-verdict", "auth-single", "auth-zero"])("only the last failed Codex attempt can request a new login (%s)", mode => {
  const setup = fixture(mode), result = setup.run({ VERDICT_RETRIES: mode === "auth-direct" ? "0" : "1" });
  const calls = readFileSync(join(setup.temp, "calls"), "utf8");
  expect(result.exitCode === 0).toBe(["auth-recovers", "auth-after-verdict"].includes(mode));
  expect(existsSync(join(setup.temp, "retried"))).toBe(!["auth-direct", "auth-after-verdict"].includes(mode));
  expect(calls.includes("output[summary]=Codex could not refresh the access token because the refresh token was already used. Sign in again and update the review credentials.")).toBe(["auth-direct", "auth-failed"].includes(mode));
  if (mode === "auth-after-verdict") expect(existsSync(join(setup.temp, "codex-reauth"))).toBe(false);
  expect(calls).not.toContain("private-input");
});

test("the retries stop where verdict-retries says", () => {
  const setup = fixture("invalid-verdict");
  setup.run({ VERDICT_RETRIES: "2" });
  // The same unusable answer comes back each time; the run asks twice and then reports it.
  expect(readFileSync(join(setup.temp, "retry-count"), "utf8")).toBe("2");
  const none = fixture("invalid-verdict");
  expect(none.run({ VERDICT_RETRIES: "0" }).exitCode).not.toBe(0);
  expect(existsSync(join(none.temp, "retried"))).toBe(false);
});

test("the reported problem describes the answer the run ended with", () => {
  const setup = fixture("worse-on-retry"), result = setup.run({ VERDICT_RETRIES: "1" });
  expect(result.exitCode).not.toBe(0);
  expect(readFileSync(join(setup.temp, "retry-count"), "utf8")).toBe("1");
  expect(result.stdout.toString()).toContain("it named no commits entry for");
  expect(result.stdout.toString()).not.toContain("the JSON did not parse");
});

test("an invalid verdict on the current head still retries and reports the failure", () => {
  const setup = fixture("invalid-verdict"), result = setup.run();
  expect(result.exitCode).not.toBe(0);
  expect(existsSync(join(setup.temp, "retried"))).toBe(true);
  expect(result.stdout.toString()).toContain("Codex returned no usable verdict — it marked");
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8"))).toMatchObject({status: "failed", published: false});
  expect(existsSync(join(setup.temp, "superseded"))).toBe(false);
});

test("hosted Codex setup failures identify the failed installation without publishing its output", () => {
  const setup = fixture("plugin-install-fails");
  const result = setup.run({ LANGFUSE_PUBLIC_KEY: "private-input", REVIEW_TRACE_RELAY_URL: "" });
  expect(result.exitCode).toBe(35);
  const calls = readFileSync(join(setup.temp, "calls"), "utf8");
  expect(calls).toContain("output[summary]=Could not install the Langfuse plugin with Bun (exit 35).");
  expect(calls + result.stderr.toString()).not.toContain("private-input");
});

test("a slow reaction deletion does not hold up the hosted failure result or check", () => {
  const f = fixture("slow-delete");
  expect(f.run().exitCode).not.toBe(0);
  expect(JSON.parse(readFileSync(join(f.temp, "result-at-delete"), "utf8"))).toMatchObject({ status: "failed", published: false });
});

test.each(["codex-fails", "publish-fails", "review-rate-limited", "ambiguous-check"])("hosted %s leaves the publication checkpoint uncommitted", mode => {
  const setup=fixture(mode), result=setup.run();
  expect(result.exitCode).not.toBe(0);
  if (mode === "codex-fails") expect(readFileSync(join(setup.state,"last-thread-id"),"utf8")).toBe("");
  const calls = readFileSync(join(setup.temp, "calls"), "utf8");
  expect(calls.includes("output[title]=Review failed")).toBe(mode === "codex-fails");
  if (mode === "ambiguous-check") expect(JSON.parse(readFileSync(join(setup.temp, "check.json"), "utf8")).conclusion).toBe("success");
  if (mode === "review-rate-limited") {
    const posts = calls.trim().split("\n").map(line => JSON.parse(line))
      .filter(args => args[1] === "repos/owner/repo/pulls/7/reviews" && args.includes("--input"));
    expect(posts).toHaveLength(1);
    expect(existsSync(join(setup.temp, "published-head"))).toBe(false);
    expect(existsSync(join(setup.state, "sessions/.github-deliveries.json"))).toBe(false);
  }
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"failed",published:false});
  expect(Bun.file(join(setup.state,"sessions/.github-published-head")).size).toBe(0);
});

test("hosted draft release waits for a persisted session and preserves failed releases", () => {
  const setup=fixture(), pending=join(setup.state,"sessions/.github-pending-drafts");
  mkdirSync(join(setup.state,"sessions"));
  writeFileSync(pending,"https://github.com/owner/repo/pull/8\nhttps://github.com/owner/repo/pull/9\n");
  const bin=join(setup.temp,"bin"); mkdirSync(bin);
  const gh=join(bin,"gh");
  writeFileSync(join(bin,"sleep"),"#!/bin/sh\nexit 0\n"); chmodSync(join(bin,"sleep"),0o755);
  writeFileSync(gh,`#!/bin/sh\nif [ "$2" = view ]; then echo true; elif [ "$3" = https://github.com/owner/repo/pull/9 ]; then exit 1; fi\n`); chmodSync(gh,0o755);
  const result=Bun.spawnSync(["bash",join(root,"scripts/finish-hosted-review.sh")],{env:{...process.env,PATH:`${bin}:${process.env.PATH}`,GITHUB_ACTION_PATH:root,CODEX_HOME:setup.state,GH_CONFIG_DIR:setup.temp,GITHUB_REPOSITORY:"owner/repo"}});
  expect(result.exitCode).toBe(0);
  expect(readFileSync(pending,"utf8")).toBe("https://github.com/owner/repo/pull/9\n");
});

test.each(["no-proposal", "merge-own", "merge-no-author", "merge-read-fails"])("hosted finish does not merge %s", mode => {
  const setup = fixture(mode);
  writeFileSync(join(setup.temp, "result.json"), JSON.stringify({ status: "completed", published: true }));
  writeFileSync(join(setup.temp, "review.json"), JSON.stringify({ conclusion: "success", merge: mode === "no-proposal" ? null : { method: "squash", subject: "Fixture", body: "" } }));
  writeFileSync(join(setup.temp, "published-head"), setup.head);
  writeFileSync(join(setup.temp, "calls"), "");
  const finish = Bun.spawnSync(["bash", join(root, "scripts/finish-hosted-review.sh")], { env: setup.env });
  expect(finish.exitCode).toBe(0);
  expect(finish.stdout.toString().includes("::warning::")).toBe(mode === "merge-no-author" || mode === "merge-read-fails");
  const calls = readFileSync(join(setup.temp, "calls"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  expect(calls).toHaveLength(mode === "no-proposal" ? 0 : 1);
  expect(calls.some(args => args[0] === "pr" && args[1] === "merge")).toBe(false);
});

test.each(["merge", "merge-fails"])("hosted %s waits for persistence and preserves the completed review", mode => {
  const setup=fixture(mode);
  expect(setup.run().exitCode).toBe(0);
  const calls=()=>readFileSync(join(setup.temp,"calls"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
  expect(calls().some(args=>args[0]==="pr"&&args[1]==="merge")).toBe(false);
  const publishedCalls = calls().length;
  rmSync(join(setup.state, "sessions/.github-published-head"));
  const finish=Bun.spawnSync(["bash",join(root,"scripts/finish-hosted-review.sh")],{env:setup.env});
  expect(finish.exitCode).toBe(0);
  expect(calls().slice(publishedCalls).filter(args => args[1] === "repos/owner/repo/pulls/7")).toHaveLength(1);
  const merges = calls().filter(args => args[0] === "pr" && args[1] === "merge");
  expect(merges.length).toBeGreaterThan(0);
  expect(merges[0].slice(-2)).toEqual(["--match-head-commit", setup.head]);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"completed",published:true});
  if (mode==="merge-fails") expect(finish.stdout.toString()).toContain("::warning::");
});

test("a consumed delivery preserves the existing published check", () => {
  const setup=fixture();
  mkdirSync(join(setup.state,"sessions"));
  writeFileSync(join(setup.state,"sessions/.github-published-head"),setup.head+"\n");
  const id = activityId("pull_request_target", JSON.parse(readFileSync(setup.env.GITHUB_EVENT_PATH, "utf8")), "other");
  writeFileSync(join(setup.state,"sessions/.github-deliveries.json"), JSON.stringify([id]));
  const result=setup.run({CHECK_ID:"42"});
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"skipped",checkId:"42"});
  const calls=readFileSync(join(setup.temp,"calls"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
  expect(calls).toHaveLength(2);
  expect(calls[0].slice(0,2)).toEqual(["api","graphql"]);
  expect(calls[1]).toEqual(["api","repos/owner/repo/check-runs/42","--jq",".status"]);
});

test("a connection reset while starting a supplied check lets the hosted review continue", () => {
  const setup = fixture("start-reset"), result = setup.run({ CHECK_ID: "42" });
  expect(result.exitCode).toBe(0);
  const calls = readFileSync(join(setup.temp, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  expect(calls.filter(args => args[1] === "repos/owner/repo/check-runs/42" && args.includes("status=in_progress"))).toHaveLength(2);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).published).toBe(true);
});

test.each(["queued", "in_progress", "completed"])("early supersession finalizes only unfinished supplied checks (%s)", status => {
  const setup=fixture("initial-moved"), result=setup.run({CHECK_ID:"42",TEST_CHECK_STATUS:status});
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"superseded",currentHead:"e".repeat(40),checkId:"42",published:false});
  const calls=readFileSync(join(setup.temp,"calls"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
  const patches=calls.filter(args=>args.includes("PATCH"));
  expect(patches).toHaveLength(status==="completed"?0:1);
  if (patches.length) {
    expect(patches[0][1]).toBe("repos/owner/repo/check-runs/42");
    expect(patches[0]).toContain("status=completed");
    expect(patches[0]).toContain("conclusion=neutral");
  }
  expect(calls).toHaveLength(status==="completed"?2:3);
});

test.each(["opened", "reopened"])("a published %s delivery is skipped when replayed", action => {
  const setup=fixture();
  writeFileSync(setup.env.GITHUB_EVENT_PATH,JSON.stringify({action,sender:{login:"author",type:"User"},pull_request:{number:7,head:{sha:setup.head}}}));
  expect(setup.run().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.state,"sessions/.github-deliveries.json"),"utf8"))).toHaveLength(1);
  expect(setup.run().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"skipped"});
});

function backlog(setup: ReturnType<typeof fixture>) {
  const comment = (id: number, body: string, writer = true) => ({
    delivery: "webhook:" + id, event: "issue_comment", writer,
    body: JSON.stringify({ action: "edited", sender: { login: "alice", type: "User" }, issue: { number: 7, pull_request: {} }, comment: { id, body, updated_at: "2026-12-10T00:00:00Z" } }),
  });
  const first = comment(1, "check the caller"), batch = join(setup.temp, "batch.json");
  const review = { event: "pull_request_review", delivery: "webhook:review", writer: false, body: JSON.stringify({
    action: "submitted", sender: { login: "other[bot]", type: "Bot" }, pull_request: { number: 7, head: { sha: setup.base } }, review: { id: 4, body: "check the callee" },
  }) };
  const legacy = { ...comment(4, "legacy"), delivery: "a".repeat(40) };
  writeFileSync(batch, JSON.stringify([first, comment(2, "revoked", false), legacy, review]));
  const frame = (event: typeof first) => "data: " + JSON.stringify(event) + "\n\n";
  const live = { ...comment(3, "live update"), queued: true };
  writeFileSync(join(setup.temp, "live"), frame(first) + frame(live));
  return { first, env: { ACTIVITY_BATCH_PATH: batch }, read: (file: string) => JSON.parse(readFileSync(join(setup.temp, file), "utf8")) };
}

test("hosted reviews inject queued activity once before live updates and return only checkpointed batch deliveries", () => {
  const setup = fixture("empty-diff"), { env, first, read } = backlog(setup);
  expect(setup.base).not.toBe(setup.head);
  expect(setup.run(env).exitCode).toBe(0);
  const message = read("hook.json").hookSpecificOutput.additionalContext;
  expect(message.match(/check the caller|check the callee|revoked|legacy|live update/g)).toEqual(["check the caller", "check the callee", "live update"]);
  expect(read("result.json").coveredDeliveries).toEqual([first.delivery, "webhook:review"]);
  writeFileSync(setup.env.GITHUB_EVENT_PATH, first.body);
  expect(setup.run({ ...env, EVENT_NAME: first.event, ACTIVITY_ID: first.delivery }).exitCode).toBe(0);
  expect(read("result.json").status).toBe("skipped");
  expect(read("result.json")).not.toHaveProperty("coveredDeliveries");
}, 20_000);

test("a fresh thread replays queued and live events after a failed resume ran the hook", () => {
  const setup = fixture("resume-fallback"), { env, first, read } = backlog(setup);
  writeFileSync(join(setup.state, "last-thread-id"), "previous\n");
  expect(setup.run(env).exitCode).toBe(0);
  expect(read("resume-hook.json").hookSpecificOutput.additionalContext).toContain("check the caller");
  expect(read("hook.json")).toEqual(read("resume-hook.json"));
  expect(read("result.json").coveredDeliveries).toEqual([first.delivery, "webhook:review"]);
}, 20_000);

test.each(["moved", "closed-during-review", "publish-fails", "unread", "evicted"])("queued jobs stay pending on %s", mode => {
  const setup = fixture(mode), { env, read } = backlog(setup);
  if (mode === "evicted") writeFileSync(join(setup.temp, "live"), Array.from({ length: 200 }, (_, i) =>
    "data: " + JSON.stringify({ event: "issue_comment", delivery: "live:" + i, writer: true, body: JSON.stringify({ issue: { number: 7 }, comment: { id: i + 100 } }) }) + "\n\n").join(""));
  expect(setup.run({ ...env, TEST_SKIP_HOOK: mode === "unread" ? "1" : "" }).exitCode === 0).toBe(mode !== "publish-fails");
  expect(read("result.json")).not.toHaveProperty("coveredDeliveries");
}, 20_000);

test("an earlier read-only review cannot consume a user push, but duplicate verification skips a published fix", () => {
  const setup = fixture();
  const push = JSON.stringify({ action: "synchronize", sender: { login: "author", type: "User" }, pull_request: { number: 7, head: { sha: setup.head } } });
  const batch = join(setup.temp, "batch.json");
  writeFileSync(batch, JSON.stringify([{ event: "pull_request", delivery: "webhook:push", body: push, writer: false }]));
  expect(setup.run({ REVIEW_FIX_MODE: "report", ACTIVITY_BATCH_PATH: batch }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8"))).not.toHaveProperty("coveredDeliveries");
  const result = (mode: string, delivery: string) => {
    expect(setup.run({ REVIEW_FIX_MODE: mode, ACTIVITY_ID: delivery }).exitCode).toBe(0);
    return JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).status;
  };
  expect(result("verify", "head:" + setup.head)).toBe("skipped");
  writeFileSync(setup.env.GITHUB_EVENT_PATH, push);
  expect(result("once", "webhook:push")).toBe("completed");
  expect(result("once", "webhook:duplicate")).toBe("skipped");
}, 30_000);

test("a synchronize replay for a published head is skipped, while a new edit still reviews", () => {
  const setup=fixture();
  mkdirSync(join(setup.state,"sessions"),{recursive:true});
  writeFileSync(join(setup.state,"sessions/.github-published-head"),setup.head+"\n");
  writeFileSync(join(setup.state,"sessions/.github-deliveries.json"),'["old-delivery"]');
  writeFileSync(setup.env.GITHUB_EVENT_PATH,JSON.stringify({action:"synchronize",sender:{login:"author",type:"User"},pull_request:{number:7,head:{sha:setup.head}}}));
  let result=setup.run({ACTIVITY_ID:"new-synchronize"});
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"skipped"});
  writeFileSync(setup.env.GITHUB_EVENT_PATH,JSON.stringify({action:"edited",sender:{login:"author",type:"User"},pull_request:{number:7,head:{sha:setup.head},title:"Title",body:"Body",updated_at:"2026-12-10T00:00:00Z"}}));
  result=setup.run({ACTIVITY_ID:"old-delivery"});
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"completed"});
  expect(setup.run({ACTIVITY_ID:"redelivery"}).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8")).status).toBe("skipped");
});

test.each([undefined, "2026-12-10T00:00:00Z"])("a reused hosted hash is not a run ID after a reversal at %s", updated_at => {
  const setup = fixture();
  for (const action of ["ready_for_review", "converted_to_draft", "ready_for_review"]) {
    const draft = action === "converted_to_draft";
    writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({ action, sender: { login: "author" }, pull_request: { number: 7, head: { sha: setup.head }, draft, updated_at } }));
    expect(setup.run({ ACTIVITY_ID: (draft ? "d" : "a").repeat(40), REVIEW_RUN_ID: "" }).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).status).toBe("completed");
  }
}, 20_000);

test("a legacy delivery hash alone cannot suppress a return to earlier text", () => {
  const setup = fixture(), event = { EVENT_NAME: "issue_comment", ACTIVITY_ID: "f".repeat(40), ACTIVITY_WRITER: "true" };
  for (const body of ["stop", "go", "stop"]) {
    writeFileSync(setup.env.GITHUB_EVENT_PATH, JSON.stringify({
      action: "edited", sender: { login: "author", type: "User" }, issue: { number: 7, pull_request: {} },
      comment: { id: 99, node_id: "C1", updated_at: "2026-12-10T00:00:00Z", body }, changes: { body: { from: body === "stop" ? "go" : "stop" } },
    }));
    expect(setup.run(event).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).status).toBe("completed");
  }
  expect(setup.run(event).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp, "result.json"), "utf8")).status).toBe("skipped");
}, 15_000);

test("a synchronize without a matching publication checkpoint still reviews", () => {
  const setup=fixture();
  mkdirSync(join(setup.state,"sessions"),{recursive:true});
  writeFileSync(join(setup.state,"sessions/.github-published-head"),"old-head\n");
  writeFileSync(setup.env.GITHUB_EVENT_PATH,JSON.stringify({action:"synchronize",sender:{login:"author",type:"User"},pull_request:{number:7,head:{sha:setup.head}}}));
  const result=setup.run({ACTIVITY_ID:"new-synchronize"});
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"completed"});
});

test.each(["open", "closed"])("a new comment on a published head still runs when the PR is %s", state => {
  const setup=fixture();
  mkdirSync(join(setup.state,"sessions"),{recursive:true});
  writeFileSync(join(setup.state,"sessions/.github-published-head"),setup.head+"\n");
  writeFileSync(join(setup.state,"sessions/.github-deliveries.json"),'["old-delivery"]');
  writeFileSync(setup.env.GITHUB_EVENT_PATH,JSON.stringify({action:"created",sender:{login:"author",type:"User"},issue:{number:7,pull_request:{}},comment:{id:99,body:"Please check this.",updated_at:"2026-12-10T00:00:00Z"}}));
  const event={ACTIVITY_ID:"new-comment",EVENT_NAME:"issue_comment",TEST_MODE:state};
  const result=setup.run(event);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"completed"});
  expect(existsSync(join(setup.temp,"reviews"))).toBe(state==="open");
  expect(JSON.parse(readFileSync(join(setup.temp,"check.json"),"utf8")).output.summary.includes("Approved")).toBe(state==="open");
  expect(JSON.parse(readFileSync(join(setup.state,"sessions/.github-deliveries.json"),"utf8"))).toHaveLength(2);
  expect(setup.run({ ...event, ACTIVITY_ID: "redelivery" }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8")).status).toBe("skipped");
  if (state==="closed") {
    writeFileSync(setup.env.GITHUB_EVENT_PATH,JSON.stringify({action:"reopened",sender:{login:"author",type:"User"},pull_request:{number:7,head:{sha:setup.head}}}));
    expect(setup.run({ACTIVITY_ID:"reopened"}).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(setup.temp,"reviews"),"utf8")).event).toBe("APPROVE");
  }
}, 30_000);

test("a PR closed during hosted review keeps a commit check without claiming approval", () => {
  const setup = fixture("closed-during-review");
  expect(setup.run().exitCode).toBe(0);
  expect(existsSync(join(setup.temp, "reviews"))).toBe(false);
  const check = JSON.parse(readFileSync(join(setup.temp, "check.json"), "utf8"));
  expect(check.conclusion).toBe("success");
  expect(check.output.summary).toBe("This commit introduced no blocking defect.");
});

test("a hosted run without SSE lets the CI waiter poll completed checks", () => {
  const tail=Bun.which("tail")!, setup=fixture();
  expect(setup.run({EVENTS_URL:""}).exitCode).toBe(0);
  writeFileSync(join(setup.bin,"tail"),`#!/bin/sh\nexec '${tail}' "$@"\n`);
  writeFileSync(join(setup.bin,"gh"),`#!${process.execPath}
if (process.argv[3].includes("/actions/runs?")) { console.log('{"workflow_runs":[]}'); process.exit(0); }
if (!process.argv[3].includes("/check-runs?")) process.exit(1);
const path=process.env.RUNNER_TEMP+'/poll-count', count=await Bun.file(path).exists()?Number(await Bun.file(path).text()):0;
await Bun.write(path,String(count+1));
console.log(JSON.stringify({check_runs:[{id:99,name:'format',status:count?'completed':'in_progress',conclusion:count?'success':null,app:{slug:'ci'}}]}));
`);
  const result=Bun.spawnSync(["bash",join(root,"scripts/wait-ci.sh"),setup.head,"format","pass"],{env:{...setup.env,REVIEW_HOSTED:"true",GITHUB_RUN_ID:"job-id",GITHUB_WORKFLOW_REF:"owner/repo/.github/workflows/agent.yml@refs/heads/main",CHECK_ID:"10",WAIT_CI_TIMEOUT:"4"},timeout:6000});
  expect(result.exitCode).toBe(0);
  expect(Number(readFileSync(join(setup.temp,"poll-count"),"utf8"))).toBeGreaterThan(1);
});


test("initial lookup failures leave supplied published checks untouched", () => {
  const setup=fixture("initial-read-fails");
  mkdirSync(join(setup.state,"sessions"));
  writeFileSync(join(setup.state,"sessions/.github-published-head"),setup.head+"\n");
  writeFileSync(join(setup.state,"sessions/.github-deliveries.json"),'["delivery"]');
  const result=setup.run({CHECK_ID:"42"});
  expect(result.exitCode).not.toBe(0);
  expect(JSON.parse(readFileSync(join(setup.temp,"result.json"),"utf8"))).toMatchObject({status:"failed",checkId:"42",published:false});
  const calls=readFileSync(join(setup.temp,"calls"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
  expect(calls[0].slice(0,2)).toEqual(["api","graphql"]);
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.slice(1).every(args=>args[0]==="api"&&args[1]==="repos/owner/repo/pulls/7")).toBe(true);
});

test("the optional hosted step index points into the combined process log", () => {
  const setup = fixture(), started = Date.now();
  const { result, output, index } = runIndexed(setup);
  const finished = Date.now();
  expect(result.exitCode).toBe(0);
  const rows = readFileSync(index, "utf8").trim().split("\n").map(line => line.split(" "));
  const log = readFileSync(output);
  expect(rows.map(([step]) => step)).toEqual(["resolve", "open-check", "configure", "review", "publish-check", "publish-commits", "publish-pr", "checkpoint"]);
  const offsets = rows.map(([, value]) => Number(value));
  expect(offsets).toEqual([...new Set(offsets)].sort((a, b) => a - b));
  expect(offsets.every(offset => log[offset - 1] === 10)).toBe(true);
  const times = rows.map(([, , value]) => Number(value));
  expect(times.every(value => Number.isSafeInteger(value) && value >= started && value <= finished)).toBe(true);
  expect(times).toEqual([...times].sort((a, b) => a - b));
  const review = rows.findIndex(([step]) => step === "review");
  expect(log.subarray(offsets[review], offsets[review + 1]).toString()).toContain("\u001b[36mgit\u001b[0m diff");
});

function runIndexed(setup: ReturnType<typeof fixture>, env = setup.env) {
  const output = join(setup.temp, "output.log"), index = join(setup.temp, "steps");
  const fd = openSync(output, "w");
  try {
    const result = Bun.spawnSync(["bash", join(root, "scripts/hosted-review.sh")], {
      cwd: setup.checkout, env: { ...env, REVIEW_OUTPUT_LOG: output, REVIEW_STEP_INDEX: index }, stdout: fd, stderr: fd, timeout: 15000,
    });
    return { result, output, index };
  } finally {
    closeSync(fd);
  }
}
