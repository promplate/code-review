import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { openTree, sealTree } from "./session-ref-crypto";
import { openSnapshotBytes, sealSnapshotBytes } from "./snapshot-crypto";

const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const context = digest("model\0session-1");
const key = await crypto.subtle.importKey("raw", Buffer.alloc(32, 7), "AES-GCM", false, ["encrypt", "decrypt"]);
const otherKey = await crypto.subtle.importKey("raw", Buffer.alloc(32, 8), "AES-GCM", false, ["encrypt", "decrypt"]);
const directories: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), "session-ref-crypto-"));
  directories.push(path);
  return path;
}
afterAll(() => directories.forEach(path => rmSync(path, { recursive: true, force: true })));

function plainTree(files: Record<string, (string | Buffer)[]>) {
  const tree = temp();
  const entries = Object.entries(files).map(([path, parts]) => {
    const bytes = Buffer.concat(parts.map(part => Buffer.from(part)));
    for (const [index, part] of parts.entries()) {
      const chunk = join(tree, "chunks", digest(path), String(index).padStart(8, "0"));
      mkdirSync(dirname(chunk), { recursive: true });
      writeFileSync(chunk, part);
    }
    return { path, size: bytes.length, sha256: digest(bytes) };
  });
  writeFileSync(join(tree, "manifest.json"), JSON.stringify({ version: 2, model: "test", files: entries }) + "\n");
  return tree;
}

function files(tree: string): string[] {
  return readdirSync(tree, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(tree.length + 1)).sort();
}

test("encrypted refs restore only native session files with every original byte", async () => {
  const data = {
    "sessions/2026/12/01/rollout-thread.jsonl": [
      '{"type":"session_meta","payload":{"id":"thread"}}\r\n',
      '{"type":"response_item","payload":{"type":"function_call_output","output":"历史工具输出 😺"}}\n',
      "unknown record\r\n",
      '{"unfinished":"tail',
    ],
    "sessions/empty.jsonl": [],
    "sessions/.github-pending-drafts": ["https://github.com/owner/repo/pull/8\n"],
    "sessions/metadata with\nnewline": [Buffer.from([0, 255, 1, 2, 13, 10])],
    "last-thread-id": ["thread\n"],
    "check-runs.jsonl": ['{"sha":"head"}\n'],
  };
  const source = plainTree(data), encrypted = temp(), restored = temp();
  const original = files(source).map(path => [path, digest(readFileSync(join(source, path)))]);
  await sealTree(source, encrypted, context, key);
  expect(JSON.parse(readFileSync(join(encrypted, "manifest.json"), "utf8"))).toEqual({ version: 3, context, bind: expect.any(String) });
  for (const path of files(encrypted)) {
    expect(path === "manifest.json" || path === "manifest.bin" || /^chunks\/[a-f0-9]{64}\.bin$/.test(path)).toBe(true);
    const bytes = readFileSync(join(encrypted, path));
    expect(bytes.includes("历史工具输出")).toBe(false);
    expect(bytes.includes("rollout-thread.jsonl")).toBe(false);
  }
  await openTree(encrypted, restored, context, key);
  expect(files(restored)).toEqual(Object.keys(data).sort());
  for (const [path, parts] of Object.entries(data)) {
    expect(readFileSync(join(restored, path))).toEqual(Buffer.concat(parts.map(part => Buffer.from(part))));
  }
  expect(files(source).map(path => [path, digest(readFileSync(join(source, path)))])).toEqual(original);
});

test("an unchanged save reuses the ciphertext and the encrypted manifest", async () => {
  const source = plainTree({ "sessions/a.jsonl": ["first\n", "second\n"] });
  const first = temp(), second = temp();
  await sealTree(source, first, context, key);
  await sealTree(source, second, context, key, first);
  expect(files(second)).toEqual(files(first));
  for (const path of files(first)) expect(readFileSync(join(second, path))).toEqual(readFileSync(join(first, path)));
});

test("appending or changing a record reuses every unaffected ciphertext block", async () => {
  const first = temp(), appended = temp(), changed = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["first\n", "second\n"] }), first, context, key);
  await sealTree(plainTree({ "sessions/a.jsonl": ["first\n", "second\n", "third"] }), appended, context, key, first);
  const before = files(first).filter(path => path.startsWith("chunks/"));
  const after = files(appended).filter(path => path.startsWith("chunks/"));
  expect(before.every(path => after.includes(path))).toBe(true);
  expect(after.length - before.length).toBe(1);
  expect(readFileSync(join(appended, "manifest.bin"))).not.toEqual(readFileSync(join(first, "manifest.bin")));
  await sealTree(plainTree({ "sessions/a.jsonl": ["changed\n", "second\n", "third"] }), changed, context, key, appended);
  expect(files(changed).filter(path => path.startsWith("chunks/") && after.includes(path))).toHaveLength(2);
  const restored = temp();
  await openTree(changed, restored, context, key);
  expect(readFileSync(join(restored, "sessions/a.jsonl"), "utf8")).toBe("changed\nsecond\nthird");
});

test("independent saves use fresh nonces for identical plaintext", async () => {
  const source = plainTree({ "sessions/a.jsonl": ["same bytes\n"] });
  const first = temp(), second = temp();
  await sealTree(source, first, context, key);
  await sealTree(source, second, context, key);
  expect(files(second).filter(path => path.startsWith("chunks/"))).not.toEqual(files(first).filter(path => path.startsWith("chunks/")));
  expect(readFileSync(join(second, "manifest.bin"))).not.toEqual(readFileSync(join(first, "manifest.bin")));
});

test("wrong repository key or session identity publishes no plaintext", async () => {
  const encrypted = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["secret\n"] }), encrypted, context, key);
  for (const [identity, decryptKey] of [[context, otherKey], [digest("another session"), key]] as const) {
    const target = temp();
    await expect(openTree(encrypted, target, identity, decryptKey)).rejects.toThrow("could not be decrypted");
    expect(files(target)).toEqual([]);
  }
});

test("a stripped, emptied or forged bind refuses to open", async () => {
  for (const bind of [undefined, "", "00".repeat(32)]) {
    const encrypted = temp(), target = temp();
    await sealTree(plainTree({ "sessions/a.jsonl": ["secret\n"] }), encrypted, context, key);
    const envelope = JSON.parse(readFileSync(join(encrypted, "manifest.json"), "utf8"));
    writeFileSync(join(encrypted, "manifest.json"), JSON.stringify(bind === undefined ? { version: 3, context: envelope.context } : { version: 3, context: envelope.context, bind }));
    await expect(openTree(encrypted, target, context, key)).rejects.toThrow("could not be decrypted");
    expect(files(target)).toEqual([]);
  }
});

test("a fork's snapshot refuses to open as its source session", async () => {
  const child = digest("model\0session-2");
  const parent = temp(), fork = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["inherited\n"] }), parent, context, key);
  await sealTree(plainTree({ "sessions/a.jsonl": ["inherited\n", "child\n"] }), fork, child, key, parent, context);
  const restored = temp();
  await openTree(fork, restored, child, key);
  expect(readFileSync(join(restored, "sessions/a.jsonl"), "utf8")).toBe("inherited\nchild\n");
  // Both sessions share the lineage identity, so only the manifest's authenticated session keeps a
  // stripped or source-stamped envelope from passing the fork off as its parent.
  for (const envelope of [{ version: 3 }, JSON.parse(readFileSync(join(parent, "manifest.json"), "utf8"))]) {
    const spoofed = temp(), target = temp();
    cpSync(fork, spoofed, { recursive: true });
    writeFileSync(join(spoofed, "manifest.json"), JSON.stringify(envelope));
    await expect(openTree(spoofed, target, context, key)).rejects.toThrow("could not be decrypted");
    expect(files(target)).toEqual([]);
  }
});

test("an unreadable previous snapshot still seals a fresh one", async () => {
  const previous = temp(), destination = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["parent\n"] }), previous, context, key);
  writeFileSync(join(previous, "manifest.json"), JSON.stringify({ version: 3, context }));
  await sealTree(plainTree({ "sessions/a.jsonl": ["child\n"] }), destination, digest("model\0session-2"), key, previous, context);
  const restored = temp();
  await openTree(destination, restored, digest("model\0session-2"), key);
  expect(readFileSync(join(restored, "sessions/a.jsonl"), "utf8")).toBe("child\n");
});

test("a legacy sessionless manifest refuses a substituted lineage identity", async () => {
  const child = digest("model\0session-2");
  // A genuine pre-envelope snapshot: no session field, sealed under its own session's identity.
  const legacy = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["legacy\n"] }), legacy, context, key);
  const manifestAad = Buffer.from(`code-review-session-ref-v3\0${context}\0manifest`);
  const manifest = JSON.parse(gunzipSync(await openSnapshotBytes(readFileSync(join(legacy, "manifest.bin")), key, manifestAad)).toString());
  delete manifest.session;
  writeFileSync(join(legacy, "manifest.bin"), await sealSnapshotBytes(gzipSync(JSON.stringify(manifest)), key, manifestAad));
  writeFileSync(join(legacy, "manifest.json"), '{"version":3}\n');
  const restored = temp();
  await openTree(legacy, restored, context, key);
  expect(readFileSync(join(restored, "sessions/a.jsonl"), "utf8")).toBe("legacy\n");
  // A fork's real envelope binds this identity to the child session, so it must not dress the
  // legacy tree up as the fork's session: the lineage identity no longer matches the session.
  const fork = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["fork\n"] }), fork, child, key, legacy, context);
  const forked = temp();
  await openTree(fork, forked, child, key);
  expect(readFileSync(join(forked, "sessions/a.jsonl"), "utf8")).toBe("fork\n");
  const spoofed = temp(), target = temp();
  cpSync(legacy, spoofed, { recursive: true });
  writeFileSync(join(spoofed, "manifest.json"), readFileSync(join(fork, "manifest.json"), "utf8"));
  await expect(openTree(spoofed, target, child, key)).rejects.toThrow("could not be decrypted");
  expect(files(target)).toEqual([]);
});

test("manifest or chunk corruption leaves no partial session or receipts", async () => {
  const encrypted = temp();
  await sealTree(plainTree({ "sessions/a.jsonl": ["first\n", "second\n"], "check-runs.jsonl": ['{"published":true}\n'] }), encrypted, context, key);
  for (const path of ["manifest.bin", files(encrypted).find(path => path.startsWith("chunks/"))!]) {
    const bad = temp(), outputRoot = temp(), target = join(outputRoot, "restored");
    cpSync(encrypted, bad, { recursive: true });
    const bytes = readFileSync(join(bad, path)); bytes[bytes.length - 1] ^= 1;
    writeFileSync(join(bad, path), bytes);
    await expect(openTree(bad, target, context, key)).rejects.toThrow();
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(outputRoot)).toEqual([]);
  }
});

test("a stale plaintext manifest cannot publish an encrypted snapshot", async () => {
  const source = plainTree({ "sessions/a.jsonl": ["before\n"] }), destination = temp();
  writeFileSync(join(source, "chunks", digest("sessions/a.jsonl"), "00000000"), "after\n");
  await expect(sealTree(source, destination, context, key)).rejects.toThrow("changed while preparing");
  expect(files(destination)).toEqual([]);
});

test("snapshot paths cannot inject configuration or escape the session", async () => {
  for (const path of ["auth.json", "sessions/../config.toml", "sessions/./config.toml", "sessions//a"]) {
    const destination = temp();
    await expect(sealTree(plainTree({ [path]: ["bad\n"] }), destination, context, key)).rejects.toThrow("unsafe");
    expect(files(destination)).toEqual([]);
  }
});

const root = resolve(import.meta.dir, "..");
const server = Bun.serve({
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/oidc") return Response.json({ value: "fixture-repository" });
    if (path === "/snapshot-key" && request.headers.get("authorization") === "Bearer fixture-repository") {
      return Response.json({ key: Buffer.alloc(32, 7).toString("base64") });
    }
    return new Response("missing", { status: 404 });
  },
});
afterAll(() => server.stop(true));
async function cli(args: string[], snapshot = false) {
  const runner = temp();
  const proc = Bun.spawn(snapshot ? ["bash", join(root, "scripts/snapshot.sh"), ...args] : [process.execPath, join(root, "scripts/session-ref-crypto.ts"), ...args], {
    cwd: runner,
    env: { ...process.env, GITHUB_ACTION_PATH: root, RUNNER_TEMP: runner, GITHUB_ENV: join(runner, "env"),
      ENCRYPT_SNAPSHOTS: "false", BROKER: `http://127.0.0.1:${server.port}`, ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${server.port}/oidc?`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture" },
    stdout: "pipe", stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr, runner };
}

test("the CLI uses the existing broker key and restores by format when encryption is off", async () => {
  const source = plainTree({ "sessions/a.jsonl": ['{"tool":"secret"}\r\n', "partial"] });
  const encrypted = temp(), restored = temp();
  const saved = await cli(["seal", source, encrypted, context]);
  expect(saved.exitCode).toBe(0);
  expect(existsSync(join(saved.runner, "env"))).toBe(false);
  const loaded = await cli(["open", encrypted, restored, context]);
  expect(loaded.exitCode).toBe(0);
  expect(existsSync(join(loaded.runner, "env"))).toBe(false);
  expect(readFileSync(join(restored, "sessions/a.jsonl"), "utf8")).toBe('{"tool":"secret"}\r\npartial');
});

// Frozen independent fixtures: Python tarfile/gzip/AESGCM, fixed metadata, key=0x07 * 32, IV=00..0b.
const legacy = {
  CRSNP0: "Q1JTTlAwCh+LCAAAAAAAAgPt1E0KwjAQhuGsC96hZF9Nij/gbYItNhKMdNKFiHe3FkHQhRstqO+zmRAGZpF8I7WIj3uZhXrrNsfpTuI+qPcyvaUxQzXP1ZiFvZ+v97a0tlS5USPoJLm2H6/+00mnGINe68ZLiq3fuJDHLh26pM+T7KQPrk3e9Q0Kvyg4SUVq2tpVha8+M+Nl/u3yIf9mvliR/1Hef1j7tx+QkQcAAAAAAAAAAAAAAIBvcwEsTh5IACgAAA==",
  CRSNP1: "Q1JTTlAxCgABAgMEBQYHCAkKCwcK4XAdCdlJdbEISK9SrsrxulciE7zWVUmD6YVuuu8o6H3KlkVKuYpD84Jm2eyYmxuDxWnSs3XqUvo8A9tZnrWmecRV1LEmON8HGhkAzB5Nf8pOY9mS0FUUbyyvBRb6ZQ5GC7Dw+1f2wKgN7KJE6ypEtvdY8fPuQLXVswmPmLnCttcBZROHREGWdyiG/ho6RHD7dnm9Qq8PB1bO08msyXgJrKofOaDzb6RLoCY+CJTITovuq1jMTjqRNBzgs2kBwb2MqBTaX5ilCaqs4QE=",
};
test.each(Object.entries(legacy))("the shared crypto still reads a frozen %s archive", async (_format, bytes) => {
  const archive = join(temp(), "snapshot.bin"), target = temp();
  writeFileSync(archive, Buffer.from(bytes, "base64"));
  expect((await cli(["load", archive, target], true)).exitCode).toBe(0);
  expect(readFileSync(join(target, "sessions/legacy.jsonl"), "utf8")).toBe('{"tool":"historical output"}\r\n{"partial":');
  expect(readFileSync(join(target, "last-thread-id"), "utf8")).toBe("legacy-thread\n");
});
