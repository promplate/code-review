// Invoked from the private staging directory by session-ref.sh.
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sealTree } from "./session-ref-crypto";
import { maxChunk as limit, MiB, sessionJsonl } from "./session-ref-format";
import { fetchSnapshotKey } from "./snapshot-crypto";

const LF = 10;
const ordinal = (index: number) => String(index).padStart(8, "0");
type PreviousSize = (prefix: string, index: number) => number | undefined;
const reusable = new Map<string, { oid: string; digest: string }>(), reused: string[] = [];

function restoredPrefixes(): Map<string, string> | undefined {
  const dir = process.env.GIT_OBJECT_DIRECTORY, digest = process.env.SESSION_REF_PREFIXES?.split("-")[1];
  if (!dir || !digest || !/^[a-f0-9]{64}$/.test(digest)) return;
  try {
    const path = join(dir, "..", "prefixes-" + digest);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > limit) return;
    const bytes = readFileSync(path);
    if (createHash("sha256").update(bytes).digest("hex") === digest) return new Map(JSON.parse(bytes.toString()));
  } catch { /* A missing cache only costs a fresh encoding. */ }
}

// Only inspect short Codex headers near new cuts. Unrecognized rows keep their ordinary LF boundaries.
function toolBoundary(data: Buffer, cut: number, target: number) {
  if (cut <= target / 2) return cut;
  function event(start: number, end: number) {
    const header = data.toString("utf8", start, Math.min(end, start + 768));
    const match = /"type":"response_item","payload":\{"type":"((?:function|custom_tool|local_shell|computer)_call(?:_output)?|tool_search_(?:call|output))".*?"call_id":"([^"\\]+)"/.exec(header);
    if (match) return { output: match[1].endsWith("_output"), id: match[2] };
  }
  const pending = new Set<string>();
  for (let i = 0, start = cut; i < 48 && start < data.length; i++) {
    const lf = data.indexOf(LF, start);
    const item = event(start, lf < 0 ? data.length : lf);
    if (item?.output) pending.add(item.id);
    if (lf < 0) break;
    start = lf + 1;
  }
  if (!pending.size) return cut;
  const moved: string[] = [];
  for (let i = 0, end = cut; i < 48 && end > target / 2; i++) {
    const start = data.lastIndexOf(LF, end - 2) + 1;
    if (start < target / 2) break;
    const item = event(start, end);
    if (item?.output) moved.push(item.id);
    else if (item && pending.has(item.id)) {
      cut = start;
      // Moving a call can take another parallel call's output across the new boundary.
      for (const id of moved) pending.add(id);
      moved.length = 0;
    }
    end = start;
  }
  return cut;
}

// Zero means the buffer ends before we can decide where to cut.
function chunkSize(data: Buffer, eof: boolean, jsonl: boolean, part: number, target: number, previous?: number): number {
  if (jsonl) {
    if (!part) {
      // Keep a previous cut only at a line break. A partial final line may have grown.
      if (previous && previous <= target && data[previous - 1] === LF) return previous;
      // A cut near the end of a partially consumed buffer can hide the very next tool output.
      if (!eof && data.length < 2 * target) return 0;
      if (data.length <= target) return data.length;
      const last = data.lastIndexOf(LF, target - 1);
      if (last !== -1) return toolBoundary(data, last + 1, target);
    }
    // A long line gets its own chunk, including its final fragment after a hard split.
    const first = data.indexOf(LF);
    if (first !== -1 && first < limit) return first + 1;
  }
  return data.length > limit ? limit : eof ? data.length : 0;
}

function captureFile(tree: string, path: string, previousSize: PreviousSize, buffer: Buffer, compress: boolean) {
  const prefix = "chunks/" + createHash("sha256").update(path).digest("hex");
  const hash = createHash("sha256"), jsonl = path.endsWith(".jsonl");
  const target = compress ? 8 * MiB : 4 * MiB;
  mkdirSync(join(tree, prefix), { recursive: true });
  // Let the filesystem resolve .. after symlinks exactly as it did when list_files checked this path.
  const fd = openSync(`${process.env.CODEX_HOME}/${path}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let size = 0, index = 0, part = 0, buffered = 0, eof = false;
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Expected a regular session file");
    while (!eof) {
      while (buffered < buffer.length) {
        const n = readSync(fd, buffer, buffered, buffer.length - buffered, null);
        if (!n) { eof = true; break; }
        buffered += n;
      }
      let offset = 0;
      while (offset < buffered) {
        const data = buffer.subarray(offset, buffered);
        // Coalescing even small check-runs.jsonl chunks can slow down server-side packing on fetch.
        const length = chunkSize(data, eof, jsonl, part, target, previousSize(prefix, index));
        if (!length) break;
        const bytes = data.subarray(0, length);
        // Keep the old split suffixes so a long record never renumbers the records after it.
        const more = length === limit && data.length > limit && (!jsonl || bytes[length - 1] !== LF);
        const name = ordinal(index) + (part || more ? "-" + ordinal(part) : "");
        hash.update(bytes);
        if (compress) {
          // The name fixes the raw length. Equal prefixes through this cut therefore end in the exact same chunk.
          const path = prefix + "/" + name + "." + length + ".zst", old = reusable.get(path);
          if (old && hash.copy().digest("hex") === old.digest) reused.push(`100644 ${old.oid}\t${path}\n`);
          else writeFileSync(join(tree, path), Bun.zstdCompressSync(bytes, { level: 3 }));
        } else writeFileSync(join(tree, prefix, name), bytes);
        offset += length; size += length;
        if (more) part++;
        else { part = 0; index++; }
      }
      buffer.copyWithin(0, offset, buffered);
      buffered -= offset;
    }
  } finally { closeSync(fd); }
  return { path, size, sha256: hash.digest("hex") };
}

function buildTree(tree: string, previousSize: PreviousSize) {
  // One byte of lookahead distinguishes an exact fit from a split record or file.
  const buffer = Buffer.allocUnsafe(limit + 1);
  const paths = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync("paths")).split("\0").filter(Boolean);
  // Count the whole snapshot. Encrypted v3 already compresses its own blocks before sealing.
  const large = encryption === "false" && paths.reduce((sum, path) => sum + lstatSync(process.env.CODEX_HOME + "/" + path).size, 0) >= 128 * MiB;
  const files = paths.map(path => captureFile(tree, path, previousSize, buffer, large && sessionJsonl(path)));
  writeFileSync(join(tree, "manifest.json"), JSON.stringify({ version: large ? 4 : 2, model: process.env.MODEL_NAME, files }) + "\n");
  return tree;
}

const [encryption, context, previous, previousHash] = process.argv.slice(2);
if (encryption === "true") {
  await sealTree(older => buildTree("plain", (prefix, index) => older.get(prefix + "/" + ordinal(index))?.size), "tree", context, await fetchSnapshotKey(), previous, previousHash);
} else if (encryption === "false") {
  // Legacy trees can have one entry per line. Retain only sizes, not the listing or a copy of every path.
  const sizes = new Map<string, number[]>();
  if (existsSync("previous")) {
    const prefixes = restoredPrefixes();
    for await (const line of createInterface({ input: createReadStream("previous") })) {
      const entry = /^100644 blob ([a-f0-9]+) +(\d+)\t((chunks\/[a-f0-9]{64})\/(\d{6,8})(-[0-9]{8})?(?:\.([1-9][0-9]{0,7})\.zst)?)$/.exec(line);
      if (!entry) continue;
      const [, oid, size, path, prefix, index, part, raw] = entry;
      // Only the selected Git parent supplies blob IDs. Split records can reuse blobs but don't suggest LF cuts.
      const digest = prefixes?.get(path);
      if (digest) reusable.set(path, { oid, digest });
      if (part) continue;
      if (!sizes.has(prefix)) sizes.set(prefix, []);
      sizes.get(prefix)![Number(index)] = Number(raw ?? size);
    }
  }
  buildTree("tree", (prefix, index) => sizes.get(prefix)?.[index]);
  if (reused.length) writeFileSync("reused", reused.join(""));
} else throw new Error("encrypt-snapshots must be true or false");
