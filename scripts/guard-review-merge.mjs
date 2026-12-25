// Guard normal review tool calls against accidental direct merges. This is
// not a credential boundary: the review process intentionally has a write token.
const deny = "Return a merge proposal in the structured verdict instead. Only the action may merge after publishing this exact head and checking the configured gate.";
const mergeMutation = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;
const mergeEndpoint = /^(?:https:\/\/api\.github\.com\/)?\/?repos\/(?:[^/\s]+\/){1,2}pulls\/[^/\s]+\/merge(?:\?.*)?$/;
const commands = /(?:'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()'"\\])+/g;
const unquote = (word) => word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, a, b, c) => a ?? b?.replace(/\\(["\\$\x60])/g, "$1") ?? c);
function executable(word) { return word?.split("/").at(-1); }

function graphqlMerge(query) {
  // Ignore GraphQL block strings, ordinary strings and line comments.
  const source = query.replace(/"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\])*"|#[^\r\n]*/g, " ");
  return /\bmutation\b/.test(source) && mergeMutation.test(source);
}

function graphqlArgument(word) {
  // JSON bodies wrap the operation in a string and may carry unrelated variables.
  const start = word.indexOf("{");
  if (start >= 0 && /^\{\s*"/.test(word.slice(start))) {
    try {
      const { query } = JSON.parse(word.slice(start));
      return typeof query === "string" && graphqlMerge(query);
    } catch {
      // Shell interpolation can leave a JSON template incomplete.
      return /\bmutation\b/.test(word) && mergeMutation.test(word);
    }
  }
  return graphqlMerge(word);
}

function commandWords(words, depth, piped) {
  while (words.length && (/^[A-Za-z_][A-Za-z_0-9]*=/.test(words[0]) || ["{", "env", "command", "exec", "if", "then", "else", "elif", "do", "!", "time"].includes(executable(words[0])))) words.shift();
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
    for (const [i, word] of words.entries()) {
      if (word !== "pr") continue;
      // gh accepts its repository flag between the command and subcommand.
      let next = i + 1;
      if (["-R", "--repo"].includes(words[next])) next += 2;
      else if (/^(?:-R.+|--repo=)/.test(words[next])) next++;
      if (words[next] !== "merge") continue;
      const args = words.slice(next + 1);
      return !(args.length === 1 && (args[0] === "--help" || args[0] === "-h"));
    }
  }
  if (name === "gh" && !words.includes("api")) return false;
  const method = words.flatMap((w, i) =>
    ["-X", "--method", "--request"].includes(w) ? [words[i + 1]]
      : /^(?:--method=|--request=|-X).+/.test(w) ? [w.replace(/^(?:--method=|--request=|-X)/, "")] : []
  ).at(-1)?.toUpperCase();
  const graphql = words.includes("graphql") || words.some((w) => /\/graphql(?:\?.*)?$/.test(w));
  if (graphql) {
    if (words.some(graphqlArgument)) return true;
    const stdin = words.some((w, i) => (w === "--input" && words[i + 1] === "-") || w === "--input=-" || w.endsWith("@-"));
    if (stdin && piped.some(graphqlArgument)) return true;
  }
  return words.some((w) => mergeEndpoint.test(w)) && Boolean(method && method !== "GET" && method !== "HEAD");
}
// Literal here-documents are data. Keep API payloads as one argument so the
// GraphQL check sees the whole query without scanning its lines as commands.
function foldLiteralData(command) {
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const opener = /^[ \t]*(?:cat|tee|gh[ \t]+pr[ \t]+comment|gh[ \t]+api|curl)\b[^\n]*?<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/.exec(lines[i]);
    if (!opener) continue;
    const delimiter = opener[2] ?? opener[3] ?? opener[4];
    const last = lines.findIndex((line, n) => n > i && (opener[1] ? line.replace(/^\t+/, "") : line) === delimiter);
    if (last <= i) continue;
    const body = lines.slice(i + 1, last).join("\n");
    if (opener[4] && /[\x60\\]|\$\(/.test(body)) continue;
    if (/^\s*(?:gh\s+api|curl|cat)\b/.test(lines[i])) {
      const start = opener[0].indexOf("<<");
      lines[i] = lines[i].slice(0, start) + " '" + body.replaceAll("'", "'\\''") + "' " + lines[i].slice(opener[0].length);
    }
    lines.splice(i + 1, last - i);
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
  command = withoutComments(foldLiteralData(command.replace(/\\\r?\n/g, "")));
  // Preserve command boundaries and quoted arguments; do not match mere quoted
  // documentation or an echo of a denied command.
  let words = [], piped = [], end = 0;
  for (const token of command.matchAll(commands)) {
    const separator = command.slice(end, token.index);
    if (/[;&|()\n]/.test(separator)) {
      // Only carry literal arguments across a direct pipe to a stdin consumer.
      const output = separator.trim() === "|" && ["printf", "echo", "cat"].includes(executable(words[0])) ? words.slice(1) : [];
      if (commandWords(words, depth, piped)) return true;
      piped = output;
      words = [];
    }
    words.push(unquote(token[0]));
    end = token.index + token[0].length;
  }
  return commandWords(words, depth, piped);
}

const input = await Bun.stdin.json();
const args = input?.tool_input;
const blocked = input?.hook_event_name === "PreToolUse" && (
  input.tool_name === "Bash" && typeof args?.command === "string" && shellMerge(args.command) ||
  input.tool_name === "mcp__gh__github_graphql" && typeof args?.query === "string" && graphqlMerge(args.query)
);
if (blocked) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: deny } }));
