# Shared syntax highlighting for the live review log. Every filter here must compile on jq 1.6
# and is loaded by the log filters with `jq -L scripts`.
def paint($tone; $text):
  if $tone == null or $tone == "" then $text else "\u001b[\($tone)m\($text)\u001b[0m" end;

# Colour the named capture, leaving prefixes such as YAML indentation outside it.
def scan($pattern; $tones):
  . as $text
  | (reduce (match($pattern; "g") | .captures[] | select(.name != null and .string != null)) as $token
      ({ at: 0, parts: [] };
        . as $state
        | .parts += ((if $token.offset > $state.at then [$text[$state.at:$token.offset]] else [] end)
          + [paint($tones[$token.name]; $token.string)])
        | .at = $token.offset + $token.length
      )) as $result
  | ($result.parts + (if $result.at < ($text | length) then [$text[$result.at:]] else [] end)) | join("");

# Highlighters take one string; strip trailing spaces before colouring so escapes never hide them.
def trim_lines: gsub("(?m)(?<![ \t])[ \t]+$"; "");

# JSON values and previews keep the colours jq itself prints in a terminal.
def hkey: tojson | paint("36"; .);
def scalar: if type == "string" then tojson | paint("32"; .)
  elif type == "number" then paint("33"; tostring)
  elif type == "boolean" then paint("35"; tostring)
  else paint("90"; "null") end;
def json:
  def hstr: tojson | paint("32"; .);
  if type == "object" then "{" + (to_entries | map("\(.key | hkey):\(.value | json)") | join(",")) + "}"
  elif type == "array" then "[" + (map(json) | join(",")) + "]"
  elif type == "string" then hstr
  elif type == "number" then paint("33"; tostring)
  elif type == "boolean" then paint("35"; tostring)
  else paint("90"; "null") end;
def jsontext: scan(
  "(?<key>\"(?:[^\"\\\\]|\\\\.)*\")(?=\\s*:)|(?<str>\"(?:[^\"\\\\]|\\\\.)*\")|(?<open>\"(?:[^\"\\\\]|\\\\.)*\\\\?$)|(?<bool>\\b(?:true|false)\\b)|(?<null>\\bnull\\b)|(?<num>-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)";
  {key: "36", str: "32", open: "32", bool: "35", null: "90", num: "33"});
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

# Shell commands: the first word of each command is bold cyan; strings green, variables and
# assignments cyan, comments grey, flags yellow, keywords magenta and operators bold.
def shell_language:
  "(?<space>[ \\t]+)"
  + "|(?<newline>\\n)"
  + "|(?<squote>'[^'\\n]*'?)"
  + "|(?<dquote>\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\"?)"
  + "|(?<comment>(?:^|(?<=[ \\t\\n;|&(]))#[^\\n]*)"
  + "|(?<var>\\$(?:\\{[^}\\n]*\\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*$!-]))"
  + "|(?<assign>[A-Za-z_][A-Za-z0-9_]*=)"
  + "|(?<keyword>(?<![\\w./-])(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|in|function|select|time)(?![\\w./-]))"
  + "|(?<flag>(?<![\\w./-])(?:--[A-Za-z0-9][\\w-]*(?:=[^\\s'\"`$|;&<>()]*)?|-[A-Za-z0-9][\\w-]*))"
  + "|(?<operator>\\d*>&\\d+-?|\\d*>>?|\\d*<<?|\\|\\||&&|;;|[|;&<>()!{}])"
  + "|(?<word>[A-Za-z_./~][\\w./~%+@-]*)"
  + "|(?<other>.)";
def shell:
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
      | .parts += [paint($tone; $text)]
      | if $kind == "newline" then .expect = true | .assign = false
        elif $kind == "space" or $kind == "comment" then .assign = false
        elif $kind == "operator" then
          .expect = ($text | IN("|", "||", "&&", ";", ";;", "&", "(", "{")) | .assign = false
        # An assignment can have an empty or multi-token value. Only a leading assignment precedes a command.
        elif $kind == "assign" then .assign = true
        elif .assign then .
        elif $kind == "keyword" then
          .expect = ($tone != null and ($text | IN("if", "then", "elif", "else", "do", "while", "until", "time")))
        else .expect = false end
    )
  | .parts | join("");
# Long command titles stay plain: highlighting a huge inline script costs more than the title is worth.
def shell_title: if utf8bytelength <= 16384 then gsub("\r"; "") | trim_lines | shell else . end;

# GraphQL 的名字不靠大小写区分。保留词间空白，普通高亮不改排版，只有日志展开查询时才重新缩进。
def graphql_tokens:
  "[_A-Za-z][_A-Za-z0-9]*" as $name
  | match("(?<gap>\\s*)(?:(?<comment>#[^\\n]*)"
    + "|(?<str>\"\"\"(?:\\\\\"\"\"|(?!\"\"\")[\\s\\S])*+\"\"\"|\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\")"
    + "|(?<var>\\$\($name))|(?<directive>@\($name))|(?<key>\($name))(?=(?:\\s|#[^\\n]*\\n)*:)|(?<name>\($name))"
    + "|(?<number>-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)"
    + "|(?<operator>\\.\\.\\.|[!=&|])|(?<punct>[(){}\\[\\],:])|(?<other>\\S)|(?<tail>\\z))"; "g")
  | select(.length > 0) | .captures[0].string as $gap | .captures[1:][] | select(.string != null) | {gap: $gap, text: .string, kind: .name};

def graphql_document($layout):
  # 可执行文档中，括号内的花括号只能是输入对象，不能是字段选择集。
  def role($token):
    $token.text as $t
    | if $token.kind == "key" then if .args then "argument" elif .schema then "field" else "alias" end
      elif $token.kind != "name" then $token.kind
      elif .wantType then "type"
      elif .args then if ($t | IN("true", "false", "null")) then "literal" else "enum" end
      elif .prev == "..." then if $t == "on" then "keyword" else "fragment" end
      elif .depth > 0 then
        if .schema == "enum" then "enum" elif $t | startswith("__") then "meta" else "field" end
      elif .prevRole == "operation" then "operationName"
      elif .prev == "fragment" then "fragment"
      elif $t | IN("query", "mutation", "subscription") then "operation"
      elif $t | IN("schema", "scalar", "type", "interface", "union", "enum", "input", "directive") then "schema"
      elif $t | IN("fragment", "on", "extend", "implements", "repeatable") then "keyword"
      else "type" end;
  def spacing($t; $role; $gap):
    if ($layout | not) or .schema != null or $role == "schema" then $gap
    elif .parts == [] or $role == "tail" then ""
    elif $role == "comment" and (.afterComment | not) and ($gap | contains("\n") | not) then " "
    elif .depth == 0 and .prev == "}" and ($role == "operation" or $role == "keyword" or $t == "{") then "\n\n"
    elif .afterComment or $role == "comment" or (.args == false and
        ($t == "}" or $t == "..." or $role == "alias" or (($role == "field" or $role == "meta") and .prev != ":")))
      then "\n" + ("  " * .depth)
    # 收紧列表空白不能让 Actions 在去掉 ANSI 后读到新的 [group] 或 [endgroup]。
    elif .prev == "[" and ($t | IN("group", "endgroup")) then " "
    elif ($t | IN("(", ")", "]", "}", ",", ":", "!")) or (.prev | IN("(", "[", "{")) or (.prev == "..." and $role == "fragment") then ""
    else " " end;
  {operation: "35", keyword: "35", schema: "35", operationName: "1;36", field: "36", meta: "1;94", alias: "1;34", argument: "94",
   fragment: "1;32", type: "1;33", var: "95", directive: "1;95", enum: "93", literal: "1;35", number: "33", str: "32", comment: "90", operator: "1", punct: "90"} as $tones
  # 密集的批量查询会让 jq 的全局匹配耗时远超普通查询；超限时仍完整显示原文。
  | if utf8bytelength > 4096 then {code: .} else
      trim_lines as $source
      | (label $invalid | reduce ($source | graphql_tokens) as $token ({parts: [], depth: 0, args: false};
          $token.text as $t | role($token) as $role
          | if $t == "}" and (.args | not) then .depth -= 1 else . end
          | if .depth < 0 or .depth > 64 or $role == "other" then break $invalid else . end
          | .parts += [spacing($t; $role; $token.gap) + paint($tones[$role]; $t)]
          | .afterComment = ($role == "comment")
          | if .afterComment then . else
              if $role == "operationName" then .operation //= $t
              elif $role == "schema" then .schema = $t
              elif $role == "keyword" and $t == "fragment" then .inFragment = true
              elif .depth == 1 and .schema == null and (.inFragment | not) and ($role == "field" or $role == "meta") then .root //= $t
              elif $t == "(" then .args = true
              elif $t == ")" then .args = false
              elif $t == "{" and (.args | not) then .depth += 1
              elif $t == "}" and .depth == 0 and (.args | not) then .inFragment = false | .schema = null
              else . end
              | .wantType = (($t == ":" and (.prevRole == "var" or .schema != null)) or ($t == "on" and $role == "keyword") or ($t == "[" and .wantType))
              | .prev = $t | .prevRole = $role
            end)
        | select(.depth == 0 and (.args | not)) | {title: (.operation // .root), code: (.parts | join(""))}) // {code: $source}
    end;

# YAML blocks: keys cyan, strings green, keywords magenta, numbers yellow, comments grey and markers yellow.
def yaml:
  trim_lines | scan(
    "(?m)"
    + "(?<quote>'[^'\\n]*'?)"
    + "|(?<dquote>\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\"?)"
    + "|(?:^[ \\t]*|[ \\t]+)(?<comment>#[^\\n]*)"
    + "|^[ \\t]*-[ \\t]+(?<listkey>[^ \\t#:\\n][^:\\n]*?)(?=:(?:[ \\t]|$))"
    + "|^[ \\t]*(?<key>[^ \\t#:\\n][^:\\n]*?)(?=:(?:[ \\t]|$))"
    + "|^[ \\t]*(?<dash>-)(?=[ \\t])"
    + "|(?<doc>^(?:---|\\.\\.\\.)(?=[ \\t]|$))"
    + "|(?<anchor>[&*][A-Za-z0-9_-]+)"
    + "|(?<tag>![A-Za-z0-9_!-]+)"
    + "|(?<keyword>(?<![\\w.-])(?:true|false|null|yes|no|on|off)(?![\\w.-]))"
    + "|(?<number>(?<![\\w.-])-?\\d+(?:\\.\\d+)?(?![\\w.-]))"
    + "|(?<block>[|>][+-]?\\d?(?=\\s|$))"
    + "|(?<punct>[\\[\\]{},:])";
    {quote: "32", dquote: "32", comment: "90", listkey: "36", key: "36", dash: "1", doc: "35", anchor: "33", tag: "33", keyword: "35", number: "33", block: "33", punct: "1"});
# A YAML detection heuristic for untagged tool results: block structure, not just a colon in a diagnostic.
def looks_like_yaml:
  if type != "string" then false else
    ([limit(2; split("\n")[] | select(test("^[ \\t]*[^# \\t]")))]) as $lines
    | if ($lines[0] == null or $lines[1] == null) then false else
        ($lines[0] | sub("^[ \\t]+"; "")) as $first
        | ($first == "---" or ($first | test("^(?:-|(?:[\\p{L}\\d_.-]+|\"[^\"]+\"|'[^']+'):)(?:\\s|$)")))
          and (($lines[1] | sub("^[ \\t]+"; "") | test("^(?:-|(?:[\\p{L}\\d_.-]+|\"[^\"]+\"|'[^']+'):)(?:\\s|$)"))
            or (($lines[1] | test("^\\s")) and ($first | test(":\\s*[|>][+-]?$"))))
      end end;

# jq filters: comments grey, strings green, variables and paths cyan, keywords magenta and numbers yellow.
def jq_filter:
  trim_lines | scan(
    "(?<comment>#[^\\n]*)"
    + "|(?<squote>'[^'\\n]*'?)"
    + "|(?<str>\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\"?)"
    + "|(?<var>\\$[A-Za-z_][A-Za-z0-9_]*)"
    + "|(?<path>\\.[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)*)"
    + "|(?<keyword>(?<![\\w.])(?:as|def|if|then|elif|else|end|try|catch|reduce|foreach|and|or|label|break|module|import|include|true|false|null)(?![\\w]))"
    + "|(?<number>-?\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)"
    + "|(?<operator>[|=<>!+*/%?-]+)"
    + "|(?<punct>[{}()\\[\\],:;])";
    {comment: "90", squote: "32", str: "32", var: "36", path: "36", keyword: "35", number: "33", operator: "1", punct: "1"});

def highlight($language):
  if type != "string" then .
  elif $language == "shell" then shell
  elif ($language == "json" or $language == "jsontext") then if utf8bytelength <= 65536 then jsontext else . end
  elif $language == "graphql" then graphql_document(false).code
  # 这两种高亮不跨行，分批匹配可避免为每个 token 遍历整段文本的前缀。
  elif ($language == "yaml" or $language == "jq") and utf8bytelength <= 32768 then
    split("\n") | [_nwise(32) | join("\n") | if $language == "yaml" then yaml else jq_filter end] | join("\n")
  else . end;
