const [base, head] = process.argv.slice(2);
const options = { env: { ...process.env, LC_ALL: "C" }, stdin: "ignore", stderr: "ignore", timeout: 2000, killSignal: "SIGKILL" };
const probe = args => Bun.spawnSync(["git", ...args], { ...options, stdout: "pipe", maxBuffer: 4096 });

// Compare the merge base and selected head even if the PR branch moved after checkout.
const mergeBase = probe(["merge-base", base, head]);
if (!mergeBase.success) process.exit(1);
const range = `${mergeBase.stdout.toString().trim()}..${head}`;
const merge = Bun.spawn(["git", "merge-tree", "--write-tree", base, head], { ...options, stdout: "ignore" });
const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
const summary = probe([...diff, "--stat-width=100", "--stat-count=30", "--stat", range, "--"]);
const stat = summary.success && summary.stdout.length <= 4096 ? summary.stdout.toString().trimEnd() : null;
let patch;
// A partial patch can hide a finding. Fall back to normal diff reads on overflow or binary content.
if (stat && stat.split("\n").length <= 5) {
  const result = probe([...diff, "--patch", "--submodule=short", range, "--"]);
  if (result.success && result.stdout.length < 4096) {
    const text = result.stdout.toString();
    if (text.startsWith("diff --git ") && !/^Binary files |[\0\uFFFD]/m.test(text)) patch = text;
  }
}
await merge.exited;
console.log(JSON.stringify({
  range, stat, patch,
  mergeable: merge.exitCode === 0 ? true : merge.exitCode === 1 ? false : null,
}));
