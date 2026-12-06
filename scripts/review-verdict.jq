if length != 1 or (.[0] | type) != "object" then
  "Return exactly one JSON review object."
else
  .[0] |
  if (.summary | type) != "string" then
    "Return the summary field as a string."
  elif (.commits | type) != "array" or (.commits | length) == 0 then
    "Return a nonempty commits array."
  elif any(.commits[]; .conclusion != "success" and .conclusion != "failure") then
    "Each commit conclusion must be success or failure."
  elif all(.commits[]; .sha != env.HEAD_SHA) then
    "Include the exact reviewed head SHA in commits."
  elif (.conclusion == "failure" or any(.commits[]; .sha == env.HEAD_SHA and .conclusion == "failure"))
    and ((.summary | test("\\S")) | not)
    and all(.annotations[]?; .level != "failure") then
    "A failure needs a nonblank summary naming the blocking behavior, or a failure-level annotation for a verified blocker."
  else
    ""
  end
end
