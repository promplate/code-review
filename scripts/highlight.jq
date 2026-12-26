# Shared syntax highlighting for the live review log. Every filter here must compile on jq 1.6
# and is loaded by the log filters with `jq -L scripts`.
def paint($tone; $text):
  if $tone == null or $tone == "" then $text else "\u001b[\($tone)m\($text)\u001b[0m" end;

# Colour only the named capture, leaving any prefix uncoloured.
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
