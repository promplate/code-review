const [base, head] = process.argv.slice(2);
const probe = (args, stdout = "pipe") => Bun.spawnSync(["git", ...args], {
  stdin: "ignore", stdout, stderr: "ignore", timeout: 2000, killSignal: "SIGKILL",
});

// Compare the merge base and selected head even if the PR branch moved after checkout.
const mergeBase = probe(["merge-base", base, head]);
if (!mergeBase.success) process.exit(1);
const range = `${mergeBase.stdout.toString().trim()}..${head}`;
const stat = probe(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--stat-width=100", "--stat-count=30", "--stat", range, "--"]);
const merge = probe(["merge-tree", "--write-tree", base, head], "ignore");
console.log(JSON.stringify({
  range,
  // The capture is unbounded without maxBuffer, so this check is the one limit on prompt size.
  stat: stat.success && stat.stdout.length <= 4096 ? stat.stdout.toString().trimEnd() : null,
  mergeable: merge.exitCode === 0 ? true : merge.exitCode === 1 ? false : null,
}));
