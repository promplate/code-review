// Invoked in the private staging directory by session-ref.sh.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateFiles } from "./session-ref-crypto";

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
if (manifest?.version !== 1 && manifest?.version !== 2) throw new Error("Unsupported session snapshot manifest");
// Both formats store numbered blobs under the path digest. Match Git's tree order, not manifest order.
const files = validateFiles(manifest.files).map(file => ({ ...file, id: createHash("sha256").update(file.path).digest("hex") }));
files.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// A pipe read can end inside a header or contain many complete blobs. Keep only the unconsumed bytes.
const buffer = Buffer.allocUnsafe(256 * 1024);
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
  // Even a split record's name and a 64-bit byte count fit in a 128-byte header.
  const header = peek(128).subarray(0, 128);
  if (!header.length) return;
  const lf = header.indexOf(10);
  // Early snapshots copied metadata files with their executable bit. Only restore the bytes.
  const match = lf >= 0 && /^100(?:644|755) chunks\/([0-9a-f]{64})\/[0-9]{6,8}(?:-[0-9]{8})? blob ([0-9]+)$/.exec(header.toString("utf8", 0, lf));
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error("Invalid session snapshot chunk");
  start += lf + 1;
  return { id: match[1], size: Number(match[2]) };
}

let chunk = nextChunk();
for (const file of files) {
  const path = join("restore", file.path);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx", 0o600), hash = createHash("sha256");
  let size = 0;
  try {
    while (chunk?.id === file.id) {
      size += chunk.size;
      if (size > file.size) throw new Error("Session snapshot size mismatch");
      for (let left = chunk.size; left;) {
        const bytes = peek().subarray(0, left);
        if (!bytes.length) throw new Error("Truncated session snapshot chunk");
        const n = writeSync(fd, bytes);
        if (!n) throw new Error("Could not write the restored session");
        hash.update(bytes.subarray(0, n));
        start += n; left -= n;
      }
      // Git appends one LF after each blob, even if its contents already end in LF.
      if (peek()[0] !== 10) throw new Error("Missing session snapshot chunk terminator");
      start++;
      chunk = nextChunk();
    }
  } finally { closeSync(fd); }
  if (size !== file.size || hash.digest("hex") !== file.sha256) throw new Error("Session snapshot file digest mismatch");
}
if (chunk) throw new Error("Unexpected session snapshot chunks");
