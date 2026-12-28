// Invoked from the private staging directory by session-ref.sh.
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sealTree } from "./session-ref-crypto";
import { fetchSnapshotKey } from "./snapshot-crypto";

const LF = 10, target = 4 * 1024 * 1024, limit = 16 * 1024 * 1024;
const ordinal = (index: number) => String(index).padStart(8, "0");
type PreviousSize = (prefix: string, index: number) => number | undefined;

// Zero means the buffer ends before we can decide where to cut.
function chunkSize(data: Buffer, eof: boolean, jsonl: boolean, part: number, previous?: number): number {
  if (jsonl) {
    if (!part) {
      // Keep a previous cut only at a line break. A partial final line may have grown.
      if (previous && previous <= target && data[previous - 1] === LF) return previous;
      if (data.length <= target) return eof ? data.length : 0;
      const last = data.lastIndexOf(LF, target - 1);
      if (last !== -1) return last + 1;
    }
    // A long line gets its own chunk, including its final fragment after a hard split.
    const first = data.indexOf(LF);
    if (first !== -1 && first < limit) return first + 1;
  }
  return data.length > limit ? limit : eof ? data.length : 0;
}

function captureFile(tree: string, path: string, previousSize: PreviousSize, buffer: Buffer) {
  const prefix = "chunks/" + createHash("sha256").update(path).digest("hex");
  const hash = createHash("sha256"), jsonl = path.endsWith(".jsonl");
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
        // The parent only suggests boundaries. Always hash and store the current bytes.
        const length: number = chunkSize(data, eof, jsonl, part, previousSize(prefix, index));
        if (!length) break;
        const bytes = data.subarray(0, length);
        // Keep the old split suffixes so a long record never renumbers the records after it.
        const more = length === limit && data.length > limit && (!jsonl || bytes[length - 1] !== LF);
        const name = ordinal(index) + (part || more ? "-" + ordinal(part) : "");
        writeFileSync(join(tree, prefix, name), bytes);
        hash.update(bytes);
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
  const files = paths.map(path => captureFile(tree, path, previousSize, buffer));
  writeFileSync(join(tree, "manifest.json"), JSON.stringify({ version: 2, model: process.env.MODEL_NAME, files }) + "\n");
  return tree;
}

const [encryption, context, previous, previousHash] = process.argv.slice(2);
if (encryption === "true") {
  await sealTree(older => buildTree("plain", (prefix, index) => older.get(prefix + "/" + ordinal(index))?.size), "tree", context, await fetchSnapshotKey(), previous, previousHash);
} else if (encryption === "false") {
  // Legacy trees can have one entry per line. Retain only sizes, not the listing or a copy of every path.
  const sizes = new Map<string, number[]>();
  if (existsSync("previous")) {
    for await (const line of createInterface({ input: createReadStream("previous") })) {
      const entry = /^100644 blob [a-f0-9]+ +(\d+)\t(chunks\/[a-f0-9]{64})\/(\d{6,8})$/.exec(line);
      if (!entry) continue;
      const [, size, prefix, index] = entry;
      if (!sizes.has(prefix)) sizes.set(prefix, []);
      sizes.get(prefix)![Number(index)] = Number(size);
    }
  }
  buildTree("tree", (prefix, index) => sizes.get(prefix)?.[index]);
} else throw new Error("encrypt-snapshots must be true or false");
