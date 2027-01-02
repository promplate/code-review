# Review broker protocol

The [action](../action.yml) requires a token exchange and a live event stream. Custom tasks skip the stream. Replay and snapshot endpoints are optional. [Hosted reviews](../README.md#hosted-execution) use the same stream with host-supplied credentials.

## Exchange credentials

Set `with.broker` to an HTTPS origin without a trailing slash. With `id-token: write`, the [job](../scripts/oidc.sh) requests that exact audience. Every POST from the action carries `Authorization: Bearer <GitHub Actions OIDC token>`. Verify the signature, issuer, audience and validity period, then authorize the repository and workflow from the signed claims.

`POST /token` has an empty body by default. `X-Review-Target` is a routing hint, `pull_request` for PR reviews and `other` otherwise. Return HTTP 200 with `{"skip":true}` to skip this invocation or the following JSON to run it.

```json
{
  "token": "<installation token>",
  "expires_at": "2030-01-01T01:00:00Z",
  "bot": "example[bot]",
  "events_url": "https://broker.example/events?sig=example"
}
```

Limit the [App token](../README.md#options) to the authorized repository. Omit `workflows` and keep **Actions** write access on the broker. Return the App login in `bot` and a UTC expiry in whole seconds as shown.

With `token-permissions`, each exchange instead posts a JSON body such as `{"permissions":{"contents":"read"}}`. Treat this nonempty map as the complete request, not overrides of the default. Accept only `read` or `write` within both the installation and the broker's review policy. Reject invalid or unavailable permissions rather than falling back to the default. Verify GitHub's grant and include the confirmed `permissions` map in the response, excluding implicit `metadata: read`. The action refuses to save a scoped token without an exact match, including from an older broker.

The action refreshes the token after 90% of its remaining lifetime but reuses the original `events_url` throughout the run. Keep this signed URL, tokens and keys secret.

## Stream webhooks

The [subscriber](../scripts/subscribe.sh) sends `HEAD` to `events_url` before reading GitHub state. Include a query string and allow `GET` to append `&pr=<number>&sha=<head>&run=<run-id>&review_replay=1`. `pr` may be empty. Authorize the repository independently of these hints. The [hooks](../scripts/review-hook.jq) also need new heads and related issues.

Return `200 OK` and `Content-Type: text/event-stream` on `GET`. End each frame with a blank line and flush it. Send `: ping` comments every 15 seconds when idle. A silent minute triggers a reconnect with up to 30 seconds of backoff. The [parser](../scripts/sse-frames.awk) accepts allowlisted `X-Review-Error` codes on HTTP 500 and 503.

Verify the webhook signature and repository. Send the [envelope](../scripts/sse-frame.jq) on one `data: ` line. Use the GitHub event name for `event`, Unix milliseconds for `receivedAt` and the webhook JSON **string** for `body`. Set `writer` to `true` only after verifying the sender's repository write access.

Keep `delivery` stable across retries and replay. Prefer `webhook:<X-GitHub-Delivery>` for every event. The [shared activity logic](../scripts/activity.mjs) matches workflow triggers and live events using the original payload, including the full text of edits. A delivery ID distinguishes repeated edits within one second and pushes that return to an earlier head. Brokers that reuse five-field hashes must preserve the original `receivedAt` on replay.

For events the [hook](../scripts/review-hook.jq) admits, the reviewer pairs a queued trigger with a webhook using the actor, full subject, change details and timestamp from the original payload. Actions and hosted jobs with only a legacy hash use the same rule. PR changes use `updated_at`, thread resolutions use the thread or PR timestamp, and check completions use `completed_at`. A queued `ready_for_review` can match a published receipt even after the PR returns to draft. Marking the same head ready again with a later timestamp still starts a review.

Hosted schedulers that reuse delivery hashes should supply a distinct `REVIEW_RUN_ID` per occurrence and keep it stable across retries. Without it, the hash alone cannot prove a retry.

This does not expand the subscription. On the active issue, the hook accepts `issue_comment` events only. A label change on that issue cannot produce a live receipt.

Only one matching receipt from the other source can establish a pair. Missing timestamps, a later undated change or multiple candidates for that object in the same second leave a queued workflow runnable. An unversioned trigger can still suppress an identical first live copy in its own prompt. A skipped run saves no new receipt, so two identical transitions within one second can be indistinguishable if only one reached the reviewer. Distinct webhook deliveries always retain their own IDs.

## Replay on reconnect

On `HEAD`, return `200 OK` with the current repository cursor in `X-Review-Replay-Cursor`. Use `r1:<epoch>:<sequence>` with an epoch matching `[0-9a-f-]+` and a decimal sequence starting at `0` without leading zeros. Change the epoch if continuity is lost.

The first `GET` sends that cursor as `Last-Event-ID`. Echo it in `X-Review-Replay-Cursor` and replay every later event in order. Without a requested cursor, advertise the current tip and start there. Here a client requesting `r1:abcd:7` catches up through event 8.

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream
X-Review-Replay-Cursor: r1:abcd:7

id: r1:abcd:8
event: status
data: {"receivedAt":1893456000000,"event":"status","delivery":"1bb76f672595e3d4de60b0fb1d26e83c4768512b","writer":false,"body":"{\"id\":17,\"sha\":\"1111111111111111111111111111111111111111\",\"state\":\"success\",\"context\":\"build\"}"}

event: replay_ready
data: r1:abcd:8

```

The SSE `id` advances by one per webhook in the same epoch, including live events. Send `replay_ready` once per connection, even for an empty backlog, with the last cursor as plain text and no `id`. Continue live delivery without a gap.

On reconnect the runner resumes from the last fully written frame, discarding partial frames. For invalid or expired cursors return `409` or `410` before streaming. Either response, a sequence gap or a mismatched baseline fails the run. [Publication requires](../scripts/replay-guard.sh) a quiet Stop scan after catch-up on the same connection.

The runner retries a transient `HEAD` failure once when possible. If `HEAD` yields no cursor, replay starts at the first `GET` advertising one. Activity before that subscription can be missed. For live-only delivery, omit the cursor header from both responses. The runner may prompt the model to reconcile missed activity on GitHub. [Replay reconnects](../scripts/replay.test.ts) deliver recovered webhooks silently.

## Optional snapshot endpoints

- `POST /snapshot-key` takes an empty body. Return HTTP 200 with `{"key":"<base64>"}` encoding 32 bytes. Keep the key stable per numeric repository ID. The [client](../scripts/snapshot-crypto.ts) still needs it to restore encrypted snapshots after encryption is disabled. Key failures never permit plaintext fallback.
- `POST /prune-snapshots` receives `{"saved":123,"older":[120,121]}` after an artifact upload. Verify the saved artifact is available and [candidates](../scripts/session-artifacts.sh) are older snapshots of the same session and repository before deleting any. The action prints the response body to the job log and tolerates cleanup failures.
