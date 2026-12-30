// Guard normal review tool calls against accidental direct merges. This is
// not a credential boundary: the review process intentionally has a write token.
const conversation = process.env.REVIEW_SEPARATE_DISCUSSIONS === "true" && process.env.AGENT === "true";
const deny = conversation
  ? "Use an explicit push destination such as HEAD:refs/heads/fix. For a new branch, open a pull request. Leave the default branch and merging to the reviewers."
  : "Return a merge proposal in the structured verdict instead. Only the action may merge after publishing this exact head and checking the configured gate. For GraphQL reads, submit an inspectable literal query (gh api graphql -f query=...) or use the GitHub MCP read tool; opaque --input bodies are not accepted.";
const mergeMutation = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;
const mergeEndpoint = /^(?:https:\/\/api\.github\.com\/)?\/?repos\/(?:[^/\s]+\/){1,2}pulls\/[^/\s]+\/merge(?:\?.*)?$/;
// A NUL cannot occur in a real shell argument; mark data folded from the
// literal here-document rather than accidentally treating a file as its content.
const literalData = "\0";
const commands = /(?:'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()'"\\])+/g;
const unquote = (word) => word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, a, b, c) => a ?? b?.replace(/\\(["\\$\x60])/g, "$1") ?? c);
function executable(word) { return word?.split("/").at(-1); }
function protectedBranch(ref) {
  const branch = ref.replace(/^\+/, "").replace(/^refs\/heads\//, "");
  const variable = /^\$\{?(DEFAULT_BRANCH|HEAD_BRANCH|BASE)\}?$/.exec(branch);
  const target = variable ? process.env[variable[1]] : branch;
  return !target || target === process.env.DEFAULT_BRANCH || (process.env.PR_STATE === "closed" && target === process.env.HEAD_BRANCH);
}

function graphqlMerge(query) {
  // Ignore GraphQL block strings, ordinary strings and line comments.
  const source = query.replace(/"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\])*"|#[^\r\n]*/g, " ");
  // Ref mutations can target opaque node IDs. Issue tasks should push a named branch instead.
  return /\bmutation\b/.test(source) && (mergeMutation.test(source) || (conversation && /\b(?:updateRef|updateRefs|deleteRef|createCommitOnBranch)\b/.test(source)));
}

function graphqlArgument(word) {
  if (word.startsWith(literalData)) word = word.slice(literalData.length);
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

function literalWord(raw) {
  return /^'[^']*'$/.test(raw) || /^"(?:\\.|[^"\\])*"$/.test(raw) && !/[$\x60]/.test(raw);
}
function pipeBody(words, raw) {
  const name = executable(words[0]);
  if (name === "cat" && words.length === 2 && words[1].startsWith(literalData)) return words[1].slice(literalData.length);
  let data = -1;
  if (name === "printf" && words.length === 3 && ["%s", "%s\\n"].includes(words[1])) data = 2;
  if (name === "echo" && (words.length === 2 || words.length === 3 && words[1] === "-n")) data = words.length - 1;
  return data >= 0 && literalWord(raw[data]) ? words[data] : undefined;
}
function inspectableGraphqlBody(body) {
  try {
    return typeof JSON.parse(body)?.query === "string";
  } catch {
    return false;
  }
}
// The literal heredoc has already been folded. Any remaining unquoted
// input redirection may replace the proven body (even a known literal pipe).
function hasInputRedirect(raw) {
  return raw.some((word) => word.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./g, "").includes("<"));
}
function pushOperands(raw) {
  const operands = [];
  let optionValue = false;
  for (let i = 0; i < raw.length; i++) {
    // A shell redirect can share a word with a ref or a file descriptor.
    const token = raw[i];
    const redirect = Array.from(token.matchAll(/'[^']*'|"(?:\\.|[^"\\])*"|\\.|([<>]+)/g)).find(match => match[1]);
    const prefix = token.slice(0, redirect?.index);
    if (redirect && prefix.length + redirect[1].length === token.length) i++;
    if (redirect && /^\d*$/.test(prefix)) continue;
    if (optionValue) { optionValue = false; continue; }
    const word = unquote(prefix);
    if (!word.startsWith("-")) operands.push(word);
    else optionValue = ["-o", "--push-option", "--receive-pack", "--exec", "--recurse-submodules"].includes(word);
  }
  return operands;
}
// curl -G puts data in the query. Only recognize simple reads: a flag value can itself
// be "--get", and forms and uploads still write even with -G.
function curlQuery(words) {
  let get = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "--get") get = true;
    else if (/^-[fsSLiG]+$/.test(word)) get ||= word.includes("G");
    else if (/^(?:-[dH]|--(?:data(?:-\w+)?|header|json))(?:=|$)/.test(word)) {
      if (!word.includes("=")) i++;
    } else if (word.startsWith("-") && !/^(?:-[dH].+|--(?:silent|show-error|fail|location))$/.test(word)) return false;
  }
  return get;
}
// gh fields imply POST unless a method is explicit. With --input, fields become query parameters,
// so even a named branch there cannot establish the destination of a body supplied separately.
function protectedRestWrite(name, words, method) {
  const endpoint = words.map(word => /^(?:https:\/\/api\.github\.com\/)?\/?repos\/(?:[^/\s]+\/){1,2}(contents\/[^?]+|merges)\/?(?:\?.*)?$/.exec(word)).find(Boolean);
  if (!endpoint) return false;
  if (name === "curl") {
    if (method) return true;
    return !curlQuery(words) && words.some(w => /^(?:-[dFT]|--(?:data(?:-\w+)?|form|json|upload-file)(?:=|$))/.test(w));
  }
  if (words.some(w => w === "--input" || w.startsWith("--input="))) return true;
  const fields = words.flatMap((w, i) => {
    if (["-f", "-F", "--field", "--raw-field"].includes(w)) return [words[i + 1]];
    return /^(?:-[fF]|--(?:raw-)?field=)(.+)/.exec(w)?.slice(1) ?? [];
  });
  if (!method && !fields.length) return false;
  const key = endpoint[1] === "merges" ? "base=" : "branch=";
  const targets = fields.filter(f => f?.startsWith(key)).map(f => f.slice(key.length));
  return targets.length !== 1 || /[$@`]/.test(targets[0]) || protectedBranch(targets[0]);
}

function commandWords(words, depth, piped, pipedBody, raw) {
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
  if (conversation && name === "git") {
    while (words[0]?.startsWith("-")) words.splice(0, ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(words[0]) ? 2 : 1);
    if (words.shift() !== "push") return false;
    // With no explicit destination Git can update the tracked branch, including the default branch.
    if (words.some(w => ["--mirror", "--all", "--branches"].includes(w))) return true;
    const refs = pushOperands(raw.slice(raw.length - words.length)).slice(1);
    return !refs.length || refs.some(w => {
      // A source alone can inherit a different destination from the remote or upstream.
      if (!w.includes(":")) return true;
      const target = w.split(":").at(-1).replace(/^\+/, "");
      // A short heads/<name> can resolve to refs/heads/<name> or a literal branch named heads/<name>.
      return ["HEAD", "@"].includes(target) || target.includes("*") || protectedBranch(target) || (target.startsWith("heads/") && protectedBranch(target.slice(6)));
    });
  }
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
    if (name === "gh") {
      const inputs = words.flatMap((word, i) => word === "--input" ? [words[i + 1]] : word.startsWith("--input=") ? [word.slice(8)] : []);
      if (inputs.length) {
        // No file reads or evaluation of dynamic stdin. Only literal JSON
        // supplied by a supported direct pipe or folded heredoc is inspectable.
        const local = words.filter((word) => word.startsWith(literalData));
        if (inputs.length !== 1 || inputs[0] !== "-" || local.length > 1 || hasInputRedirect(raw) ||
          !inspectableGraphqlBody(local.length === 1 ? local[0].slice(literalData.length) : pipedBody)) return true;
      }
    }
    const stdin = words.some((w, i) => (w === "--input" && words[i + 1] === "-") || w === "--input=-" || w.endsWith("@-"));
    if (stdin && piped.some(graphqlArgument)) return true;
  }
  if (method === "GET" || method === "HEAD") return false;
  if (conversation && protectedRestWrite(name, words, method)) return true;
  if (!method) return false;
  return words.some(w => {
    if (mergeEndpoint.test(w)) return true;
    const ref = conversation && /\/git\/refs?\/heads\/(.+?)(?:\?.*)?$/.exec(w);
    return Boolean(ref && protectedBranch(ref[1].replace(/%2f/ig, "/")));
  });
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
    if (opener[4] && /[\x60\\$]/.test(body)) continue;
    if (/^\s*(?:gh\s+api|curl|cat)\b/.test(lines[i])) {
      const start = opener[0].indexOf("<<");
      lines[i] = lines[i].slice(0, start) + " '" + literalData + body.replaceAll("'", "'\\''") + "' " + lines[i].slice(opener[0].length);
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
  let words = [], raw = [], piped = [], pipedBody, end = 0;
  for (const token of command.matchAll(commands)) {
    const separator = command.slice(end, token.index);
    if (/[;&|()\n]/.test(separator)) {
      // Only carry literal arguments across a direct pipe to a stdin consumer.
      const output = separator.trim() === "|" && ["printf", "echo", "cat"].includes(executable(words[0])) ? words.slice(1) : [];
      const literal = separator.trim() === "|" ? pipeBody(words, raw) : undefined;
      if (commandWords(words, depth, piped, pipedBody, raw)) return true;
      piped = output;
      pipedBody = literal;
      words = [];
      raw = [];
    }
    words.push(unquote(token[0]));
    raw.push(token[0]);
    end = token.index + token[0].length;
  }
  return commandWords(words, depth, piped, pipedBody, raw);
}

const input = await Bun.stdin.json();
const args = input?.tool_input;
const blocked = input?.hook_event_name === "PreToolUse" && (
  input.tool_name === "Bash" && typeof args?.command === "string" && shellMerge(args.command) ||
  input.tool_name === "mcp__gh__github_graphql" && typeof args?.query === "string" && graphqlMerge(args.query)
);
if (blocked) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: deny } }));
