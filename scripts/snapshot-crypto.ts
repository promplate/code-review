import { join } from "node:path";

// The broker derives this key from the repository, independently of the model and App installation.
// Fetch it per operation; it must never be exported into the environment in which Codex runs.
export async function fetchSnapshotKey() {
  const broker = process.env.BROKER;
  if (!broker) throw new Error("BROKER is required to look up session snapshot keys");
  const oidc = Bun.spawnSync(["bash", join(import.meta.dir, "oidc.sh"), broker]);
  if (oidc.exitCode) throw new Error(oidc.stderr.toString());
  // Only a completed transfer may supply the key. Keep failed attempts' bodies out of stdout.
  const request = Bun.spawnSync(["bash", join(import.meta.dir, "retry.sh"), "bash", "-c", 'reply=$(curl "$@") && printf %s "$reply"', "_",
    "-fsS", "-w", "%{stderr}\\n%{http_code}\\n", "-X", "POST",
    "-H", `Authorization: Bearer ${oidc.stdout.toString().trim()}`, `${broker}/snapshot-key`], { stdin: "ignore" });
  const status = Number(request.stderr.toString().match(/^\d{3}$/gm)?.at(-1));
  if (status === 404) throw new Error("The broker does not provide snapshot keys, so the session cannot be stored or restored encrypted.");
  if (request.exitCode !== 0 || status !== 200) throw new Error(`Snapshot key request failed: ${status || "no response"}; refusing to continue without one.`);
  const { key } = JSON.parse(request.stdout.toString()) as { key: string };
  const bytes = Buffer.from(key, "base64");
  if (bytes.length !== 32) throw new Error("The broker must return a 256-bit snapshot key");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// The legacy CRSNP1 envelope is its marker followed by these IV and ciphertext bytes.
export async function sealSnapshotBytes(plain: Uint8Array, key: CryptoKey, additionalData?: Uint8Array, iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(12))) {
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, plain);
  return Buffer.concat([iv, new Uint8Array(sealed)]);
}

export async function openSnapshotBytes(sealed: Uint8Array, key: CryptoKey, additionalData?: Uint8Array) {
  if (sealed.length < 28) throw new Error("Truncated encrypted snapshot");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData }, key, sealed.subarray(12));
  return Buffer.from(plain);
}
