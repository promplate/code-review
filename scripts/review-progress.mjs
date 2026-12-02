import { existsSync } from "node:fs";

const { REVIEW_PROGRESS_DIR: directory, GITHUB_REPOSITORY: repository, CHECK_ID: check } = process.env;
if (!directory || !repository || !check) process.exit(0);
const owner = process.ppid;
let closing = false;
process.on("SIGTERM", () => { closing = true; });
const closed = () => closing || owner <= 1 || process.ppid !== owner || !existsSync(directory) || existsSync(`${directory}/closed`);

let sent, nextWrite = 0;
while (!closed()) {
  if (performance.now() >= nextWrite) {
    const preview = await Bun.file(`${directory}/latest.json`).text().catch(() => null);
    if (preview && preview !== sent && !closed()) {
      sent = preview;
      // Progress is cosmetic. Serialize writes and bound the in-flight request that teardown waits for.
      await Bun.spawn(["gh", "api", `repos/${repository}/check-runs/${check}`, "-X", "PATCH", "--input", "-"], {
        stdin: Buffer.from(preview), stdout: "ignore", stderr: "ignore", timeout: 5000, killSignal: "SIGKILL",
      }).exited;
      nextWrite = performance.now() + 1000;
    }
  }
  if (!closed()) await Bun.sleep(200);
}
