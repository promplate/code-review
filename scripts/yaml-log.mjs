import { Parser } from "./vendor/yaml.mjs";

const tones = {
  comment: "90", anchor: "33", alias: "33", tag: "33", "block-scalar-header": "33", "doc-start": "35", "doc-end": "35",
  "single-quoted-scalar": "32", "double-quoted-scalar": "32", "map-value-ind": "90", "seq-item-ind": "90", "explicit-key-ind": "90",
  "flow-map-start": "90", "flow-map-end": "90", "flow-seq-start": "90", "flow-seq-end": "90", comma: "90",
};

function scalar(value) {
  if (/^(?:true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/.test(value)) return "35";
  if (/^(?:0x[\da-fA-F]+|0o[0-7]+|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)$/.test(value)) return "33";
}

// Colour spans in the original text without resolving aliases or rewriting keys and values.
export function highlightYAML(source) {
  let output = "", cursor = 0;
  function paint(start, text, tone) {
    if (!tone || !text) return;
    // On malformed input the parser may return tokens out of order without an error node.
    if (start < cursor) throw new Error("Overlapping YAML spans");
    const end = start + text.length;
    output += source.slice(cursor, start) + source.slice(start, end).replace(/[^\n]+/g, `\x1b[${tone}m$&\x1b[0m`);
    cursor = end;
  }
  function walk(node, key = false) {
    if (!node) return;
    if (Array.isArray(node)) { for (const token of node) walk(token); return; }
    if (node.type === "error") throw new Error(node.message);
    if (node.type === "block-scalar") {
      walk(node.props);
      const last = node.props.at(-1);
      paint(last.offset + last.source.length, node.source, "32");
    } else if (node.source != null) {
      paint(node.offset, node.source, key ? "36" : node.type === "scalar" ? scalar(node.source) : tones[node.type]);
    } else {
      walk(node.start);
      walk(node.key, true);
      walk(node.sep);
      walk(node.value);
      walk(node.items);
    }
    walk(node.end);
  }
  try { for (const token of new Parser().parse(source)) walk(token); }
  catch { return source; }
  return output + source.slice(cursor);
}
