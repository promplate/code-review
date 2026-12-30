# One frame envelope for every producer; review-hook.jq parses exactly this shape. A delivery
# frame carries its id and receipt time so the hooks can dedupe and timestamp it, while a
# recovery frame (empty id) stays minimal. The webhook body travels as JSON text inside data, as
# it always has: the subscriber relays broker frames with the same double encoding. Every caller
# passes all five arguments because jq rejects unbound variables at compile time.
def frame($cursor):
  (if ($cursor // "") == "" then "" else "id: \($cursor)\n" end)
  + "event: \(.event)\ndata: "
  + (if ($cursor // "") == "" then . else . + {receivedAt: (now * 1000 | floor)} end | tojson)
  + "\n";
({event: $event, delivery: $delivery, body: $body, writer: $writer} | frame($id)),
($ARGS.named.batch[]?[]
 # A legacy hash needs its original receipt time to identify an occurrence. Only batch unique webhook deliveries.
 | select((.event | test("^[a-z_0-9]+\\z")) and (.delivery | test("^webhook:[a-zA-Z0-9_-]+\\z")))
 | {event, delivery, body, writer, queued: true} | frame(.delivery))
