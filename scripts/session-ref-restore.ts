// Invoked in the private staging directory by session-ref.sh.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateFiles } from "./session-ref-crypto";
import { decodeFrame, maxFrame, sessionJsonl } from "./session-ref-format";

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
if (![1, 2, 4].includes(manifest?.version)) throw new Error("Unsupported session snapshot manifest");
// Match Git's tree order, not manifest order.
const files = validateFiles(manifest.files).map(file => ({ ...file, id: createHash("sha256").update(file.path).digest("hex") }));
files.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// A pipe read can end inside a header or contain many complete blobs. Keep only the unconsumed bytes.
const buffer = Buffer.allocUnsafe(manifest.version === 4 ? maxFrame : 256 * 1024);
let start = 0, end = 0, eof = false;
function peek(min = 1) {
  if (!eof && end - start < min) {
    buffer.copyWithin(0, start, end);
    end -= start; start = 0;
    while (end < min) {
      const n = readSync(0, buffer, end, buffer.length - end, null);
      if (!n) { eof = true; break; }
      end += n;
    }
  }
  return buffer.subarray(start, end);
}

function nextChunk() {
  // Include the raw length suffix of split v4 chunks and a 64-bit byte count.
  const header = peek(160).subarray(0, 160);
  if (!header.length) return;
  const lf = header.indexOf(10);
  // Early snapshots copied metadata files with their executable bit. Only restore the bytes.
  const match = lf >= 0 && /^100(?:644|755) (chunks\/([0-9a-f]{64})\/[0-9]{6,8}(?:-[0-9]{8})?(?:\.([1-9][0-9]{0,7})\.zst)?) blob ([0-9]+)$/.exec(header.toString("utf8", 0, lf));
  if (!match || !Number.isSafeInteger(Number(match[4]))) throw new Error("Invalid session snapshot chunk");
  start += lf + 1;
  return { path: match[1], id: match[2], raw: Number(match[3] ?? 0), size: Number(match[4]) };
}

const prefixes: [string, string][] = [];
let chunk = nextChunk();
for (const file of files) {
  const path = join("restore", file.path);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx", 0o600), hash = createHash("sha256");
  const compressed = manifest.version === 4 && sessionJsonl(file.path);
  let size = 0;
  try {
    while (chunk?.id === file.id) {
      if (compressed !== !!chunk.raw || (compressed && (!chunk.size || chunk.size > maxFrame))) throw new Error("Invalid session snapshot encoding");
      size += chunk.raw || chunk.size;
      if (size > file.size) throw new Error("Session snapshot size mismatch");
      for (let left = chunk.size; left;) {
        const bytes = peek(compressed ? left : 1).subarray(0, left);
        if (!bytes.length || (compressed && bytes.length < left)) throw new Error("Truncated session snapshot chunk");
        const plain = compressed ? decodeFrame(bytes, chunk.raw) : bytes;
        for (let offset = 0; offset < plain.length;) {
          const n = writeSync(fd, plain, offset);
          if (!n) throw new Error("Could not write the restored session");
          offset += n;
        }
        hash.update(plain);
        start += bytes.length; left -= bytes.length;
      }
      // Copying the running file hash avoids a second pass over the decompressed bytes.
      // Bound the optional index even when a v4 snapshot inherited thousands of tiny legacy chunks.
      if (compressed && process.env.GIT_OBJECT_DIRECTORY && prefixes.length < 65_536) prefixes.push([chunk.path, hash.copy().digest("hex")]);
      // Git appends one LF after each blob, even if its contents already end in LF.
      if (peek()[0] !== 10) throw new Error("Missing session snapshot chunk terminator");
      start++;
      chunk = nextChunk();
    }
  } finally { closeSync(fd); }
  if (size !== file.size || hash.digest("hex") !== file.sha256) throw new Error("Session snapshot file digest mismatch");
}
if (chunk) throw new Error("Unexpected session snapshot chunks");
if (prefixes.length) {
  try {
    writeFileSync("prefixes.tmp", JSON.stringify(prefixes));
    renameSync("prefixes.tmp", "prefixes");
  } catch { /* A failed cache write must not discard the verified session or publish a partial index. */ }
}
