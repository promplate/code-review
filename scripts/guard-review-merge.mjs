// Guard normal review tool calls against accidental direct merges. This is
// not a credential boundary: the review process intentionally has a write token.
const deny = "Return a merge proposal in the structured verdict instead. Only the action may merge after publishing this exact head and checking the configured gate.";
const mergeMutation = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;
const mergeEndpoint = /^(?:https:\/\/api\.github\.com\/)?\/?repos\/(?:[^/\s]+\/){1,2}pulls\/[^/\s]+\/merge(?:\?.*)?$/;
const commands = /(?:'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()'"\\])+/g;
const unquote = (word) => word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, a, b, c) => a ?? b ?? c);
function executable(word) { return word?.split("/").at(-1); }

function commandWords(words, depth) {
  while (words.length && (/^[A-Za-z_][A-Za-z_0-9]*=/.test(words[0]) || ["env", "command", "exec", "if", "then", "else", "elif", "do", "!", "time"].includes(executable(words[0])))) words.shift();
  const name = executable(words.shift());
  if (!name) return false;
  // Shell -c is common for multi-command invocations. This is bounded detection
  // of literal commands, not a shell interpreter or sandbox.
  if (depth < 3 && ["bash", "sh", "zsh"].includes(name)) {
    const i = words.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w));
    if (i >= 0 && words[i + 1]) return shellMerge(words[i + 1], depth + 1);
  }
  if (name === "merge-review.sh" || (["bash", "sh"].includes(name) && executable(words[0]) === "merge-review.sh")) return true;
  if (name !== "gh" && name !== "curl") return false;
  if (name === "gh") {
    const merge = words.findIndex((w, i) => w === "pr" && words[i + 1] === "merge");
    if (merge >= 0) {
      const args = words.slice(merge + 2);
      return !(args.length === 1 && (args[0] === "--help" || args[0] === "-h"));
    }
  }
  if (name === "gh" && !words.includes("api")) return false;
  const method = words.flatMap((w, i) =>
    ["-X", "--method", "--request"].includes(w) ? [words[i + 1]]
      : /^(?:--method=|--request=|-X).+/.test(w) ? [w.replace(/^(?:--method=|--request=|-X)/, "")] : []
  ).at(-1)?.toUpperCase();
  const graphql = words.includes("graphql") || words.some((w) => /\/graphql(?:\?.*)?$/.test(w));
  if (graphql && words.some((w) => /\bmutation\b/.test(w) && mergeMutation.test(w))) return true;
  return words.some((w) => mergeEndpoint.test(w)) && Boolean(method && method !== "GET" && method !== "HEAD");
}
// Here-documents given to cat/tee are data when quoted or plainly literal. Keep
// normal edits and quoted documentation out of this accidental-action check.
function withoutLiteralData(command) {
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const opener = /^[ \t]*(?:cat|tee)\b[^\n]*?<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/.exec(lines[i]);
    if (!opener) continue;
    const delimiter = opener[2] ?? opener[3] ?? opener[4];
    const last = lines.findIndex((line, n) => n > i && (opener[1] ? line.replace(/^\t+/, "") : line) === delimiter);
    if (last > i && (!opener[4] || !/[\x60\\]|\$\(/.test(lines.slice(i + 1, last).join("\n")))) lines.splice(i + 1, last - i);
  }
  return lines.join("\n");
}
// Recognize comments only outside quotes at a word boundary. The limited
// scanner does not interpret expansions, here-strings or arbitrary shell code.
function withoutComments(command) {
  let result = "", quote = "", wordStart = true;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      result += ch;
      if (i + 1 < command.length) result += command[++i];
      wordStart = false;
    } else if (quote) {
      result += ch;
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      result += ch;
      wordStart = false;
    } else if (ch === "#" && wordStart) {
      while (i < command.length && command[i] !== "\n") i++;
      if (i < command.length) result += "\n";
      wordStart = true;
    } else {
      result += ch;
      wordStart = /[\s;&|()<>]/.test(ch);
    }
  }
  return result;
}
function shellMerge(command, depth = 0) {
  command = withoutComments(withoutLiteralData(command.replace(/\\\r?\n/g, "")));
  // Preserve command boundaries and quoted arguments; do not match mere quoted
  // documentation or an echo of a denied command.
  let words = [], end = 0;
  for (const token of command.matchAll(commands)) {
    const separator = command.slice(end, token.index);
    if (/[;&|()\n]/.test(separator)) {
      if (commandWords(words, depth)) return true;
      words = [];
    }
    words.push(unquote(token[0]));
    end = token.index + token[0].length;
  }
  return commandWords(words, depth);
}

const input = await Bun.stdin.json();
const args = input?.tool_input;
const blocked = input?.hook_event_name === "PreToolUse" && (
  input.tool_name === "Bash" && typeof args?.command === "string" && shellMerge(args.command) ||
  input.tool_name === "mcp__gh__github_graphql" && typeof args?.query === "string" && /\bmutation\b/.test(args.query) && mergeMutation.test(args.query)
);
if (blocked) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: deny } }));
