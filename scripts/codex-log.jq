# Turns `codex exec --json` output into a readable log: shell commands folded with their output, other tool names, and Codex's messages.
# Exec reports shell commands as `<shell> -c <script>` or `-lc`, with the script quoted as a single shell word.
def script: sub("^\\S+ -l?c "; "") | if startswith("'") then .[1:-1] elif startswith("\"") then .[1:-1] | gsub("\\\\(?<c>[\\s\\S])"; .c) else . end;
# Tool output is greyed, so what the reviewer said stands out from what its commands printed.
# The viewer ignores the faint attribute, so this uses bright black; it styles each line on its own, so every line carries its own escape.
def dim: split("\n") | map("\u001b[90m\(.)\u001b[0m") | join("\n");
# A command keeps its shell shape in the group title: the first word of each command is bold cyan,
# strings green, variables and assignments cyan, comments grey, flags yellow, keywords magenta and operators bold.
# Each token closes its own escape, so a wrapped command line carries its own colour in the viewer.
def shell_language:
  "(?<space>[ \\t]+)"
  + "|(?<newline>\\n)"
  + "|(?<squote>'[^'\\n]*'?)"
  + "|(?<dquote>\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\"?)"
  + "|(?<comment>(?:^|(?<=[ \\t\\n;|&(]))#[^\\n]*)"
  + "|(?<var>\\$(?:\\{[^}\\n]*\\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*$!-]))"
  + "|(?<assign>[A-Za-z_][A-Za-z0-9_]*=)"
  + "|(?<keyword>(?<![\\w./-])(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|in|function|select|time)(?![\\w./-]))"
  + "|(?<flag>(?<![\\w./-])(?:--[A-Za-z0-9][\\w-]*(?:=[^\\s'\"`]*)?|-[A-Za-z0-9][\\w-]*))"
  + "|(?<operator>\\d*>&\\d+-?|\\d*>>?|\\d*<<?|\\|\\||&&|;;|[|;&<>()!{}])"
  + "|(?<word>[A-Za-z_./~][\\w./~%+@-]*)"
  + "|(?<other>.)";
def shell_highlight:
  reduce (match(shell_language; "g")) as $token
    ({ parts: [], expect: true, assign: false };
      ($token | [.captures[] | select(.name != null and .string != null) | .name][0]) as $kind
      | $token.string as $text
      | (if $kind == "comment" then "90"
         elif $kind == "squote" or $kind == "dquote" then "32"
         elif $kind == "var" or $kind == "assign" then "36"
         elif $kind == "keyword" then
           if .expect or ($text | IN("then", "elif", "else", "fi", "do", "done", "esac", "in")) then "35" else null end
         elif $kind == "flag" then "33"
         elif $kind == "operator" then "1"
         elif $kind == "word" then (if .assign then null elif .expect then "1;36" else null end)
         else null end) as $tone
      | .parts += [if $tone == null then $text else "\u001b[\($tone)m\($text)\u001b[0m" end]
      | if $kind == "newline" then .expect = true | .assign = false
        elif $kind == "space" then .
        elif $kind == "comment" then .assign = false
        elif $kind == "squote" or $kind == "dquote" or $kind == "var" then
          if .assign then .assign = false else .expect = false | .assign = false end
        elif $kind == "assign" then .expect = true | .assign = true
        elif $kind == "keyword" then
          .expect = ($tone != null and ($text | IN("if", "then", "elif", "else", "do", "while", "until", "time"))) | .assign = false
        elif $kind == "flag" then
          if .assign then .assign = false else .expect = false end
        elif $kind == "operator" then
          .expect = ($text | IN("|", "||", "&&", ";", ";;", "&", "(", "{")) | .assign = false
        elif $kind == "word" then
          if .assign then .assign = false
          else (if .expect then .expect = false else . end) | .assign = false
          end
        else .expect = false | .assign = false end
    )
  | .parts | join("");
# Long titles stay plain: matching every token of a huge inline script costs more than the title is worth.
def shell_title: gsub("(?m)[ \t]+$"; "") | if length <= 16384 then shell_highlight else . end;
# The Actions viewer can fold bracketed group tags even after the legacy prefix is broken.
# Replace literal markers in bulk and match modern commands per line so each match only copies its own line.
def escape_commands: split("\r") | join("") | split("##[") | join("#\u200b#[")
  | split("[group]") | join("[\u200bgroup]") | split("[endgroup]") | join("[\u200bendgroup]")
  | if test("::") then split("\n") | map(gsub("^(?<prefix>(?:\\s|\u001b\\[[0-9;]*m)*):(?=:)"; "\(.prefix):\u200b")) | join("\n") else . end;
# JSON reads best with the colouring jq gives it in a terminal: keys, strings, numbers and literals each get a colour.
def json: def hstr: tojson | "\u001b[32m\(.)\u001b[0m";
  def hkey: tojson | "\u001b[36m\(.)\u001b[0m";
  if type == "object" then "{" + (to_entries | map("\(.key | hkey):\(.value | json)") | join(",")) + "}"
  elif type == "array" then "[" + (map(json) | join(",")) + "]"
  elif type == "string" then hstr
  elif type == "number" then "\u001b[33m\(tostring)\u001b[0m"
  elif type == "boolean" then "\u001b[35m\(tostring)\u001b[0m"
  else "\u001b[90mnull\u001b[0m" end;
# An input preview is cut mid-string, so colour the text itself rather than a parsed value; an unterminated string stays green up to the cut.
def jsontext: gsub(
  "(?<key>\"(?:[^\"\\\\]|\\\\.)*\")(?=\\s*:)|(?<str>\"(?:[^\"\\\\]|\\\\.)*\")|(?<open>\"(?:[^\"\\\\]|\\\\.)*\\\\?$)|(?<bool>\\b(?:true|false)\\b)|(?<null>\\bnull\\b)|(?<num>-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)";
  if .key then "\u001b[36m\(.key)\u001b[0m"
  elif .str then "\u001b[32m\(.str)\u001b[0m"
  elif .open then "\u001b[32m\(.open)\u001b[0m"
  elif .bool then "\u001b[35m\(.bool)\u001b[0m"
  elif .null then "\u001b[90m\(.null)\u001b[0m"
  else "\u001b[33m\(.num)\u001b[0m" end);
# A folded body is a record rather than a value in a line, so print it one field per line with the same colours.
def hkey: tojson | "\u001b[36m\(.)\u001b[0m";
def scalar: if type == "string" then tojson | "\u001b[32m\(.)\u001b[0m"
  elif type == "number" then "\u001b[33m\(tostring)\u001b[0m"
  elif type == "boolean" then "\u001b[35m\(tostring)\u001b[0m"
  else "\u001b[90mnull\u001b[0m" end;
def pretty($depth):
  (reduce range(0; $depth) as $i (""; . + "  ")) as $pad
  | if type == "object" then
      if length == 0 then "{}" else
        "{\n" + (to_entries | map($pad + "  " + (.key | hkey) + ": " + (.value | pretty($depth + 1))) | join(",\n")) + "\n" + $pad + "}"
      end
    elif type == "array" then
      if length == 0 then "[]" else
        "[\n" + (map($pad + "  " + pretty($depth + 1)) | join(",\n")) + "\n" + $pad + "]"
      end
    else scalar end;
# A result that is JSON gets the same colouring; anything else stays grey.
def body_render: (try fromjson catch null) as $j | if $j == null then dim else $j | json end;
# Keep each operation recognizable when the viewer strips ANSI colours.
def edit_mark: ({add: "\u001b[32m+\u001b[0m", update: "\u001b[33m~\u001b[0m", delete: "\u001b[31m-\u001b[0m"}[. // ""] // . // "?");
def edit_path: "\(.kind | edit_mark) \(.path)" + (if .patch.move_path then " → \(.patch.move_path)" else "" end);
# The label names the operation, in its own colour: a whole edit is `~ edit`, a new file `+ write`, a removal `- delete`.
def edit_kind($kind): if $kind == "add" then "\u001b[32m+ write\u001b[0m" elif $kind == "delete" then "\u001b[31m- delete\u001b[0m" else "\u001b[33m~ edit\u001b[0m" end;
def edit_stats: "\u001b[32m+\(.added)\u001b[0m \u001b[31m-\(.removed)\u001b[0m";
# A reset also keeps the final whitespace cleanup from trimming diff context.
def edit_line: "\(if startswith("+") then "\u001b[32m" elif startswith("-") then "\u001b[31m" else "\u001b[90m" end)\(.)\u001b[0m";
def edit_body: edit_path + (if .patch then " \(.patch | edit_stats)" + (.patch.lines | map("\n" + edit_line) | join("")) else "" end);
# Actions decodes percent escapes on the group command line. A multiline shell command continues as ordinary output.
def group: escape_commands | "::group::" + (if env.REVIEW_HOSTED == "true" then . else sub("^(?<title>[^\n]*)"; .title | gsub("%"; "%25")) end);
def fold($title; $body):
  ($body | escape_commands) as $out | ($title | group) + (if $out == "" then "" else "\n" + $out end) + "\n::endgroup::";
# Agent prose is the one thing a reviewer has to read closely, so bold blue lifts it out of the grey tool output around it.
def prose: gsub("\r"; "") | gsub("(?m)[ \t]+$"; "")
  | if . == "" then "" else split("\n") | map(if . == "" then . else "\u001b[1;34m\(.)\u001b[0m" end) | join("\n") end;
# The settled verdict is one JSON record, marked by its conclusion so it does not read as more prose.
def verdict: (. | fromjson? // null) as $v | if ($v | type) == "object" and $v.conclusion then "\u001b[1;\(if $v.conclusion == "failure" then 31 else 32 end)m\(if $v.conclusion == "failure" then "✗" else "✓" end)\u001b[0m \($v | json)" else prose end;
if type == "string" then fromjson? // {type: "error", message: .} else . end
| if .type == "error" then (.message | escape_commands)
  elif .type == "turn.failed" then (.error.message | escape_commands)
  elif .type == "item.completed" and .item.type == "agent_message" then (.item.text // "" | verdict | escape_commands)
  elif .type == "item.completed" and .item.type == "error" then (.item.text // .item.message | escape_commands)
  # Parallel commands overlap, so each is printed once it finishes, titled by its first line.
  elif .type == "item.completed" and .item.type == "command_execution" then
    (.item.aggregated_output | gsub("\r"; "") | rtrimstr("\n") | gsub("(?m)[ \t]+$"; "")) as $out
    | fold("\u001b[90m$\u001b[0m \(.item.command | script | shell_title)"; if $out == "" then "" else ($out | dim) end)
  # MCP calls fold like commands do: the title names the call and its input, the block holds the result.
  elif .type == "item.completed" and .item.type == "mcp_tool_call" then
    .item as $call
    | ($call.arguments | if . == null then "" else tojson | gsub("##\\["; "#​#[") end) as $args
    | ([$call.result.content[]? | select(.type == "text") | .text] | join("\n")) as $text
    | (if $text != "" then $text elif $call.result.structured_content != null then ($call.result.structured_content | tojson) else "" end) as $body
    | ((if $args == "" or ($args | length) <= 160 then "" else "\n" + ($call.arguments | json) end)
      + (if $body == "" then "" else "\n" + ($body | gsub("\r"; "") | gsub("(?m)[ \t]+$"; "") | body_render) end)
      + (if $call.error then "\n\u001b[31m\($call.error.message | gsub("\r"; "") | gsub("(?m)[ \t]+$"; ""))\u001b[0m" else "" end)
      | gsub("\r"; "")) as $out
    | (("\($call.server).\($call.tool)"
      + (if $args == "" then "" else " " + ($args | if length > 160 then .[0:160] else . end | jsontext) + (if ($args | length) > 160 then "\u001b[90m…\u001b[0m" else "" end) end)
      | group)
      + ($out | escape_commands)
      + "\n::endgroup::")
  # The transcript supplies patch contents for successful edits when they can be paired with the exec stream.
  elif .type == "item.completed" and .item.type == "file_change" then
    (.item.changes // []) as $changes
    | ($changes | length) as $count
    | (if $count == 0 or $count > 4 then "\($count) files"
       # A single file is named without its operation mark, but a rename still shows its destination.
       elif $count == 1 then $changes[0] | if .patch.move_path then "\(.path) → \(.patch.move_path)" else .path end
       else ($changes | map(edit_path) | join(", ")) end) as $preview
    | (if $count > 0 and all($changes[]; .patch != null) then ($changes | {added: (map(.patch.added) | add), removed: (map(.patch.removed) | add)} | " (\(edit_stats))") else "" end) as $stats
    # One label for the set only when every change is the same operation; `edit_kind` names the rest `~ edit`.
    | edit_kind(if all($changes[]; .kind == $changes[0].kind) then $changes[0].kind else null end) as $operation
    # One file is already named in the title, so its body is just the patch.
    | (if $count == 1 and $changes[0].patch != null then ($changes[0].patch.lines | map(edit_line) | join("\n"))
       else ($changes | map(edit_body) | join("\n")) end) as $body
    | fold("\($operation) \(if .item.status == "failed" then "\u001b[31m[failed]\u001b[0m " else "" end)\($preview)\($stats)"; $body)
  # A search folds its query and results; the other actions name their target instead.
  elif .type == "item.completed" and .item.type == "web_search" then
    .item as $search
    | (if $search.action.type == "open_page" then "\u001b[35mopen\u001b[0m \($search.action.url // "")"
       elif $search.action.type == "find_in_page" then
         # One page can appear in several results when the action omits its URL.
         (($search.action.url | strings | select(length > 0)) //
           ([$search.results[]? | objects | .url | strings | select(length > 0)] | unique | if length == 1 then .[0] else "" end)) as $url
         | "\u001b[35mfind\u001b[0m \($search.action.pattern // "")" + (if $url == "" then "" else " in \($url)" end)
       else "\u001b[35msearch\u001b[0m \($search.query // "")" end) as $title
    | fold($title; if (($search.results // []) | length) == 0 then "" else ($search.results | json) end)
  # A to-do list folds as one checklist at the end of the turn.
  elif .type == "item.completed" and .item.type == "todo_list" then
    fold("todo"; if ((.item.items // []) | length) == 0 then "" else (.item.items | map("- [\(if .completed then "x" else " " end)] \(.text)") | join("\n") | dim) end)
  # Collaboration has its own colour, like edits and searches: the tool, how many agents it reached, the task it carried, and their states as JSON.
  elif .type == "item.completed" and .item.type == "collab_tool_call" then
    .item as $call
    | (($call.receiver_thread_ids // []) | length) as $agents
    | fold(
        "\u001b[95mcollaboration\u001b[0m \($call.tool)"
          + (if $call.status == "failed" then " \u001b[31m[failed]\u001b[0m" else "" end)
          + (if $agents == 0 then "" else " \u001b[90m→ \($agents) agent\(if $agents == 1 then "" else "s" end)\u001b[0m" end);
        # Exec flattens the item ID into the call. Keep the parameters and agent states in the body.
        ($call | del(.id, .type, .tool, .sender_thread_id, .status) | with_entries(select(.value != null and .value != [] and .value != {}))
          | if . == {} then "{}" else pretty(0) end))
  elif .type == "item.started" and (.item.type | IN("agent_message", "reasoning", "command_execution", "mcp_tool_call", "file_change", "web_search", "todo_list", "collab_tool_call") | not) then (.item.tool // .item.type | escape_commands)
  else empty end
# The live log view paints a band behind lines that carry only whitespace, and copied logs keep it; emit no trailing spaces.
| gsub("\r"; "") | gsub("(?m)[ \t]+$"; "") | rtrimstr("\n") + "\n"
