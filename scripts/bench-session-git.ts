// Local, synthetic benchmark; no GitHub credentials or real reviewer sessions are used.
// bun scripts/bench-session-git.ts [--sizes=1,10,100] [--profiles=mixed,repetitive] [--repeats=3] [--updates=10] [--git-compression=default|0..9]
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dir, ".."), mib = 1024 ** 2;
const options = Object.fromEntries(process.argv.slice(2).map(arg => arg.replace(/^--/, "").split("=")));
const sizes = (options.sizes ?? "1,10,100").split(",").map(Number);
const profiles = (options.profiles ?? "mixed,repetitive").split(",");
const repeats = Number(options.repeats ?? 3), updates = Number(options.updates ?? 10);
const gitCompression = options["git-compression"];
if (sizes.some(n => !Number.isFinite(n) || n <= 0) || !Number.isInteger(repeats) || repeats < 1 || !Number.isInteger(updates) || updates < 1
  || profiles.some(p => !["mixed", "repetitive"].includes(p)) || (gitCompression !== undefined && !/^(default|[0-9])$/.test(gitCompression)))
  throw new Error("Use positive sizes/repeats/updates, mixed or repetitive profiles, and git-compression=default or 0..9");
const scratch = mkdtempSync(join(tmpdir(), "review-git-bench-"));
const server = Bun.serve({
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/oidc") return Response.json({ value: "synthetic-benchmark" });
    if (path === "/snapshot-key" && request.headers.get("authorization") === "Bearer synthetic-benchmark")
      return Response.json({ key: Buffer.alloc(32, 7).toString("base64") });
    return new Response("not found", { status: 404 });
  },
});
const baseEnv = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, GITHUB_ACTION_PATH: root,
  GITHUB_OUTPUT: "", GITHUB_ENV: "", GH_TOKEN: "", GITHUB_TOKEN: "", MODEL_NAME: "synthetic-model", GITHUB_REPOSITORY: "benchmark/synthetic",
  GITHUB_REPOSITORY_ID: "23", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1",
  BROKER: `http://127.0.0.1:${server.port}`, ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${server.port}/oidc?repo=23`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "benchmark",
  UNENCRYPTED_SNAPSHOT_WARNED: "1" };

async function command(args: string[], env: Record<string, string | undefined> = baseEnv, stdin?: string) {
  const start = performance.now();
  const child = Bun.spawn(args, { cwd: scratch, env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code) throw new Error(`${args.join(" ")} exited ${code}\n${out}\n${err}`);
  return { ms: performance.now() - start, out };
}
const git = (dir: string, ...args: string[]) => command(["git", "-C", dir, ...args]);
const configured = new Set<string>();
async function script(name: string, args: string[], env: Record<string, string | undefined>) {
  // Configure only the client's repository, leaving the file:// server's Git settings untouched.
  // Explicit A/B runs initialize config outside the timer, then clear objects to retain a cold reader.
  const cache = env.SESSION_GIT_DIR!;
  if (name === "session-git" && gitCompression !== undefined && !configured.has(cache)) {
    const prefix = join(env.RUNNER_TEMP!, `bootstrap-${configured.size}`);
    await command(["bash", join(root, "scripts/session-git.sh"), "load", "benchmark-absent-key", `${prefix}.bin`, `${prefix}.json`], env);
    const config = (await git(cache, "config", "--local", "--list")).out;
    for (const key of ["core.compression", "pack.compression"]) {
      if (gitCompression !== "default") await git(cache, "config", "--local", key, gitCompression);
      else if (config.split("\n").some(line => line.startsWith(`${key}=`))) await git(cache, "config", "--local", "--unset-all", key);
    }
    rmSync(join(cache, "objects"), { recursive: true }); mkdirSync(join(cache, "objects"));
    rmSync(join(cache, "shallow"), { force: true }); rmSync(`${prefix}.json`, { force: true });
    configured.add(cache);
  }
  return command(["bash", join(root, "scripts", `${name}.sh`), ...args], env);
}
const round = (n: number) => Math.round(n * 100) / 100;
function stats(values: number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  return { min: round(ordered[0]), median: round(ordered.length % 2 ? ordered[ordered.length >> 1] : (ordered[(ordered.length >> 1) - 1] + ordered[ordered.length >> 1]) / 2), max: round(ordered.at(-1)!) };
}
function files(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(dir, join(prefix, entry.name)) : [join(prefix, entry.name)]).sort();
}
function fileBytes(dir: string) { return files(dir).reduce((sum, path) => sum + statSync(join(dir, path)).size, 0); }
function fingerprints(dir: string) {
  return files(dir).map(path => {
    const fd = openSync(join(dir, path), "r"), hash = createHash("sha256"), buffer = Buffer.allocUnsafe(mib);
    try { for (let n; (n = readSync(fd, buffer));) hash.update(buffer.subarray(0, n)); } finally { closeSync(fd); }
    return { path, bytes: statSync(join(dir, path)).size, sha256: hash.digest("hex") };
  });
}
function sameBytes(source: string, target: string) {
  if (JSON.stringify(fingerprints(source)) !== JSON.stringify(fingerprints(target))) throw new Error("Byte-for-byte restore failed");
}

// The mixed profile places equal string lengths of repeated command text and independent PRNG base64 in each output.
// The repetitive profile is deliberately a compression lower bound, not a prediction of production sessions.
function dataset(dir: string, nominalMiB: number, profile: string) {
  const parent = "11111111-1111-4111-8111-111111111111", child = "22222222-2222-4222-8222-222222222222";
  const folder = join(dir, "sessions/2026/11/30");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `rollout-2026-11-30T00-00-00-${parent}.jsonl`), fd = openSync(path, "w");
  let bytes = 0, ordinal = 0, seed = 23;
  const row = (type: string, payload: unknown) => {
    const line = Buffer.from(JSON.stringify({ timestamp: "2026-11-30T00:00:00Z", ordinal: ordinal++, type, payload }) + (ordinal % 7 ? "\n" : "\r\n"));
    writeSync(fd, line); bytes += line.length;
  };
  row("session_meta", { id: parent, history_mode: "paginated" });
  row("response_item", { type: "reasoning", id: "before-compaction", summary: [{ type: "summary_text", text: "保留历史推理" }], content: [{ type: "reasoning_text", text: "historical reasoning" }], encrypted_content: "synthetic-provider-reasoning" });
  const forkOffset = bytes, forkOrdinal = ordinal;
  const line = "src/engine.ts:42: output = await execute(request) // 完整工具输出 🐍\nPASS tests/replay.test.ts (17 ms)\n";
  const repeated = line.repeat(120);
  let compacted = false;
  while (bytes < nominalMiB * mib) {
    if (!compacted && bytes >= nominalMiB * mib / 2) {
      row("compacted", { message: "synthetic checkpoint", window_number: 1, replacement_history: [], guardian_history: [] }); compacted = true;
    }
    let output = repeated;
    if (profile === "mixed") {
      const random = Buffer.allocUnsafe(8192);
      for (let i = 0; i < random.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; random[i] = seed & 255; }
      const opaque = random.toString("base64");
      output = repeated.slice(0, opaque.length) + opaque;
    }
    row("response_item", { type: "function_call_output", call_id: `command-${ordinal}`, output });
  }
  closeSync(fd);
  writeFileSync(join(folder, `rollout-2026-11-30T00-00-01-${child}.jsonl`), JSON.stringify({ timestamp: "2026-11-30T00:00:01Z", type: "session_meta", payload: { id: child, history_mode: "paginated", history_base: { thread_id: parent, end_byte_offset: forkOffset, end_ordinal_exclusive: forkOrdinal } } }) + "\n");
  writeFileSync(join(dir, "last-thread-id"), child + "\n");
  writeFileSync(join(dir, "check-runs.jsonl"), '{"id":17,"head_sha":"synthetic-head"}\n');
  writeFileSync(join(dir, "sessions/.github-deliveries.json"), '["synthetic-delivery"]\n');
  writeFileSync(join(dir, "sessions/.github-published-head"), "synthetic-head\n");
  return path;
}
function advance(path: string, iteration: number) {
  appendFileSync(path, JSON.stringify({ timestamp: "2026-11-30T00:00:02Z", type: "response_item", payload: { type: "function_call_output", call_id: `update-${iteration}`, output: `incremental update ${iteration}: 保留全部历史\n` } }) + "\n");
}
async function setup(name: string, encrypted: boolean) {
  const dir = join(scratch, name), remote = join(dir, "remote.git");
  mkdirSync(dir);
  await command(["git", "init", "--bare", "--quiet", remote]);
  for (const [key, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"], ["gc.auto", "0"], ["receive.autogc", "false"]]) await git(remote, "config", key, value);
  const env = { ...baseEnv, RUNNER_TEMP: dir, SESSION_GIT_REMOTE: pathToFileURL(remote).href, SESSION_GIT_DIR: join(dir, "writer.git"), ENCRYPT_SNAPSHOTS: String(encrypted) };
  return { dir, remote, env, state: join(dir, "state.json"), archive: join(dir, "snapshot.bin") };
}
async function reachable(dir: string) {
  const list = (await git(dir, "rev-list", "--objects", "--all")).out.split("\n").filter(Boolean).map(line => line.split(" ")[0]).join("\n") + "\n";
  const types = (await command(["git", "-C", dir, "cat-file", "--batch-check=%(objecttype) %(objectsize)"], baseEnv, list)).out.trim().split("\n");
  return { commits: types.filter(row => row.startsWith("commit ")).length, objects: types.length, bytes: types.reduce((sum, row) => sum + Number(row.split(" ")[1]), 0) };
}

try {
  const measurements = [];
  for (const profile of profiles) for (const size of sizes) for (const encrypted of [false, true]) {
    console.error(`Measuring ${profile}, ${size} MiB, encrypted=${encrypted}`);
    const f = await setup(`latency-${profile}-${size}-${encrypted}`, encrypted), source = join(f.dir, "source"), rollout = dataset(source, size, profile);
    await script("session-git", ["load", "target", f.archive, f.state], f.env);
    const samples = [];
    for (let i = 0; i < repeats; i++) {
      advance(rollout, i);
      const pack = await script("snapshot", ["save", f.archive, source], f.env), archiveBytes = statSync(f.archive).size;
      const save = await script("session-git", ["save", "target", f.archive, f.state], f.env);
      const restored = join(f.dir, `restored-${i}`), archive = join(f.dir, `restore-${i}.bin`), cache = join(f.dir, `reader-${i}.git`);
      const fetch = await script("session-git", ["load", "target", archive, join(f.dir, `reader-${i}.json`)], { ...f.env, SESSION_GIT_DIR: cache });
      const unpack = await script("snapshot", ["load", archive, restored], f.env);
      sameBytes(source, restored);
      samples.push({ sessionBytes: fileBytes(source), archiveBytes, packMs: round(pack.ms), gitSaveMs: round(save.ms), gitLoadMs: round(fetch.ms), unpackMs: round(unpack.ms), saveMs: round(pack.ms + save.ms), restoreMs: round(fetch.ms + unpack.ms), coldObjectsBytes: fileBytes(join(cache, "objects")) });
      rmSync(restored, { recursive: true }); rmSync(cache, { recursive: true });
    }
    measurements.push({ profile, nominalMiB: size, encrypted, byteExact: true, medianMs: Object.fromEntries(["packMs", "gitSaveMs", "gitLoadMs", "unpackMs", "saveMs", "restoreMs"].map(key => [key, stats(samples.map(s => s[key as keyof typeof s] as number)).median])), samples });
    rmSync(f.dir, { recursive: true });
  }

  const history = [];
  for (const encrypted of [false, true]) {
    console.error(`Measuring ${updates} replacements, mixed 10 MiB, encrypted=${encrypted}`);
    const f = await setup(`history-${encrypted}`, encrypted), source = join(f.dir, "source"), rollout = dataset(source, 10, "mixed");
    await script("session-git", ["load", "target", f.archive, f.state], f.env);
    const saves = [];
    for (let i = 0; i < updates; i++) {
      advance(rollout, i);
      await script("snapshot", ["save", f.archive, source], f.env);
      const saved = await script("session-git", ["save", "target", f.archive, f.state], f.env);
      saves.push({ iteration: i + 1, gitSaveMs: round(saved.ms), archiveBytes: statSync(f.archive).size, objectFilesBytes: fileBytes(join(f.remote, "objects")) });
    }
    const live = await reachable(f.remote), beforeGcBytes = fileBytes(join(f.remote, "objects"));
    await git(f.remote, "reflog", "expire", "--expire=now", "--all");
    const gc = await git(f.remote, "gc", "--prune=now");
    history.push({ encrypted, nominalMiB: 10, updates, live, beforeGcBytes, afterGcBytes: fileBytes(join(f.remote, "objects")), gcMs: round(gc.ms), saves });
    rmSync(f.dir, { recursive: true });
  }

  console.error("Measuring cold target fetch with an unrelated large session");
  const f = await setup("isolation", true), archiveSizes: Record<string, number> = {};
  for (const [key, size] of [["small", 1], ["large", 100]] as const) {
    const source = join(f.dir, key); dataset(source, size, "mixed");
    await script("session-git", ["load", key, f.archive, f.state], f.env);
    await script("snapshot", ["save", f.archive, source], f.env);
    archiveSizes[key] = statSync(f.archive).size;
    await script("session-git", ["save", key, f.archive, f.state], f.env);
  }
  const cache = join(f.dir, "cold.git"), fetched = await script("session-git", ["load", "small", f.archive, f.state], { ...f.env, SESSION_GIT_DIR: cache });
  const coldObjectsBytes = fileBytes(join(cache, "objects"));
  const isolation = { ...archiveSizes, gitLoadMs: round(fetched.ms), coldObjectsBytes, excludesUnrelatedBlob: coldObjectsBytes < archiveSizes.large };
  if (!isolation.excludesUnrelatedBlob) throw new Error("Cold fetch unexpectedly downloaded the unrelated large session");
  console.log(JSON.stringify({ environment: { os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, bun: Bun.version, git: (await command(["git", "--version"])).out.trim() }, gitCompression: gitCompression ?? "store default", repeats, measurements, history, isolation, limitations: "Local file:// Git transport and loopback key broker; filesystem caches are warm, reader Git object caches are fresh. Explicit compression overrides initialize client configuration outside the timer and clear its objects before use; the local server retains its own settings. No GitHub network, artifact service or server GC timing is measured. Synthetic compression ratios are not production estimates." }, null, 2));
} finally {
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}
