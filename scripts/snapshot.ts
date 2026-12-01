// Session snapshots carry the conversation and tool output, and anyone who can read the repository's
// artifacts can download them. The broker derives the key from the repository alone, so changing the App,
// the provider or the model never strands an older snapshot.
// Usage: snapshot.ts save <archive> <dir> [path...]  |  snapshot.ts load <archive> <dir>
import { appendFileSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneSnapshotReasoning } from "./snapshot-reasoning";
import { fetchSnapshotKey as fetchKey, openSnapshotBytes, sealSnapshotBytes } from "./snapshot-crypto";

const [command, archive, dir, ...paths] = process.argv.slice(2);
const SESSION_PATHS = ["sessions", "last-thread-id", "check-runs.jsonl"];
// Each marker identifies a format, so a truncated or foreign file can never be mistaken for a session archive.
const encryptedMark = new TextEncoder().encode("CRSNP1\n"), plainMark = new TextEncoder().encode("CRSNP0\n");
const starts = (raw: Uint8Array, mark: Uint8Array) => mark.every((byte, index) => raw[index] === byte);

async function unpack(tar: Uint8Array) {
  mkdirSync(dir, { recursive: true });
  if (await Bun.spawn(["tar", "-C", dir, "-xzf", "-"], { stdin: tar, stderr: "inherit" }).exited) throw new Error("Could not unpack the session archive");
}

async function pack(paths: string[]) {
  let source = dir, staging: string | undefined;
  try {
    // Prune a private copy: a failed save must not change the running session.
    // Custom selections can contain forks outside sessions whose parent prefixes must survive.
    if (paths.includes("sessions") && paths.every(path => SESSION_PATHS.includes(path)) && lstatSync(join(dir, "sessions")).isDirectory()) {
      try {
        staging = mkdtempSync(join(tmpdir(), "review-snapshot-"));
        const directories: { path: string; atime: number; mtime: number }[] = [];
        for (const path of paths) cpSync(join(dir, path), join(staging, path), {
          recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
          filter(from, to) {
            const stat = lstatSync(from);
            if (stat.isDirectory()) {
              if (path !== "sessions") throw new Error("Archive additional directories directly");
              // cpSync copies the directory mode. A read-only staging directory can strand plaintext during cleanup.
              if ((stat.mode & 0o700) !== 0o700) throw new Error("Cannot clean up a protected directory copy");
              directories.push({ path: to, atime: stat.atimeMs / 1000, mtime: stat.mtimeMs / 1000 });
            } else if (!stat.isFile() || stat.nlink > 1) throw new Error("Archive linked or special files directly");
            return true;
          },
        });
        const result = await pruneSnapshotReasoning(join(staging, "sessions"));
        if (result.records) {
          // cpSync preserves regular file times, but creating children changes the copied directories' mtimes.
          for (const { path, atime, mtime } of directories) utimesSync(path, atime, mtime);
          source = staging;
          console.log(`Cleared obsolete reasoning in ${result.records} records across ${result.files} rollouts.`);
        }
        if (result.skippedReason) console.log(`Kept snapshot reasoning: ${result.skippedReason}.`);
      } catch {
        // Cleanup is optional; an unknown or unreadable history must still be saved intact.
        console.warn("Could not prune snapshot reasoning; archiving the original session.");
      }
    }
    const tar = Bun.spawn(["tar", "-C", source, "-czf", "-", ...paths], { stdout: "pipe", stderr: "inherit" });
    const plain = new Uint8Array(await new Response(tar.stdout).arrayBuffer());
    if (await tar.exited) throw new Error("Could not read the session into an archive");
    return plain;
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}

if (command === "save") {
  // Composite action inputs are strings. A misspelling must not publish an unencrypted conversation.
  const encryption = (process.env.ENCRYPT_SNAPSHOTS ?? "false").trim().toLowerCase();
  if (encryption !== "true" && encryption !== "false") throw new Error("encrypt-snapshots must be true or false");
  const present = (paths.length ? paths : SESSION_PATHS).filter(path => existsSync(join(dir, path)));
  // The upload used to fail when nothing was written; keep that failure instead of saving an empty archive.
  if (!present.length) throw new Error(`No session files to save in ${dir}`);
  // Ciphertext cannot be compressed by the upload, so the archive is compressed first.
  const plain = await pack(present);
  const key = encryption === "true" ? await fetchKey() : null;
  if (!key) {
    await Bun.write(archive, Buffer.concat([plainMark, plain]));
    // A job saves the session and the debug events separately; the marker keeps the annotation on the first plaintext archive, not on every one.
    if (!process.env.UNENCRYPTED_SNAPSHOT_WARNED) {
      console.log("::warning::Snapshots are not encrypted; anyone who can read this repository can download them.");
      if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, "UNENCRYPTED_SNAPSHOT_WARNED=1\n");
    }
  } else {
    await Bun.write(archive, Buffer.concat([encryptedMark, await sealSnapshotBytes(plain, key)]));
  }
  console.log(`Saved ${present.join(", ")} into ${archive}`);
} else if (command === "load") {
  // An artifact saved before snapshots became one archive already unpacked its files.
  if (!(await Bun.file(archive).exists())) {
    // Restoring nothing would silently start a fresh session that looks like a continuation.
    if (!SESSION_PATHS.some(path => existsSync(join(dir, path)))) throw new Error(`Neither an archive nor older session files are in ${dir}`);
    console.log("::notice::Restored an older session snapshot as it was uploaded.");
  } else {
    const raw = new Uint8Array(await Bun.file(archive).arrayBuffer());
    // The archive's own marker decides, so turning encryption off still opens what an encrypted save wrote.
    if (starts(raw, plainMark)) await unpack(raw.subarray(plainMark.length));
    else if (!starts(raw, encryptedMark)) throw new Error(`${archive} is not a session snapshot`);
    else {
      const key = await fetchKey();
      let plain: Uint8Array;
      // A wrong key or a modified archive must leave the session empty rather than restore it.
      try { plain = await openSnapshotBytes(raw.subarray(encryptedMark.length), key); }
      catch { throw new Error(`${archive} could not be decrypted; the repository's snapshot key or the archive itself changed.`); }
      await unpack(plain);
    }
    rmSync(archive);
  }
} else throw new Error("Usage: snapshot.ts save <archive> <dir> [path...] | load <archive> <dir>");
