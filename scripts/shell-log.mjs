const keywords = new Set("if then elif else fi for while until do done case esac in function select time".split(" "));
const beforeCommand = new Set("if then elif else do while until time | || && ; ;; & ( {".split(" "));
const paint = (tone, text) => tone ? text.replace(/[^\n]+/g, `\x1b[${tone}m$&\x1b[0m`) : text;

export function highlightShell(source) {
  if (Buffer.byteLength(source) > 16384) return source;
  const token = /[ \t]+|\n|\\[\s\S]|'[^']*'?|"(?:[^"\\]|\\[\s\S])*"?|(?<comment>(?<![^ \t\n;|&(])#[^\n]*)|\$(?:\{[^}\n]*\}|[a-zA-Z_]\w*|[0-9@#?*$!-])|[a-zA-Z_]\w*=|(?<![\w./-])(?:--[a-zA-Z0-9][\w-]*(?:=[^\s'"`$|;&<>()]*)?|-[a-zA-Z0-9][\w-]*)|\d*(?:>&\d+-?|>>?|<<<|<<-?|<)|\|\||&&|;;|[|;&()!{}]|[a-zA-Z_./~][\w./~%+@-]*|\d+|./suy;
  const delimiter = /[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()]+))/y;
  const pending = [];
  let output = "", command = true, assignment = false;
  for (let at = 0; at < source.length;) {
    token.lastIndex = at;
    const { 0: text, groups } = token.exec(source);
    at += text.length;
    if (text === "\n") {
      output += text;
      command = true;
      assignment = false;
      // Read heredocs in redirection order. Resume scanning commands after the last delimiter.
      for (const { end, tabs } of pending) {
        while (at < source.length) {
          const next = source.indexOf("\n", at);
          const line = source.slice(at, next < 0 ? source.length : next);
          const done = (tabs ? line.replace(/^\t+/, "") : line) === end;
          output += paint(done ? "33" : "32", line) + (next < 0 ? "" : "\n");
          at += line.length + 1;
          if (done) break;
        }
      }
      pending.length = 0;
    } else if (/^[ \t]/.test(text)) {
      output += text;
      assignment = false;
    } else if (text === "\\\n") output += text;
    else if (groups.comment) output += paint("90", text);
    else if (/^\d*(?:[<>]|[|;&()!{}])/.test(text)) {
      output += paint("1", text);
      assignment = false;
      if (/^\d*<<-?$/.test(text)) {
        delimiter.lastIndex = at;
        const match = delimiter.exec(source);
        if (match) {
          pending.push({ end: match[1] ?? match[2] ?? match[3], tabs: text.endsWith("-") });
          output += paint("33", match[0]);
          at = delimiter.lastIndex;
        }
      } else command = beforeCommand.has(text);
    } else if (/^[a-zA-Z_]\w*=$/.test(text)) {
      assignment = true;
      output += paint("36", text);
    } else if (command && !assignment && keywords.has(text)) {
      output += paint("35", text);
      command = beforeCommand.has(text);
    } else {
      const tone = /^["']/.test(text) ? "32" : text.startsWith("$") ? "36" : /^-[\w-]/.test(text) ? "33" : command && !assignment && /^[a-zA-Z_./~]/.test(text) ? "1;36" : "";
      output += paint(tone, text);
      if (!assignment) command = false;
    }
  }
  return output;
}

export function shellLog({ group, shell, output }) {
  let title = highlightShell(shell);
  // Actions decodes percent escapes only on the first line. The hosted viewer reads the text literally.
  if (process.env.REVIEW_HOSTED !== "true") title = title.replace(/^[^\n]*/, line => line.replaceAll("%", "%25"));
  if (title && !title.startsWith("\n")) title = " " + title;
  return [group + title, output, "::endgroup::\n"].filter(Boolean).join("\n");
}
