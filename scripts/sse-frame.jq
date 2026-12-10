# One frame envelope for every producer; review-hook.jq parses exactly this shape. A delivery
# frame carries its id and receipt time so the hooks can dedupe and timestamp it, while a
# recovery frame (empty id) stays minimal. The webhook body travels as JSON text inside data, as
# it always has: the subscriber relays broker frames with the same double encoding. Every caller
# passes all five arguments because jq rejects unbound variables at compile time.
(if ($id // "") == "" then "" else "id: \($id)\n" end)
+ "event: \($event)\ndata: "
+ (if ($id // "") == "" then {event: $event, delivery: $delivery, writer: $writer, body: $body}
   else {receivedAt: (now * 1000 | floor), event: $event, delivery: $delivery, body: $body, writer: $writer} end | tojson)
+ "\n"
