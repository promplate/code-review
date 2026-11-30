import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const scripts = process.env.REVIEW_SCRIPTS_PATH || import.meta.dir, gh = Bun.which("gh");
const dirs: string[] = [], servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Run the actual gh client against an API that commits a PATCH before destroying
// its socket. Count HTTP requests, including gh's pagination, rather than CLI invocations.
async function fixture(count: number, mode = "lost", duplicate = false, existing = 0) {
  const dir = mkdtempSync(join(tmpdir(), "check-publication-")); dirs.push(dir);
  const home = join(dir, "home"), rollout = '{"type":"event_msg","payload":{"type":"task_complete"}}\n';
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions/rollout.jsonl"), rollout);
  writeFileSync(join(home, "last-thread-id"), "session\n");
  writeFileSync(join(home, "sessions/.github-published-head"), "previous\n");
  writeFileSync(join(home, "sessions/.github-deliveries.json"), '["older"]\n');
  writeFileSync(join(dir, "injected-deliveries.log"), "delivery\n");
  const findings = Array.from({ length: count }, (_, i) => ({ path: "a.py", line: duplicate ? 1 : i + 1, level: "failure", message: duplicate ? "Fix this" : `Fix ${i + 1}` }));
  const calls: string[] = [], patches: any[] = [];
  const annotations: any[] = Array.from({ length: existing }, (_, i) => ({ path: "old.py", start_line: i + 1, end_line: i + 1, annotation_level: "warning", message: "Earlier finding" }));
  let check: any = { head_sha: "head", status: "in_progress", conclusion: null, output: {} };
  const endpoint = "/repos/owner/repo/check-runs/10";
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.method === "PATCH" && url.pathname === endpoint) {
      let body = ""; for await (const chunk of req) body += chunk;
      const patch = JSON.parse(body); patches.push(patch);
      if (mode !== "unapplied") {
        check = { ...check, ...patch, output: { ...check.output, ...patch.output } };
        delete check.output.annotations;
        annotations.push(...(patch.output?.annotations ?? []));
      }
      if (mode !== "success" && patches.length === 1) { req.socket.destroy(); return; }
    } else if (req.method === "GET" && url.pathname === `${endpoint}/annotations`) {
      // A missing matching duplicate must not be hidden by an unrelated annotation.
      const visible = mode === "missing-duplicate" ? [...annotations.slice(0, -1), { ...annotations[0], message: "Other" }] : annotations;
      const page = Number(url.searchParams.get("page") || 1), size = Number(url.searchParams.get("per_page") || 30), start = (page - 1) * size;
      if (start + size < visible.length) res.setHeader("Link", `<http://127.0.0.1:${(server.address() as any).port}${endpoint}/annotations?per_page=${size}&page=${page + 1}>; rel="next"`);
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(visible.slice(start, start + size))); return;
    } else if (req.method === "GET" && url.pathname === endpoint) {
      if (mode === "unreadable") { res.writeHead(403, { "Content-Type": "application/json" }); res.end('{"message":"Forbidden"}'); return; }
    } else { res.writeHead(404); res.end(); return; }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ...check, output: { ...check.output, annotations_count: annotations.length } }));
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const executable = (name: string, source: string) => writeFileSync(join(dir, name), source, { mode: 0o755 });
  // Only rewrite the API origin; argument parsing, I/O errors and pagination remain real gh.
  executable("gh", '#!/bin/sh\n[ "$1" = api ] || exit 2\nshift\nendpoint=$1\nshift\nexec "$REAL_GH" api "$TEST_API_URL/$endpoint" "$@"\n');
  executable("bun", '#!/bin/sh\nexec "$REAL_BUN" "$@"\n');
  executable("git", "#!/bin/sh\nprintf 'head\\n'\n");
  executable("sleep", "#!/bin/sh\nexit 0\n");
  writeFileSync(join(dir, "sse.jsonl"), "");
  writeFileSync(join(dir, "review.json"), JSON.stringify({ summary: "Fix this", commits: [{ sha: "head", conclusion: "failure" }], annotations: findings }));
  const env = { ...process.env, PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH}`, REAL_GH: gh!, REAL_BUN: process.execPath, TEST_API_URL: url,
    GH_TOKEN: "fixture-token", GITHUB_TOKEN: "", GH_ENTERPRISE_TOKEN: "fixture-token", GITHUB_ENTERPRISE_TOKEN: "", GH_CONFIG_DIR: join(dir, "gh-config"), GH_HOST: "github.com", NO_PROXY: "127.0.0.1,localhost",
    GITHUB_ACTION_PATH: dirname(scripts), GITHUB_REPOSITORY: "owner/repo", RUNNER_TEMP: dir, CODEX_HOME: home, ENCRYPT_SNAPSHOTS: "false", SUPERSEDED: "", REVIEW_HOSTED: "true", PR_NUMBER: "", HEAD_SHA: "head", CHECK_ID: "10", NEWER: "", EYES_REACTION_ID: "" };
  const run = async (args: string[]) => {
    const child = Bun.spawn(["bash", ...args], { env, cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000 });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exitCode, stdout, stderr };
  };
  return { calls, annotations, patches, state: () => check,
    publish: () => run([join(scripts, "publish-check.sh")]),
    persist: async (published: boolean) => {
      if (published) expect((await run([join(scripts, "checkpoint-review.sh")])).exitCode).toBe(0);
      const archive = join(dir, "snapshot.bin"), restored = join(dir, "restored");
      expect((await run([join(scripts, "snapshot.sh"), "save", archive, home])).exitCode).toBe(0);
      expect((await run([join(scripts, "snapshot.sh"), "load", archive, restored])).exitCode).toBe(0);
      expect(readFileSync(join(restored, "sessions/rollout.jsonl"), "utf8")).toBe(rollout);
      expect(readFileSync(join(restored, "last-thread-id"), "utf8")).toBe("session\n");
      expect(readFileSync(join(restored, "sessions/.github-published-head"), "utf8")).toBe(published ? "head\n" : "previous\n");
      expect(JSON.parse(readFileSync(join(restored, "sessions/.github-deliveries.json"), "utf8"))).toEqual(published ? ["delivery"] : ["older"]);
    },
    cleanup: () => {
      const steps = Bun.YAML.parse(readFileSync(join(dirname(scripts), "action.yml"), "utf8")).runs.steps;
      const step = steps.find((step: any) => step.name === "Close check run on failure or cancellation");
      return run(["-eo", "pipefail", "-c", step.run.replaceAll("${{ github.repository }}", "owner/repo")
        .replaceAll("${{ steps.check.outputs.id }}", "10").replaceAll("${{ steps.publish.outcome }}", "failure").replaceAll("${{ job.status }}", "failure")]);
    },
  };
}

const apiTest = gh ? test : test.skip;
apiTest.each(["success", "lost"])("50 annotations are appended once with a %s response", async mode => {
  const setup = await fixture(51, mode, false, 75);
  const result = await setup.publish();
  expect(result.exitCode).toBe(0);
  expect(setup.state()).toMatchObject({ status: "completed", conclusion: "failure" });
  expect(setup.annotations).toHaveLength(125);
  const added = setup.annotations.filter(annotation => annotation.path === "a.py");
  expect(added).toHaveLength(50);
  expect(new Set(added.map(annotation => annotation.start_line)).size).toBe(50);
  expect(setup.patches).toHaveLength(1);
  expect(setup.patches[0].output.annotations).toHaveLength(50);
  expect(setup.calls).toEqual([
    "PATCH /repos/owner/repo/check-runs/10",
    ...(mode === "lost" ? ["GET /repos/owner/repo/check-runs/10", "GET /repos/owner/repo/check-runs/10/annotations?per_page=100", "GET /repos/owner/repo/check-runs/10/annotations?per_page=100&page=2"] : []),
  ]);
  if (mode === "lost") {
    expect(result.stderr).toContain("EOF");
    await setup.persist(true);
  }
});

apiTest("an annotation-free verdict safely retries the same body after a lost response", async () => {
  const setup = await fixture(0);
  expect((await setup.publish()).exitCode).toBe(0);
  expect(setup.state()).toMatchObject({ status: "completed", conclusion: "failure" });
  expect(setup.annotations).toEqual([]);
  expect(setup.patches).toHaveLength(2);
  expect(setup.patches[1]).toEqual(setup.patches[0]);
  expect(setup.calls).toEqual(Array(2).fill("PATCH /repos/owner/repo/check-runs/10"));
});

apiTest.each(["lost", "missing-duplicate"])("reconciliation counts identical annotations (%s)", async mode => {
  const setup = await fixture(31, mode, true, 75);
  expect((await setup.publish()).exitCode).toBe(mode === "lost" ? 0 : 1);
  expect(setup.annotations).toHaveLength(106);
  expect(setup.patches).toHaveLength(1);
  expect(setup.calls).toHaveLength(4);
});

apiTest.each(["unapplied", "unreadable"])("an uncertain %s publication is not replayed or overwritten by cleanup", async mode => {
  const setup = await fixture(1, mode);
  expect((await setup.publish()).exitCode).toBe(1);
  expect((await setup.cleanup()).exitCode).toBe(0);
  expect(setup.patches).toHaveLength(1);
  expect(setup.calls).toEqual(["PATCH /repos/owner/repo/check-runs/10", "GET /repos/owner/repo/check-runs/10"]);
  expect(setup.state()).toMatchObject(mode === "unapplied" ? { status: "in_progress", conclusion: null } : { status: "completed", conclusion: "failure" });
  expect(setup.annotations).toHaveLength(mode === "unapplied" ? 0 : 1);
  if (mode === "unreadable") await setup.persist(false);
});
