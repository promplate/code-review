# Turns `codex exec --json` output into a readable log: shell commands folded with their output, other tool names, and Codex's messages.
# Exec reports shell commands as `<shell> -c <script>` or `-lc`, with the script quoted as a single shell word.
include "highlight";
def script: sub("^\\S+ -l?c "; "") | if startswith("'") then .[1:-1] elif startswith("\"") then .[1:-1] | gsub("\\\\(?<c>[\\s\\S])"; .c) else . end;
# Tool output is greyed, so what the reviewer said stands out from what its commands printed.
# The viewer ignores the faint attribute, so this uses bright black; it styles each line on its own, so every line carries its own escape.
def dim: split("\n") | map("\u001b[90m\(.)\u001b[0m") | join("\n");
# The Actions viewer can fold bracketed group tags even after the legacy prefix is broken.
# Replace literal markers in bulk and match modern commands per line so each match only copies its own line.
def escape_commands: split("\r") | join("") | split("##[") | join("#\u200b#[")
  | split("[group]") | join("[\u200bgroup]") | split("[endgroup]") | join("[\u200bendgroup]")
  | if test("::") then split("\n") | map(gsub("^(?<prefix>(?:\\s|\u001b\\[[0-9;]*m)*):(?=:)"; "\(.prefix):\u200b")) | join("\n") else . end;
# Escape before colouring, too: ANSI escapes between punctuation marks can hide group markers until the viewer strips them.
def highlight_log($language): escape_commands | highlight($language);
# The dashboard colours YAML itself. In Actions, send the mux just the escaped YAML, without any error message.
def body_render: (try fromjson catch null) as $j
  | if $j != null then $j | json
    elif looks_like_yaml then escape_commands | if env.REVIEW_HOSTED == "true" or utf8bytelength > 32768 then . else {yaml: .} end
    else dim end;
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
def prose: gsub("\r"; "") | trim_lines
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
    (.item.aggregated_output | gsub("\r"; "") | rtrimstr("\n") | trim_lines) as $out
    | fold("\u001b[90m$\u001b[0m \(.item.command | script | shell_title)"; if $out == "" then "" else ($out | dim) end)
  # MCP calls fold like commands do: the title names the call and its input, the block holds the result.
  # Actions highlights GraphQL inputs. The hosted dashboard reads the original JSON arguments.
  elif .type == "item.completed" and .item.type == "mcp_tool_call" then
    .item as $call
    | ([$call.result.content[]? | select(.type == "text") | .text] | join("\n")) as $text
    | (if $text != "" then $text elif $call.result.structured_content != null then ($call.result.structured_content | tojson) else "" end | gsub("\r"; "") | trim_lines) as $body
    | (env.REVIEW_HOSTED != "true" and ($call.tool // "" | test("graphql")) and ($call.arguments | type == "object")) as $graphql
    | ($body | if $graphql then rtrimstr("\n") else . end | if length > 0 then body_render else "" end) as $result
    | ($result.yaml? // null) as $yaml
    | ([($result | strings | select(length > 0)), ($call.error | select(.) | .message | gsub("\r"; "") | trim_lines | paint("31"; .))] | join("\n")) as $out
    | "\($call.server).\($call.tool)" as $tool
    | $call.arguments
    | if $graphql then
        # A bare CR separates GraphQL tokens. Normalize it before escaping workflow commands for log-mux.
        {group: ($tool | group), graphql: ((.query | strings // "") | gsub("\r\n?"; "\n") | escape_commands | trim_lines),
         operationName: (.operationName | strings // null),
         input: ([(del((.query, .jq) | strings | select(length > 0)) | select(length > 0) | pretty(0)),
                  (.jq | strings | gsub("\\A\\s+|(?<!\\s)\\s+\\z"; "") | select(length > 0)
                   | paint("90"; "|") + " " + paint("1;36"; "jq") + " " + highlight_log("jq"))] | join("\n") | escape_commands | trim_lines),
         yaml: $yaml, output: ($out | escape_commands | trim_lines)}
      else
        (if . == null then "" else tojson | gsub("##\\["; "#​#[") end) as $args
        | (($args | length) > 160) as $long
        | ($tool + (if $args == "" then "" else " " + ($args[:160] | jsontext) + (if $long then paint("90"; "…") else "" end) end)) as $title
        | (if $long then json else "" end) as $input
        | if $yaml then {group: ($title | group), input: ($input | escape_commands), yaml: $yaml, output: ($out | escape_commands | trim_lines)}
          else fold($title; [$input, $out] | map(select(length > 0)) | join("\n")) end
      end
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
  # Some tools only emit a completion. Code Mode's bare exec name says nothing about the operation.
  # Collaboration tools outside the typed collab item keep the namespace prefix glued to their name.
  elif .type == "item.completed" and .item.type == "tool_call" then
    (.item.tool | strings | select(. != "exec" and test("\\S"))
      | if test("^collaboration\\S") then "\u001b[95mcollaboration\u001b[0m \(ltrimstr("collaboration"))" else . end | escape_commands)
  # A sub-agent reports its activity as a started item whose completion repeats the same kind.
  elif .type == "item.started" and .item.type == "sub_agent_activity" then
    ("\u001b[95msub-agent\u001b[0m" + (if (.item.kind // "") != "" then " \(.item.kind)" else "" end) | escape_commands)
  elif .type == "item.started" and (.item.type | IN("agent_message", "reasoning", "command_execution", "mcp_tool_call", "file_change", "web_search", "todo_list", "collab_tool_call", "tool_call", "sub_agent_activity") | not) then (.item.tool // .item.type | escape_commands)
  else empty end
# The live log view paints a band behind lines that carry only whitespace, and copied logs keep it; emit no trailing spaces.
| if type == "string" then gsub("\r"; "") | trim_lines | rtrimstr("\n") + "\n" else . end
