// Session archives are opaque bytes: snapshot.ts owns compression and encryption.
// Each publication replaces a parentless tree with a compare-and-swap lease.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REF = "refs/heads/agent-sessions", MARKER = "session-store-version";
const FORMAT = Buffer.from("code-review-session-store-v1\n"), CHUNK_BYTES = 32 * 1024 * 1024, ATTEMPTS = 8;
const [command, session, archiveOrSnapshot, statePath] = process.argv.slice(2);
if (!["load", "save", "verify"].includes(command) || !session || !archiveOrSnapshot || (command !== "verify" && !statePath))
  throw new Error("Usage: session-git.sh load|save <session-key> <archive> <state> | verify <session-key> <snapshot>");
if (!process.env.MODEL_NAME) throw new Error("MODEL_NAME is required for session storage");
const remote = process.env.SESSION_GIT_REMOTE || `${process.env.GITHUB_SERVER_URL || "https://github.com"}/${process.env.GITHUB_REPOSITORY || ""}.git`;
if (!process.env.SESSION_GIT_REMOTE && !process.env.GITHUB_REPOSITORY) throw new Error("GITHUB_REPOSITORY is required for session storage");
// An absent job token must not make gh fall back to the review App's saved login.
if ((!process.env.SESSION_GIT_REMOTE || /^https?:\/\//.test(remote)) && !process.env.GH_TOKEN?.trim()) throw new Error("GH_TOKEN is required for session storage over HTTPS");
const gitDir = resolve(process.env.SESSION_GIT_DIR || join(process.env.RUNNER_TEMP!, "session-git"));
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const key = sha256(`${process.env.MODEL_NAME}\0${session}`), source = sha256(remote);
const oid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
Object.assign(env, {
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "github-actions[bot]", GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  GIT_COMMITTER_NAME: "github-actions[bot]", GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
});
const gitArgs = ["--git-dir", gitDir, "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
class GitFailure extends Error {}
async function run(args: string[], input?: Uint8Array) {
  const proc = Bun.spawn(["git", ...gitArgs, ...args], { env, stdin: input || "ignore", stdout: "pipe", stderr: "pipe" });
  const [status, bytes, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text()]);
  return { status, bytes: Buffer.from(bytes), stderr };
}
async function bytes(args: string[], input?: Uint8Array) {
  const result = await run(args, input);
  if (result.status) throw new GitFailure(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.bytes;
}
async function text(args: string[], input?: Uint8Array) { return (await bytes(args, input)).toString().trim(); }
async function blob(data: Uint8Array) { return text(["hash-object", "-w", "--stdin"], data); }

if (existsSync(gitDir) && (!lstatSync(gitDir).isDirectory() || lstatSync(gitDir).isSymbolicLink())) throw new Error("SESSION_GIT_DIR must be a private directory");
mkdirSync(gitDir, { recursive: true, mode: 0o700 });
if (!existsSync(join(gitDir, "config"))) {
  if (readdirSync(gitDir).length) throw new Error("Refusing to initialize a nonempty session Git directory");
  await bytes(["init", "--bare", "--object-format=sha1", gitDir]);
  for (const [name, value] of Object.entries({
    "sessionStore.version": "1", "core.repositoryformatversion": "1", "gc.auto": "0", "maintenance.auto": "false",
    // snapshot.ts already compressed the archive; ciphertext cannot compress again.
    "core.compression": "0", "pack.compression": "0",
    "core.logAllRefUpdates": "false", "remote.origin.url": remote, "remote.origin.promisor": "true",
    "remote.origin.partialclonefilter": "blob:none", "extensions.partialClone": "origin",
  })) await bytes(["config", "--local", name, value]);
} else if (await text(["config", "--local", "--get", "sessionStore.version"]) !== "1" || await text(["config", "--local", "--get", "remote.origin.url"]) !== remote) {
  throw new Error("The session Git directory belongs to another store");
}
const markerOid = await blob(FORMAT);
type Entry = { mode: string; type: string; oid: string; name: string };
type Head = { head: string | null; entries: Entry[]; snapshot: string | null };
async function entries(tree: string): Promise<Entry[]> {
  return (await bytes(["ls-tree", "-z", tree])).toString().split("\0").filter(Boolean).map(row => {
    const match = /^(\d+) (blob|tree) ([0-9a-f]{40})\t([^\0]+)$/.exec(row);
    if (!match) throw new Error("Invalid session tree entry");
    return { mode: match[1], type: match[2], oid: match[3], name: match[4] };
  });
}
async function remoteHead(): Promise<string | null> {
  const result = await run(["ls-remote", "--exit-code", "--refs", "origin", REF]);
  if (result.status === 2) return null;
  if (result.status) throw new Error(`Cannot read the session branch: ${result.stderr.trim()}`);
  const lines = result.bytes.toString().trim().split("\n"), [head, ref] = lines[0].split("\t");
  if (lines.length !== 1 || !oid(head) || ref !== REF) throw new Error("Invalid session branch response");
  return head;
}
async function current(): Promise<Head> {
  // A concurrent replacement may retire the advertised commit during the fetch.
  let observed = false;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const head = await remoteHead();
    if (!head) {
      if (observed) throw new Error("The session branch disappeared while reading");
      return { head: null, entries: [], snapshot: null };
    }
    observed = true;
    const fetched = await run(["fetch", "--filter=blob:none", "--depth=1", "--no-tags", "--no-write-fetch-head", "origin", head]);
    if (fetched.status) {
      if (await remoteHead() !== head) continue;
      throw new Error(`Cannot fetch the session branch: ${fetched.stderr.trim()}`);
    }
    const header = (await text(["cat-file", "commit", head])).split("\n\n", 1)[0];
    const tree = await entries(head), marker = tree.find(entry => entry.name === MARKER);
    if (/^parent /m.test(header) || !marker || marker.mode !== "100644" || marker.type !== "blob" || marker.oid !== markerOid
      || tree.some(entry => entry.name !== MARKER && (entry.mode !== "040000" || entry.type !== "tree" || !/^[0-9a-f]{64}$/.test(entry.name))))
      throw new Error("Refusing to use an agent-sessions branch that is not a session store");
    return { head, entries: tree, snapshot: tree.find(entry => entry.name === key)?.oid || null };
  }
  throw new Error("The session branch changed too often to read");
}
async function tree(items: Entry[]) {
  return text(["mktree", "-z"], Buffer.from(items.map(entry => `${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}\0`).join("")));
}
function output(value: Record<string, string>) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(value).map(([name, content]) => `${name}=${content}\n`).join(""));
}
function writeState(snapshot: string | null) {
  const path = resolve(statePath), temporary = `${path}.${randomUUID()}`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, source, key, snapshot }) + "\n", { mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
const chunkName = (index: number) => String(index).padStart(6, "0");

if (command === "load") {
  const archive = resolve(archiveOrSnapshot);
  rmSync(statePath, { force: true });
  rmSync(archive, { force: true });
  let selected = false;
  for (let attempt = 0; ; attempt++) {
    const found = await current();
    if (!found.snapshot) {
      if (selected) throw new Error("The selected session snapshot disappeared while reading");
      writeState(null);
      output({ found: "false", snapshot: "" });
      break;
    }
    selected = true;
    const temporary = `${archive}.${randomUUID()}`;
    let fd: number | undefined;
    try {
      const items = await entries(found.snapshot), manifestEntry = items.find(entry => entry.name === "manifest.json");
      if (!manifestEntry || manifestEntry.mode !== "100644" || manifestEntry.type !== "blob") throw new Error("Session manifest is missing");
      const manifest = JSON.parse((await bytes(["cat-file", "blob", manifestEntry.oid])).toString());
      if (manifest.version !== 1 || !Number.isSafeInteger(manifest.size) || manifest.size <= 0
        || !/^[0-9a-f]{64}$/.test(manifest.sha256) || !Number.isSafeInteger(manifest.chunks)
        || manifest.chunks !== Math.ceil(manifest.size / CHUNK_BYTES) || manifest.chunks > 1_000_000
        || items.length !== manifest.chunks + 1) throw new Error("Invalid session manifest");
      mkdirSync(dirname(archive), { recursive: true });
      fd = openSync(temporary, "wx", 0o600);
      const hash = createHash("sha256");
      for (let index = 0; index < manifest.chunks; index++) {
        const chunk = items.find(entry => entry.name === chunkName(index));
        if (!chunk || chunk.mode !== "100644" || chunk.type !== "blob") throw new Error("Session chunk is missing");
        const data = await bytes(["cat-file", "blob", chunk.oid]);
        if (data.length !== Math.min(CHUNK_BYTES, manifest.size - index * CHUNK_BYTES)) throw new Error("Session chunk has the wrong size");
        hash.update(data);
        for (let written = 0; written < data.length;) {
          const count = writeSync(fd, data, written, data.length - written);
          if (!count) throw new Error("Could not write the restored session archive");
          written += count;
        }
      }
      if (hash.digest("hex") !== manifest.sha256) throw new Error("Session archive checksum failed");
      closeSync(fd); fd = undefined;
      renameSync(temporary, archive);
      writeState(found.snapshot);
      output({ found: "true", snapshot: found.snapshot });
      console.log(`Restored ${manifest.size} session archive bytes from Git.`);
      break;
    } catch (error) {
      // A root replacement can make lazy blobs unavailable after server GC. Retry
      // the whole archive at the new ref, never combine chunks from two snapshots.
      if (!(error instanceof GitFailure) || attempt + 1 === ATTEMPTS || await remoteHead() === found.head) throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(temporary, { force: true });
    }
  }
} else if (command === "verify") {
  if (!oid(archiveOrSnapshot) || (await current()).snapshot !== archiveOrSnapshot) throw new Error("The saved session snapshot is no longer available");
} else {
  // A missing lease must never turn a failed restore into an unconditional save.
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  if (state.version !== 1 || state.source !== source || state.key !== key || (state.snapshot !== null && !oid(state.snapshot))) throw new Error("Invalid session restore lease");
  const fd = openSync(archiveOrSnapshot, "r"), items: Entry[] = [], hash = createHash("sha256");
  let size = 0;
  try {
    const initialSize = fstatSync(fd).size;
    if (initialSize <= 0 || Math.ceil(initialSize / CHUNK_BYTES) > 1_000_000) throw new Error("Invalid session archive size");
    const buffer = Buffer.allocUnsafe(Math.min(initialSize, CHUNK_BYTES));
    for (let index = 0; size < initialSize; index++) {
      const length = Math.min(buffer.length, initialSize - size);
      let read = 0;
      while (read < length) {
        const count = readSync(fd, buffer, read, length - read, null);
        if (!count) throw new Error("Session archive changed while saving");
        read += count;
      }
      const data = buffer.subarray(0, length);
      hash.update(data); size += length;
      items.push({ mode: "100644", type: "blob", oid: await blob(data), name: chunkName(index) });
    }
    if (fstatSync(fd).size !== initialSize) throw new Error("Session archive changed while saving");
  } finally { closeSync(fd); }
  const manifest = { version: 1, size, sha256: hash.digest("hex"), chunks: items.length };
  items.push({ mode: "100644", type: "blob", oid: await blob(Buffer.from(JSON.stringify(manifest) + "\n")), name: "manifest.json" });
  const snapshot = await tree(items);
  let saved = false, observed = false;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = await current();
    if (observed && !before.head) throw new Error("The session branch disappeared while saving");
    observed ||= !!before.head;
    // Also reconciles a previous attempt that committed but lost its reply.
    if (before.snapshot === snapshot) { saved = true; break; }
    if (before.snapshot !== state.snapshot) throw new Error("The session changed since restore; refusing to overwrite concurrent progress");
    const entries = before.entries.filter(entry => entry.name !== key && entry.name !== MARKER);
    entries.push({ mode: "100644", type: "blob", oid: markerOid, name: MARKER }, { mode: "040000", type: "tree", oid: snapshot, name: key });
    const commit = await text(["commit-tree", await tree(entries)], Buffer.from("Update session snapshots [skip ci]\n"));
    const pushed = await run(["push", "--porcelain", `--force-with-lease=${REF}:${before.head || ""}`, "origin", `${commit}:${REF}`]);
    const after = await current();
    if (observed && !after.head) throw new Error("The session branch disappeared while saving");
    if (after.snapshot === snapshot) { saved = true; break; }
    if (after.snapshot !== state.snapshot) throw new Error("The session changed while saving; refusing to overwrite concurrent progress");
    if (after.head === before.head) throw new Error(`Could not publish the session snapshot: ${pushed.stderr.trim() || "remote state did not advance"}`);
    await Bun.sleep(5 + Math.random() * (20 + attempt * 10));
  }
  if (!saved) throw new Error("The session branch changed too often to save");
  writeState(snapshot);
  output({ snapshot });
  console.log(`Saved ${size} session archive bytes to Git in ${manifest.chunks} chunk(s).`);
}
