// Local, synthetic benchmark. No GitHub repository, credential, or production session is used.
// bun scripts/bench-session-ref.ts --baseline=../code-review-baseline --sizes=1,10,100 --repeats=3
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, ...value] = arg.replace(/^--/, "").split("=");
  return [key, value.join("=")];
}));
const root = resolve(import.meta.dir, "..");
const baseline = options.baseline && resolve(options.baseline);
const sizes = (options.sizes || "1,10").split(",").map(Number);
const repeats = Number(options.repeats || 3);
const updates = Number(options.updates || 10);
if (!sizes.every(n => Number.isInteger(n) && n > 0) || !Number.isInteger(repeats) || repeats < 1 || !Number.isInteger(updates) || updates < 0)
  throw new Error("sizes and repeats must be positive integers; updates must be nonnegative");
const sandbox = mkdtempSync(join(tmpdir(), "session-ref-bench-"));
const git = Bun.which("git")!;
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const key = "bench-session";
const model = "bench-model";
const ref = `refs/agent-sessions/${hash(`${model}\0${key}`)}`;
const rollout = "sessions/2026/12/01/rollout-2026-12-01T00-00-00-11111111-1111-4111-8111-111111111111.jsonl";
const syntheticKey = Buffer.from(hash("synthetic benchmark repository"), "hex").toString("base64");
const broker = Bun.serve({ port: 0, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === "/oidc") return Response.json({ value: "synthetic-oidc" });
  if (path === "/snapshot-key") return Response.json({ key: syntheticKey });
  return new Response("not found", { status: 404 });
} });

function command(args: string[], cwd?: string) {
  const result = Bun.spawnSync(args, { cwd, env: cleanEnv, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(`${args.join(" ")}: ${result.stderr}`);
  return result.stdout.toString().trim();
}

// 4 KiB records: repeated tool output plus deterministic pseudo-random base64.
// All bytes, including the Unicode prefix and line endings, are compared after restore.
function records(bytes: number, first = 0) {
  const result = Buffer.alloc(bytes);
  for (let offset = 0, index = first; offset < bytes; index++) {
    let state = (index + 1) >>> 0;
    const noise = Buffer.alloc(1400);
    for (let i = 0; i < noise.length; i++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; noise[i] = state & 255; }
    const prefix = `{"timestamp":"2026-12-01T00:00:00Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-${index}","output":"历史工具输出 🧪 ${noise.toString("base64")}`;
    const suffix = '"}}\n';
    const padding = " repeated command output".repeat(200).slice(0, 4096 - Buffer.byteLength(prefix + suffix));
    const line = Buffer.from(prefix + padding + suffix);
    const length = Math.min(line.length, bytes - offset);
    line.copy(result, offset, 0, length); offset += length;
  }
  return result;
}

function files(dir: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const name = prefix + entry.name, path = join(dir, entry.name);
    return entry.isDirectory() ? Object.entries(files(path, name + "/")) : [[name, hash(readFileSync(path))]];
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function objectBytes(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((size, entry) => {
    const path = join(dir, entry.name);
    return size + (entry.isDirectory() ? objectBytes(path) : statSync(path).size);
  }, 0);
}

type Measurement = { wall_ms: number; fetches: number; user_s?: number; system_s?: number; max_process_rss_kib?: number };
type Mode = { name: string; root: string; cache: boolean; encrypted: boolean };
const modes: Mode[] = [
  ...(baseline ? [{ name: "baseline-plain", root: baseline, cache: false, encrypted: false }] : []),
  { name: "current-plain", root, cache: true, encrypted: false },
  { name: "current-encrypted", root, cache: true, encrypted: true },
];
const results: any[] = [];
const fingerprints = ["scripts/session-ref.sh", "scripts/session-ref-chunks.ts", "scripts/session-ref-restore.ts", "scripts/session-ref-format.ts", "scripts/session-ref-crypto.ts", "scripts/snapshot-crypto.ts"].filter(path => existsSync(join(root, path)));
const output = {
  measured_at: new Date().toISOString(),
  environment: { os: `${process.platform} ${release()}`, arch: process.arch, cpu: cpus()[0]?.model, bun: Bun.version, git: command([git, "--version"]) },
  source: { baseline: baseline && command([git, "-C", baseline, "rev-parse", "HEAD"]), implementation_base: command([git, "-C", root, "rev-parse", "HEAD"]), sha256: Object.fromEntries(fingerprints.map(path => [path, hash(readFileSync(join(root, path)))])) },
  method: "file:// bare Git remote; loopback synthetic OIDC/broker; warm OS cache; empty Git object cache before each restore; save reuses that job cache only in current modes; 4 KiB mixed JSONL records; 64 KiB appended per sample; all restored paths and SHA-256 values verified. Object bytes sum stat.size, not allocated filesystem blocks or network bytes. RSS is the maximum individual child process, not concurrent aggregate memory.",
  repeats, updates, results,
};

try {
  for (const size of sizes) {
    // Rotate the three implementations by size so the baseline is not always first.
    const rotation = sizes.indexOf(size) % modes.length;
    for (const mode of [...modes.slice(rotation), ...modes.slice(0, rotation)]) {
      console.error(`Measuring ${size} MiB ${mode.name}`);
      const dir = join(sandbox, `${size}-${mode.name}`), home = join(dir, "source"), remote = join(dir, "remote.git");
      const bin = join(dir, "bin"), trace = join(dir, "fetches"), out = join(dir, "out"), timing = join(dir, "time");
      mkdirSync(dirname(join(home, rollout)), { recursive: true }); mkdirSync(bin);
      writeFileSync(join(home, rollout), records(size * 1024 * 1024));
      writeFileSync(join(home, "last-thread-id"), "11111111-1111-4111-8111-111111111111\n");
      writeFileSync(join(home, "check-runs.jsonl"), '{"sha":"synthetic"}\r\n');
      writeFileSync(join(home, "sessions/empty.jsonl"), "");
      command([git, "init", "--bare", "-q", remote]);
      // Measure invocations of the real Git transport without changing its success/failure behavior.
      writeFileSync(join(bin, "git"), '#!/bin/sh\nfor arg do\n  if [ "$arg" = fetch ]; then printf "fetch\\n" >> "$BENCH_FETCH_LOG"; break; fi\ndone\nexec "$BENCH_REAL_GIT" "$@"\n', { mode: 0o700 });
      const env = { ...cleanEnv, PATH: `${bin}:${process.env.PATH}`, BENCH_FETCH_LOG: trace, BENCH_REAL_GIT: git,
        GITHUB_REPOSITORY: "", GITHUB_OUTPUT: out, GITHUB_ENV: "", GITHUB_RUN_ID: "benchmark", GITHUB_RUN_ATTEMPT: "1",
        MODEL_NAME: model, CODEX_HOME: home, SESSION_REF_PREFIX: "agent-sessions", SESSION_REF_REMOTE: `file://${remote}`,
        SESSION_REF_CACHE: "", SESSION_REF_BASE: "", ENCRYPT_SNAPSHOTS: String(mode.encrypted),
        BROKER: `http://127.0.0.1:${broker.port}`, ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${broker.port}/oidc?bench=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-runner" };
      async function run(args: string[], extra: Record<string, string> = {}) {
        writeFileSync(out, ""); writeFileSync(trace, "");
        const timer = process.platform === "linux" && existsSync("/usr/bin/time") ? ["/usr/bin/time", "-f", "%U %S %M", "-o", timing] : [];
        const started = performance.now();
        const proc = Bun.spawn([...timer, "bash", join(mode.root, "scripts/session-ref.sh"), ...args], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
        const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        const wall_ms = performance.now() - started;
        if (exitCode) throw new Error(`${mode.name} ${args[0]} failed: ${stdout}\n${stderr}`);
        const values = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map(line => { const index = line.indexOf("="); return [line.slice(0, index), line.slice(index + 1)]; }));
        const measurement: Measurement = { wall_ms, fetches: readFileSync(trace, "utf8").split("\n").filter(Boolean).length };
        if (timer.length) { const [user_s, system_s, max_process_rss_kib] = readFileSync(timing, "utf8").trim().split(/\s+/).map(Number); Object.assign(measurement, { user_s, system_s, max_process_rss_kib }); }
        return { values, measurement };
      }
      const initial = await run(["save", key]);
      if (initial.values.saved !== "true") throw new Error("Initial snapshot was not saved");
      let tip = initial.values.commit;
      const samples: { restore: Measurement; save: Measurement }[] = [];
      for (let index = 0; index < repeats; index++) {
        const dest = join(dir, `restore-${index}`), cache = mode.cache ? join(dir, `job-cache-${index}`) : "";
        const restored = await run(["restore", key, dest], { SESSION_REF_CACHE: cache });
        if (JSON.stringify(files(home)) !== JSON.stringify(files(dest))) throw new Error("Restore changed paths or file bytes");
        const append = records(64 * 1024, size * 256 + index * 16);
        appendFileSync(join(home, rollout), append); appendFileSync(join(dest, rollout), append);
        const saved = await run(["save", key], { CODEX_HOME: dest, SESSION_REF_CACHE: cache, SESSION_REF_BASE: restored.values.commit, SESSION_REF_PREFIXES: restored.values.prefixes ?? "" });
        if (saved.values.saved !== "true") throw new Error("Updated snapshot was not saved");
        tip = saved.values.commit; samples.push({ restore: restored.measurement, save: saved.measurement });
        rmSync(dest, { recursive: true }); if (cache) rmSync(cache, { recursive: true });
      }
      // Track ten successive snapshots on the 10 MiB case, without multiplying the largest case's work.
      if (size === 10) {
        for (let index = repeats; index < updates; index++) {
          appendFileSync(join(home, rollout), records(64 * 1024, size * 256 + index * 16));
          const saved = await run(["save", key], { SESSION_REF_BASE: tip });
          if (saved.values.saved !== "true") throw new Error("Growth snapshot was not saved");
          tip = saved.values.commit;
        }
      }
      // The receiving Git may unpack small pushes. Compare cold fetches of the same tip on either side of GC.
      async function finalRestore() {
        const dest = join(dir, "final-restore");
        const { values, measurement } = await run(["restore", key, dest]);
        if (values.commit !== tip || JSON.stringify(files(home)) !== JSON.stringify(files(dest))) throw new Error("Final restore changed the commit, paths or file bytes");
        rmSync(dest, { recursive: true });
        return measurement;
      }
      const restoreBeforeGc = await finalRestore();
      const beforeGc = objectBytes(join(remote, "objects"));
      command([git, "--git-dir", remote, "gc", "--prune=now"]);
      const afterGc = objectBytes(join(remote, "objects"));
      const restoreAfterGc = await finalRestore();
      results.push({ size_mib: size, mode: mode.name, initial_save: initial.measurement, samples,
        snapshots: Number(command([git, "--git-dir", remote, "rev-list", "--count", ref])),
        final_source_bytes: Object.keys(files(home)).reduce((sum, path) => sum + statSync(join(home, path)).size, 0),
        remote_objects_bytes_before_gc: beforeGc, remote_objects_bytes_after_gc: afterGc,
        chunk_count: command([git, "--git-dir", remote, "ls-tree", "-r", "--name-only", ref, "--", "chunks"]).split("\n").length,
        unique_reachable_objects: command([git, "--git-dir", remote, "rev-list", "--objects", "--all"]).split("\n").length,
        final_restore: { before_gc: restoreBeforeGc, after_gc: restoreAfterGc }, byte_exact_restores: repeats + 2 });
      if (options.output) writeFileSync(resolve(options.output), JSON.stringify(output, null, 2) + "\n");
      rmSync(dir, { recursive: true });
    }
  }
  console.log(JSON.stringify(output, null, 2));
} finally {
  broker.stop(true);
  rmSync(sandbox, { recursive: true, force: true });
}
