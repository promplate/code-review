import { parse, visit } from "./vendor/graphql.mjs";

const names = {
  OperationDefinition: "36", FragmentDefinition: "32", FragmentSpread: "32", Variable: "35", Directive: "35", DirectiveDefinition: "35",
  Argument: "34", ObjectField: "34", InputValueDefinition: "34", FieldDefinition: "36", EnumValueDefinition: "33",
};
const tokens = { Name: "35", Int: "33", Float: "33", String: "32", BlockString: "32" };
const paint = (tone, text) => `\x1b[${tone}m${text}\x1b[0m`;

// Only plain fields and one level of children can share a line. Count the rendered
// prefix and preserved commas, not the original whitespace or ANSI escapes.
function inlineEnd(open, source, parts) {
  const prefix = parts.slice(parts.lastIndexOf("\n") + 1).join("");
  let depth = 1, width = Bun.stringWidth(prefix.split(/[\r\n]/).at(-1));
  for (let token = open.next; token; token = token.next) {
    if (token.kind === "{") depth++;
    else if (token.kind === "}") depth--;
    else if (token.kind !== "Name") return;
    width += 1 + token.end - token.start + (source.slice(token.prev.end, token.start).match(/,/g)?.length ?? 0);
    if (depth > 2 || width > 100) return;
    if (!depth) {
      // The renderer appends commas and a same-line comment after the closing brace.
      const { next } = token;
      const gap = source.slice(token.end, next.start);
      width += gap.match(/,/g)?.length ?? 0;
      if (next.kind === "Comment" && !/[\r\n]/.test(gap)) width += 1 + Bun.stringWidth(source.slice(next.start, next.end));
      return width <= 100 ? token : undefined;
    }
  }
}

// print(ast) drops comments and rewrites strings. Use the AST for roles and layout and the tokens for text.
export function highlightGraphQL(source, operationName) {
  if (!source || Buffer.byteLength(source) > 32768) return { code: source };
  let doc;
  // Even within the byte limit, nested lists can produce tens of thousands of coloured brackets.
  try { doc = parse(source, { maxTokens: 16384 }); }
  catch { return { code: source }; } // An incomplete query may be why the call failed.

  const operation = doc.definitions.find(node => node.kind === "OperationDefinition" && (!operationName || node.name?.value === operationName));
  const title = operation?.name?.value ?? operation?.selectionSet.selections.find(node => node.kind === "Field")?.name.value;
  const layout = doc.definitions.every(node => node.kind === "OperationDefinition" || node.kind === "FragmentDefinition");
  const tones = new Map(), braces = new Set(), selections = new Set();
  visit(doc, {
    Name(node, key, parent) {
      const tone = parent.kind === "Field" ? (key === "alias" || node.value.startsWith("__") ? "34" : "36") : names[parent.kind] ?? "33";
      tones.set(node.loc.startToken, tone);
    },
    EnumValue(node) { tones.set(node.loc.startToken, "33"); },
    SelectionSet(node) {
      braces.add(node.loc.startToken);
      braces.add(node.loc.endToken);
      for (const field of node.selections) selections.add(field.loc.startToken);
    },
  });

  const parts = [];
  let depth = 0, inlineUntil;
  for (let token = doc.loc.startToken.next; token.kind !== "<EOF>"; token = token.next) {
    const { prev, start, kind } = token;
    const gap = source.slice(prev.end, start);
    const close = kind === "}" && braces.has(token);
    if (close) depth--;
    if (!layout) parts.push(gap);
    else if (prev.kind !== "<SOF>") {
      // GraphQL treats commas as whitespace. Keep a comma following a comment on the next line.
      const commas = gap.includes(",") ? paint("90", gap.replace(/[^,]/g, "")) : "";
      if (commas && prev.kind !== "Comment") parts.push(commas);
      if (inlineUntil) parts.push(" ");
      else if (prev.kind === "Comment") parts.push("\n", "  ".repeat(depth), commas, commas ? " " : "");
      else if (kind === "Comment" && !/[\r\n]/.test(gap)) parts.push(" ");
      else if (close || selections.has(token) || kind === "Comment") parts.push("\n", "  ".repeat(depth));
      else if (!depth && prev.kind === "}" && braces.has(prev)) parts.push("\n\n");
      // Tightening list spacing must not create group markers when Actions strips ANSI escapes.
      else if (prev.kind === "[" && kind === "Name" && (token.value === "group" || token.value === "endgroup")) parts.push(" ");
      else if (prev.kind === "..." && kind === "Name") parts.push(token.value === "on" ? " " : "");
      else if (!["(", ")", "]", "}", ":", "!"].includes(kind) && !["(", "[", "{"].includes(prev.kind)) parts.push(" ");
    }
    if (kind === "{" && braces.has(token)) depth++;
    if (depth > 64) return { code: source };
    if ((kind === "$" || kind === "@") && token.next.kind === "Name" && token.end === token.next.start) token = token.next;
    parts.push(paint(tones.get(token) ?? tokens[kind] ?? "90", source.slice(start, token.end)));
    if (token === inlineUntil) inlineUntil = undefined;
    else if (layout && depth > 1 && kind === "{" && braces.has(token) && !inlineUntil) inlineUntil = inlineEnd(token, source, parts);
  }
  if (!layout) parts.push(source.slice(doc.loc.endToken.prev.end));
  return { title, code: parts.join("") };
}

export function graphqlLog({ group, graphql, operationName, input, jq, output }) {
  const { title, code } = highlightGraphQL(graphql, operationName);
  const heading = title ? `${group} ${paint("36", title.slice(0, 160))}` : group;
  const filter = jq && `${paint("90", "|")} ${paint("36", "jq")} ${require("./jq-log.mjs").highlightJq(jq)}`;
  const body = [[code, input, filter].filter(Boolean).join("\n"), output].filter(Boolean).join("\n\n");
  return [heading, body, "::endgroup::\n"].filter(Boolean).join("\n");
}
