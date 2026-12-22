# Shared syntax highlighting for the live review log. Every filter here must compile on jq 1.6
# and is loaded by the log filters with `jq -L scripts`.
def paint($tone; $text):
  if $tone == null or $tone == "" then $text else "\u001b[\($tone)m\($text)\u001b[0m" end;

# Colour matches of a named-capture regex, leaving bytes between matches untouched.
def scan($pattern; $tones):
  . as $text
  | (reduce (match($pattern; "g")) as $token
      ({ at: 0, parts: [] };
        . as $state
        | ($token | [.captures[] | select(.name != null and .string != null) | .name][0]) as $kind
        | .parts += ((if $token.offset > $state.at then [$text[$state.at:$token.offset]] else [] end)
          + [paint($tones[$kind]; $token.string)])
        | .at = $token.offset + $token.length
      )) as $result
  | ($result.parts + (if $result.at < ($text | length) then [$text[$result.at:]] else [] end)) | join("");

# Highlighters take one string; strip trailing spaces before colouring so escapes never hide them.
def trim_lines: gsub("(?m)[ \t]+$"; "");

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
def shell_title: if utf8bytelength <= 16384 then gsub("\r"; "") | gsub("(?m)[ \t]+$"; "") | shell else . end;

# GraphQL operations: comments grey, strings green, variables cyan, keywords magenta, types cyan, numbers yellow.
def graphql:
  trim_lines | scan(
    "(?<comment>#[^\\n]*)"
    + "|(?<block>\"\"\"[\\s\\S]*?\"\"\")"
    + "|(?<str>\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\"?)"
    + "|(?<var>\\$[A-Za-z_][A-Za-z0-9_]*)"
    + "|(?<keyword>(?<![\\w$])(?:query|mutation|subscription|fragment|on|true|false|null)(?![\\w]))"
    + "|(?<type>(?<![\\w$])[A-Z][A-Za-z0-9_]*(?![\\w]))"
    + "|(?<number>-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)"
    + "|(?<directive>@[A-Za-z_][A-Za-z0-9_]*)";
    {comment: "90", block: "32", str: "32", var: "36", keyword: "35", type: "36", number: "33", directive: "33"});

# YAML blocks: keys cyan, strings green, keywords magenta, numbers yellow, comments grey and markers yellow.
def yaml:
  trim_lines | scan(
    "(?m)"
    + "(?<quote>'[^'\\n]*'?)"
    + "|(?<dquote>\"(?:[^\"\\\\\\n]|\\\\[^\\n])*\"?)"
    + "|(?<comment>(?:^[ \\t]*|[ \\t]+)\\K#[^\\n]*)"
    + "|(?<listkey>^[ \\t]*-[ \\t]+\\K[^ \\t#:\\n][^:\\n]*?)(?=:(?:[ \\t]|$))"
    + "|(?<key>^[ \\t]*\\K[^ \\t#:\\n][^:\\n]*?)(?=:(?:[ \\t]|$))"
    + "|(?<dash>^[ \\t]*\\K-(?=[ \\t]))"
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
  elif $language == "graphql" then if utf8bytelength <= 32768 then graphql else . end
  elif $language == "yaml" then if utf8bytelength <= 32768 then yaml else . end
  elif $language == "jq" then if utf8bytelength <= 32768 then jq_filter else . end
  else . end;
