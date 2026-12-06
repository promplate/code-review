// The Git encoding is private to the action. Codex only receives restored session files.
// seal <plain-tree> <encrypted-tree> <session-hash> [<previous-encrypted-tree>]
// open <encrypted-tree> <session-dir> <session-hash>
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { fetchSnapshotKey, openSnapshotBytes, sealSnapshotBytes } from "./snapshot-crypto";

type FileEntry = { path: string; size: number; sha256: string };
type Snapshot = { version: 2; model?: string; files: FileEntry[] };
type Block = { path: string; object: string; size: number; sha256: string };
type Manifest = { version: 1; snapshot: Snapshot; blocks: Block[] };
const maxBlob = 100 * 1024 * 1024;
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const objectName = /^[0-9a-f]{64}\.bin$/;
const blockPath = /^chunks\/[0-9a-f]{64}\/[0-9]{6,8}(?:-[0-9]{8})?$/;

function aad(context: string, name: string) {
  if (!isDigest(context)) throw new Error("Invalid session identity for encryption");
  return Buffer.from(`code-review-session-ref-v3\0${context}\0${name}`);
}

function regular(path: string) {
  if (!lstatSync(path).isFile()) throw new Error("Session snapshot objects must be regular files");
  return readFileSync(path);
}

function validSnapshot(value: Snapshot) {
  if (value?.version !== 2 || !Array.isArray(value.files) || !value.files.length) throw new Error("Unsupported session snapshot manifest");
  const paths = new Set<string>();
  for (const file of value.files) {
    if (!file || typeof file.path !== "string" || file.path.includes("\0") ||
      !(file.path.startsWith("sessions/") || file.path === "last-thread-id" || file.path === "check-runs.jsonl") ||
      file.path.split("/").some(part => !part || part === "." || part === "..") || paths.has(file.path) ||
      !isSize(file.size) || !isDigest(file.sha256)) throw new Error("Malformed or unsafe session snapshot file");
    paths.add(file.path);
  }
  return value;
}

async function readManifest(tree: string, context: string, key: CryptoKey) {
  if (JSON.parse(regular(join(tree, "manifest.json")).toString()).version !== 3) throw new Error("Unsupported encrypted session snapshot");
  let bytes: Buffer;
  try {
    bytes = gunzipSync(await openSnapshotBytes(regular(join(tree, "manifest.bin")), key, aad(context, "manifest")));
  } catch { throw new Error("The session manifest could not be decrypted or its repository key or session identity changed"); }
  const manifest = JSON.parse(bytes.toString()) as Manifest;
  if (manifest?.version !== 1 || !Array.isArray(manifest.blocks)) throw new Error("Unsupported encrypted session manifest");
  validSnapshot(manifest.snapshot);
  const prefixes = new Set(manifest.snapshot.files.map(file => `chunks/${digest(file.path)}/`));
  const paths = new Set<string>();
  for (const block of manifest.blocks) {
    if (!block || typeof block.path !== "string" || !blockPath.test(block.path) ||
      !prefixes.has(block.path.slice(0, block.path.lastIndexOf("/") + 1)) || paths.has(block.path) ||
      typeof block.object !== "string" || !objectName.test(block.object) ||
      !isSize(block.size) || block.size > maxBlob || !isDigest(block.sha256)) throw new Error("Malformed encrypted session block");
    paths.add(block.path);
  }
  return { bytes, manifest };
}

function readCipher(tree: string, object: string) {
  if (!lstatSync(join(tree, "chunks")).isDirectory()) throw new Error("Invalid encrypted session object directory");
  const bytes = regular(join(tree, "chunks", object));
  if (bytes.length > maxBlob || digest(bytes) + ".bin" !== object) throw new Error("Corrupt encrypted session block");
  return bytes;
}

async function output(directory: string, build: (staging: string) => Promise<void>) {
  if (existsSync(directory) && (!lstatSync(directory).isDirectory() || readdirSync(directory).length)) {
    throw new Error("The session output directory must be empty");
  }
  mkdirSync(dirname(directory), { recursive: true });
  const staging = mkdtempSync(join(dirname(directory), ".session-ref-"));
  try {
    await build(staging);
    if (existsSync(directory)) rmdirSync(directory);
    renameSync(staging, directory);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

export async function sealTree(source: string, destination: string, context: string, key: CryptoKey, previous?: string) {
  const snapshot = validSnapshot(JSON.parse(regular(join(source, "manifest.json")).toString()));
  const base = previous ? await readManifest(previous, context, key) : undefined;
  const older = new Map(base?.manifest.blocks.map(block => [block.path, block]) ?? []);
  await output(destination, async staging => {
    const blocks: Block[] = [];
    mkdirSync(join(staging, "chunks"));
    for (const file of snapshot.files) {
      const prefix = `chunks/${digest(file.path)}`, directory = join(source, prefix);
      if (existsSync(directory) && !lstatSync(directory).isDirectory()) throw new Error("Invalid session chunk directory");
      const names = existsSync(directory) ? readdirSync(directory).sort() : [];
      const hash = createHash("sha256");
      let size = 0;
      for (const name of names) {
        const path = `${prefix}/${name}`;
        if (!blockPath.test(path)) throw new Error("Invalid session chunk name");
        const plain = regular(join(source, path));
        if (plain.length > maxBlob) throw new Error("Session chunks must be split before encryption");
        hash.update(plain); size += plain.length;
        const sha256 = digest(plain), old = older.get(path);
        let cipher: Buffer;
        if (old?.size === plain.length && old.sha256 === sha256) {
          // Reuse the original ciphertext; never reuse its nonce for a new encryption operation.
          cipher = readCipher(previous!, old.object);
        } else {
          cipher = await sealSnapshotBytes(gzipSync(plain), key, aad(context, path));
        }
        if (cipher.length > maxBlob) throw new Error("Encrypted session chunks must fit GitHub's blob limit");
        const object = digest(cipher) + ".bin";
        writeFileSync(join(staging, "chunks", object), cipher, { mode: 0o600 });
        blocks.push({ path, object, size: plain.length, sha256 });
      }
      if (size !== file.size || hash.digest("hex") !== file.sha256) throw new Error("The session changed while preparing its encrypted snapshot");
    }
    const bytes = Buffer.from(JSON.stringify({ version: 1, snapshot, blocks } satisfies Manifest));
    if (base?.bytes.equals(bytes)) {
      copyFileSync(join(previous!, "manifest.bin"), join(staging, "manifest.bin"));
    } else {
      const sealed = await sealSnapshotBytes(gzipSync(bytes), key, aad(context, "manifest"));
      if (sealed.length > maxBlob) throw new Error("Encrypted session manifest exceeds GitHub's blob limit");
      writeFileSync(join(staging, "manifest.bin"), sealed, { mode: 0o600 });
    }
    writeFileSync(join(staging, "manifest.json"), '{"version":3}\n');
  });
}

export async function openTree(source: string, destination: string, context: string, key: CryptoKey) {
  const { manifest } = await readManifest(source, context, key);
  const byFile = new Map<string, Block[]>();
  for (const block of manifest.blocks) {
    const prefix = block.path.slice(0, block.path.lastIndexOf("/") + 1);
    if (!byFile.has(prefix)) byFile.set(prefix, []);
    byFile.get(prefix)!.push(block);
  }
  await output(destination, async staging => {
    for (const file of manifest.snapshot.files) {
      const prefix = `chunks/${digest(file.path)}/`;
      const blocks = (byFile.get(prefix) ?? []).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      const target = join(staging, file.path);
      mkdirSync(dirname(target), { recursive: true });
      const writer = openSync(target, "wx", 0o600);
      const hash = createHash("sha256");
      let size = 0;
      try {
        for (const block of blocks) {
          let plain: Buffer;
          try {
            plain = gunzipSync(await openSnapshotBytes(readCipher(source, block.object), key, aad(context, block.path)), { maxOutputLength: block.size + 1 });
          } catch { throw new Error("A session block could not be decrypted or is corrupt"); }
          if (plain.length !== block.size || digest(plain) !== block.sha256) throw new Error("Session block digest mismatch");
          hash.update(plain); size += plain.length;
          let offset = 0;
          while (offset < plain.length) {
            const written = writeSync(writer, plain, offset);
            if (!written) throw new Error("Could not write the restored session");
            offset += written;
          }
        }
      } finally { closeSync(writer); }
      if (size !== file.size || hash.digest("hex") !== file.sha256) throw new Error("Session snapshot file digest mismatch");
    }
  });
}

if (import.meta.main) {
  const [command, source, destination, context, previous] = process.argv.slice(2);
  if (!source || !destination || !context || !["seal", "open"].includes(command)) {
    throw new Error("Usage: session-ref-crypto.ts seal <plain-tree> <encrypted-tree> <session-hash> [<previous-tree>] | open <encrypted-tree> <session-dir> <session-hash>");
  }
  const key = await fetchSnapshotKey();
  if (command === "seal") await sealTree(source, destination, context, key, previous);
  else await openTree(source, destination, context, key);
}
