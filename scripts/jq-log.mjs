const keywords = new Set("as def if then elif else end try catch reduce foreach and or label break module import include true false null".split(" "));

export function highlightJq(source) {
  if (Buffer.byteLength(source) > 32768) return source;
  const token = /\s+|#[^\n]*|\$(?:\w+::)*\w+|\.[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|@?[a-zA-Z_]\w*(?:::[a-zA-Z_]\w*)*|\.\.|[|=<>!+*/%?-]+|./uy;
  const stack = [];
  let output = "", quoted = false, prev = "";
  for (let at = 0; at < source.length;) {
    if (quoted || source[at] === '"') {
      const start = at;
      if (!quoted) at++;
      // Only the matching ) resumes the string. Interpolations can nest calls and strings.
      let interpolation = false;
      while (at < source.length) {
        const c = source[at++];
        if (c === '"') break;
        if (c === "\\" && at < source.length) {
          if (source[at++] === "(") { interpolation = true; break; }
        }
      }
      const text = source.slice(start, interpolation ? at - 2 : at);
      output += text.replace(/[^\n]+/g, "\x1b[32m$&\x1b[0m");
      if (interpolation) {
        output += "\x1b[1m\\(\x1b[0m";
        stack.push("\\(");
      }
      quoted = false;
      prev = '"';
      continue;
    }
    token.lastIndex = at;
    const text = token.exec(source)[0];
    at += text.length;
    if (/^\s/.test(text)) { output += text; continue; }
    const first = text[0];
    let tone = "1";
    if (first === "#") tone = "90";
    else if (/^(?:\d|\.\d)/.test(text)) tone = "33";
    else if (first === "$" || first === ".") tone = "36";
    else if (/^[@a-zA-Z_]/.test(text)) {
      if (stack.at(-1) === "{" && (prev === "{" || prev === ",")) tone = "94";
      else tone = keywords.has(text) && prev !== "def" ? "35" : "1;36";
    } else if ("([{".includes(text)) stack.push(text);
    else if (")]}".includes(text)) quoted = stack.pop() === "\\(" && text === ")";
    output += `\x1b[${tone}m${text}\x1b[0m`;
    if (first !== "#") prev = text;
  }
  return output;
}
