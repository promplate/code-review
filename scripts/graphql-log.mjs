import { parse, visit } from "./vendor/graphql.mjs";

const names = {
  OperationDefinition: "1;36", FragmentDefinition: "1;32", FragmentSpread: "1;32", Variable: "95", Directive: "1;95", DirectiveDefinition: "1;95",
  Argument: "94", ObjectField: "94", InputValueDefinition: "94", FieldDefinition: "36", EnumValueDefinition: "93",
};
const tokens = { Name: "35", Int: "33", Float: "33", String: "32", BlockString: "32", "...": "1", "!": "1", "=": "1", "&": "1", "|": "1" };
const paint = (tone, text) => `\x1b[${tone}m${text}\x1b[0m`;

// print(ast) 会丢掉注释并改写字符串。AST 只决定角色和换行，文本从原始 token 链取。
export function highlightGraphQL(source) {
  if (!source || Buffer.byteLength(source) > 32768) return { code: source };
  let doc;
  // 仅限制字节数仍会让密集的嵌套列表产生数万个带颜色的标点。
  try { doc = parse(source, { maxTokens: 16384 }); }
  catch { return { code: source }; } // 工具调用本身可能因查询不完整而失败。

  const operation = doc.definitions.find(node => node.kind === "OperationDefinition");
  const title = operation?.name?.value ?? operation?.selectionSet.selections.find(node => node.kind === "Field")?.name.value;
  const layout = doc.definitions.every(node => node.kind === "OperationDefinition" || node.kind === "FragmentDefinition");
  const tones = new Map(), braces = new Set(), selections = new Set();
  visit(doc, {
    Name(node, key, parent) {
      const tone = parent.kind === "Field" ? (key === "alias" ? "1;34" : node.value.startsWith("__") ? "1;94" : "36") : names[parent.kind] ?? "1;33";
      tones.set(node.loc.startToken, tone);
    },
    EnumValue(node) { tones.set(node.loc.startToken, "93"); },
    BooleanValue(node) { tones.set(node.loc.startToken, "1;35"); },
    NullValue(node) { tones.set(node.loc.startToken, "1;35"); },
    SelectionSet(node) {
      braces.add(node.loc.startToken);
      braces.add(node.loc.endToken);
      for (const field of node.selections) selections.add(field.loc.startToken);
    },
  });

  const parts = [];
  let depth = 0;
  for (let token = doc.loc.startToken.next; token.kind !== "<EOF>"; token = token.next) {
    const { prev, start, kind } = token;
    const gap = source.slice(prev.end, start);
    const close = kind === "}" && braces.has(token);
    if (close) depth--;
    if (!layout) parts.push(gap);
    else if (prev.kind !== "<SOF>") {
      // 逗号属于 GraphQL 忽略的空白，不在 token 链里。
      if (gap.includes(",")) parts.push(paint("90", gap.replace(/[^,]/g, "")));
      if (kind === "Comment" && !gap.includes("\n")) parts.push(" ");
      else if (close || selections.has(token) || kind === "Comment" || prev.kind === "Comment") parts.push("\n", "  ".repeat(depth));
      else if (!depth && prev.kind === "}" && braces.has(prev)) parts.push("\n\n");
      // 收紧列表空白不能让 Actions 在去掉 ANSI 后读到新的分组标记。
      else if (prev.kind === "[" && kind === "Name" && (token.value === "group" || token.value === "endgroup")) parts.push(" ");
      else if (prev.kind === "..." && kind === "Name") parts.push(token.value === "on" ? " " : "");
      else if (!["(", ")", "]", "}", ":", "!"].includes(kind) && !["(", "[", "{"].includes(prev.kind)) parts.push(" ");
    }
    if (kind === "{" && braces.has(token)) depth++;
    if (depth > 64) return { code: source };
    if ((kind === "$" || kind === "@") && token.next.kind === "Name" && token.end === token.next.start) token = token.next;
    parts.push(paint(tones.get(token) ?? tokens[kind] ?? "90", source.slice(start, token.end)));
  }
  if (!layout) parts.push(source.slice(doc.loc.endToken.prev.end));
  return { title, code: parts.join("") };
}

export function graphqlLog({ group, graphql, input, output }) {
  const { title, code } = highlightGraphQL(graphql);
  const heading = title ? `${group} ${paint("1;36", title.slice(0, 160))}` : group;
  const body = [[code, input].filter(Boolean).join("\n"), output].filter(Boolean).join("\n\n");
  return [heading, body, "::endgroup::\n"].filter(Boolean).join("\n");
}
