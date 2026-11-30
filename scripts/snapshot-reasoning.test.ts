import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneSnapshotReasoning } from "./snapshot-reasoning";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", b = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", c = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const row = (type: string, payload: any, ending = "\n", extra: Record<string, unknown> = {}) => JSON.stringify({ timestamp: "2026-11-24T00:00:00Z", type, ...extra, payload }) + ending;
const meta = (id: string, base?: any) => row("session_meta", { id, history_mode: "paginated", ...(base ? { history_base: base } : {}) });
const reasoning = (label: string) => ({ type: "reasoning", id: `rs_${label}`, summary: [{ type: "summary_text", text: `summary ${label}` }], content: [{ type: "reasoning_text", text: `body ${label}` }], encrypted_content: `opaque_${label}` });
const message = { type: "message", role: "user", content: [{ type: "input_text", text: "Continue." }] };
const compact = (label: string, extra = {}) => row("compacted", { message: "", replacement_history: [message], window_number: 1, guardian_history: [reasoning(label)], ...extra });
function fixture(id: string, rows: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "snapshot-reasoning-")); directories.push(directory);
  const file = write(directory, id, rows);
  return { directory, file, before: readFileSync(file), rows };
}
function write(directory: string, id: string, rows: string[]) {
  const file = join(directory, `rollout-2026-11-24T00-00-00-${id}.jsonl`);
  writeFileSync(file, rows.join("")); return file;
}
const records = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n").map(value => JSON.parse(value));
const sizes = (bytes: Buffer) => bytes.toString("utf8").split(/(?<=\n)/).filter(Boolean).map(line => Buffer.byteLength(line));

test("clears only obsolete reasoning bodies, preserving current checkpoints and every byte position", async () => {
  const completed = (label: string) => row("event_msg", { type: "item_completed", turn_id: "turn", item: { type: "Reasoning", id: label, summary_text: [`summary ${label}`], raw_content: [`raw ${label}`] } });
  const old = row("response_item", { ...reasoning("旧正文🙂"), guardian_metadata: { ordinal: "keep-number" } }, "\r\n")
    .replace('"keep-number"', "9007199254740993");
  const rows = [meta(a), row("response_item", message), old, completed("old-event"), compact("old-guardian"),
    compact("live-guardian"), row("response_item", reasoning("live")), completed("live-event")];
  const f = fixture(a, rows), keepFrom = Buffer.byteLength(rows.slice(0, 5).join(""));
  utimesSync(f.file, 1_700_000_000, 1_700_000_001);
  const times = statSync(f.file);
  const result = await pruneSnapshotReasoning(f.directory), after = readFileSync(f.file), parsed = records(f.file);
  expect(result).toMatchObject({ files: 1, records: 3 });
  expect(result.bytesRemoved).toBeGreaterThan(100);
  expect(sizes(after)).toEqual(sizes(f.before));
  expect(after.subarray(keepFrom)).toEqual(f.before.subarray(keepFrom));
  expect(after.toString()).toContain('"ordinal":9007199254740993');
  expect(after.toString()).not.toContain("summary 旧正文🙂");
  expect(after.toString()).toContain("rs_旧正文🙂");
  expect(parsed[2].payload).toMatchObject({ summary: [], content: null, encrypted_content: null });
  expect(parsed[3].payload.item).toMatchObject({ id: "old-event", summary_text: [], raw_content: [] });
  expect(parsed[4].payload.guardian_history[0]).toMatchObject({ id: "rs_old-guardian", summary: [], content: null, encrypted_content: null });
  expect(parsed[1]).toEqual(JSON.parse(rows[1]));
  expect(statSync(f.file).mtimeMs).toBe(times.mtimeMs);
  expect(await pruneSnapshotReasoning(f.directory)).toEqual({ files: 0, records: 0, bytesRemoved: 0 });
  expect(readFileSync(f.file)).toEqual(after);
});

test("clears obsolete tool output bodies in their own wire shapes, preserving every byte position", async () => {
  const output = (type: string, value: any, extra: Record<string, unknown> = {}) => row("response_item", { type, call_id: `call-${type}`, output: value }, "\n", extra);
  const item = (kind: string, value: any) => row("event_msg", { type: kind, thread_id: a, turn_id: "turn", started_at_ms: 0, completed_at_ms: 0, item: value });
  const failed = { content: [{ type: "text", text: "protocol error" }], isError: true };
  const deep = (() => { let value: any = {}; for (let i = 0; i < 122; i++) value = [value]; return value; })();
  const usage = { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 2 };
  const rows = [
    meta(a),
    output("custom_tool_call_output", "stdout ".repeat(200), { ordinal: 7 }),
    output("function_call_output", [{ type: "input_text", text: "result ".repeat(200) }]),
    item("item_completed", { type: "CommandExecution", id: "exec-1", command: ["echo", "hi"], cwd: "file:///tmp", parsed_cmd: [], source: "agent", status: "completed", aggregated_output: "line\n".repeat(200) }),
    item("item_completed", { type: "McpToolCall", id: "mcp-1", server: "srv", tool: "js", arguments: {}, status: "completed", result: { content: [{ type: "text", text: "x".repeat(500) }], isError: false } }),
    item("item_started", { type: "CommandExecution", id: "exec-2", command: ["echo"], cwd: "file:///tmp", parsed_cmd: [], source: "agent", status: "in_progress", aggregated_output: "NO" }),
    item("item_completed", { type: "FunctionCallOutput", id: "out-1", name: "exec", output: "tool ".repeat(200) }),
    item("item_completed", { type: "McpToolCall", id: "mcp-2", server: "srv", tool: "js", arguments: {}, status: "failed", result: failed }),
    item("item_completed", { type: "McpToolCall", id: "mcp-3", server: "srv", tool: "js", arguments: {}, status: "completed", result: { content: "invalid" } }),
    item("item_completed", { type: "DynamicToolCall", id: "dyn-1", tool: "lookup", arguments: {}, status: "completed", content_items: [{ type: "inputText", text: "dyn ".repeat(100) }, { type: "inputImage", imageUrl: "image" }, { type: "inputAudio", audioUrl: "audio" }] }),
    item("item_completed", { type: "McpToolCall", id: "mcp-4", server: "srv", tool: "js", arguments: {}, status: "completed", result: { content: [{ arbitrary: true }], isError: false, _meta: "x" } }),
    item("item_completed", { type: "McpToolCall", id: "mcp-5", server: "srv", tool: "js", arguments: {}, status: "completed", result: { content: [deep] } }),
    output("function_call_output", [{ type: "input_text", text: 42 }]),
    item("item_completed", { type: "FutureTool", id: "future", aggregated_output: "keep me" }),
    row("token_usage_record", { thread_id: a, turn_id: "turn", session_id: a, root_turn_id: "root", response_id: "response", usage, turn_token_usage: usage, thread_token_usage: usage }),
    compact("current"),
  ];
  const f = fixture(a, rows), checkpoint = rows.at(-1)!;
  const result = await pruneSnapshotReasoning(f.directory), after = readFileSync(f.file), parsed = records(f.file);
  expect(result).toMatchObject({ files: 1, records: 8 });
  expect(result.bytesRemoved).toBeGreaterThan(1000);
  expect(sizes(after)).toEqual(sizes(f.before));
  expect(after.subarray(-Buffer.byteLength(checkpoint))).toEqual(Buffer.from(checkpoint));
  expect(parsed[1].payload.output).toBe("");
  expect(parsed[1].ordinal).toBe(7);
  expect(parsed[2].payload.output).toEqual([]);
  expect(parsed[3].payload.item.aggregated_output).toBeNull();
  expect(parsed[4].payload.item.result).toBeNull();
  expect(parsed[5].payload.item.aggregated_output).toBe("");
  expect(parsed[6].payload.item.output).toBe("");
  expect(parsed[7].payload.item.result).toEqual(failed);
  expect(parsed[8].payload.item.result).toEqual({ content: "invalid" });
  expect(parsed[9].payload.item.content_items).toEqual([]);
  expect(parsed[10].payload.item.result).toBeNull();
  expect(parsed[11].payload.item.result).toEqual({ content: [deep] });
  expect(parsed[12].payload.output).toEqual([{ type: "input_text", text: 42 }]);
  expect(parsed[13].payload.item.aggregated_output).toBe("keep me");
  expect(parsed[14]).toEqual(JSON.parse(rows[14]));
  expect(await pruneSnapshotReasoning(f.directory)).toEqual({ files: 0, records: 0, bytesRemoved: 0 });
  expect(readFileSync(f.file)).toEqual(after);
});

test.each([
  { type: "DynamicToolCall", id: "dyn", tool: "lookup", arguments: {}, status: "completed", content_items: [{ type: "input_text", text: "keep" }] },
  { type: "DynamicToolCall", id: "dyn", tool: "lookup", arguments: {}, status: "completed", content_items: [{ type: "inputImage", imageUrl: 42 }] },
  { type: "Reasoning", id: "rs", summary_text: [42], raw_content: [] },
])("preserves an undecodable $type event before the checkpoint", async item => {
  const event = row("event_msg", { type: "item_started", thread_id: a, turn_id: "turn", started_at_ms: 0, item });
  const f = fixture(a, [meta(a), event, compact("current")]);
  expect((await pruneSnapshotReasoning(f.directory)).records).toBe(0);
  expect(readFileSync(f.file)).toEqual(f.before);
});

test("clears tool output inside superseded checkpoints while leaving the live one intact", async () => {
  const historic = { type: "function_call_output", call_id: "old", output: "old ".repeat(500) };
  const invalid = { type: "function_call_output", call_id: "bad", output: [{ type: "input_text", text: 42 }] };
  const current = { type: "custom_tool_call_output", call_id: "live", output: [{ type: "input_text", text: "live" }] };
  const oldCheckpoint = compact("old", { replacement_history: [message, historic, invalid] });
  const liveCheckpoint = compact("live", { replacement_history: [message, current] });
  const f = fixture(a, [meta(a), oldCheckpoint, row("response_item", message), liveCheckpoint]);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ files: 1, records: 1 });
  const parsed = records(f.file), after = readFileSync(f.file);
  expect(parsed[1].payload.replacement_history[1].output).toBe("");
  expect(parsed[1].payload.replacement_history[2].output).toEqual([{ type: "input_text", text: 42 }]);
  expect(parsed[1].payload.guardian_history[0].summary).toEqual([]);
  expect(parsed[3].payload.replacement_history[1].output).toEqual([{ type: "input_text", text: "live" }]);
  expect(sizes(after)).toEqual(sizes(f.before));
  expect(after.subarray(-Buffer.byteLength(liveCheckpoint))).toEqual(Buffer.from(liveCheckpoint));
});

test("an early fork preserves its parent's earlier checkpoint and suffix, across inherited parents", async () => {
  const parentRows = [meta(a), row("response_item", reasoning("discard")), compact("first"), row("response_item", reasoning("fork-needs")),
    compact("latest"), row("response_item", reasoning("parent-live"))];
  const f = fixture(a, parentRows), cutoff = Buffer.byteLength(parentRows.slice(0, 4).join(""));
  const childRows = [meta(b, { thread_id: a, end_byte_offset: cutoff, end_ordinal_exclusive: 4 }), row("response_item", reasoning("child-live"))];
  const child = write(f.directory, b, childRows);
  const grandchild = write(f.directory, c, [meta(c, { thread_id: b, end_byte_offset: Buffer.byteLength(childRows.join("")), end_ordinal_exclusive: 6 }), compact("grandchild")]);
  const childBefore = readFileSync(child), grandchildBefore = readFileSync(grandchild);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ files: 1, records: 1 });
  expect(records(f.file)[1].payload.encrypted_content).toBeNull();
  expect(records(f.file)[3].payload.encrypted_content).toBe("opaque_fork-needs");
  expect(readFileSync(child)).toEqual(childBefore);
  expect(readFileSync(grandchild)).toEqual(grandchildBefore);
  expect(readFileSync(f.file).subarray(Buffer.byteLength(parentRows.slice(0, 2).join("")))).toEqual(f.before.subarray(Buffer.byteLength(parentRows.slice(0, 2).join(""))));
});

test.each(["x", "xy"])("clears a short obsolete reasoning body %s without moving its checkpoint", async body => {
  const old = row("response_item", { type: "reasoning", summary: [], encrypted_content: body });
  const f = fixture(a, [meta(a), old, compact("current")]);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ records: 1 });
  expect(records(f.file)[1].payload.encrypted_content).toBe("");
  expect(sizes(readFileSync(f.file))).toEqual(sizes(f.before));
});

test.each(["none", "incomplete", "legacy", "malformed", "partial", "rollback"])("preserves %s history instead of guessing a boundary", async kind => {
  const rows = [meta(a), row("response_item", reasoning("old"))];
  if (kind !== "none") rows.push(compact("earlier"));
  if (kind === "incomplete") rows.push(row("response_item", reasoning("newer")), row("compacted", { message: "legacy summary" }));
  if (kind === "legacy") rows[0] = row("session_meta", { id: a });
  if (kind === "malformed") rows.push("{broken JSON}\n");
  if (kind === "partial") rows.push('{"type":"response_item"');
  if (kind === "rollback") rows.push(row("event_msg", { type: "thread_rolled_back", num_turns: 1 }));
  const f = fixture(a, rows);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ files: 0, records: 0, bytesRemoved: 0 });
  expect(readFileSync(f.file)).toEqual(f.before);
});

test("an incomplete child checkpoint requires full replay of its ancestors", async () => {
  const rows = [meta(a), row("response_item", reasoning("ancestor-needed")), compact("parent")];
  const f = fixture(a, rows);
  const child = write(f.directory, b, [meta(b, { thread_id: a, end_byte_offset: f.before.length, end_ordinal_exclusive: rows.length }),
    row("compacted", { message: "Legacy checkpoint" })]);
  const beforeChild = readFileSync(child);
  expect((await pruneSnapshotReasoning(f.directory)).skippedReason).toBeString();
  expect(readFileSync(f.file)).toEqual(f.before);
  expect(readFileSync(child)).toEqual(beforeChild);
});

test.each(["timestamp", "message", "ordinal", "metadata-count", "metadata-item", "replacement-item", "message-role", "message-text", "guardian-item", "reasoning-summary", "tool-call", "tool-output", "unknown-item", "history-sequence", "next-item-ordinal", "token-usage", "retained-context", "guardian-sources", "dynamic-tools", "verified-answers", "usage-counters", "window-allocation", "nested-namespace", "defer-loading"])("does not prune behind a JSON-valid checkpoint with invalid %s", async kind => {
  const checkpoint = JSON.parse(compact("latest"));
  if (kind === "timestamp") delete checkpoint.timestamp;
  if (kind === "message") checkpoint.payload.message = 42;
  if (kind === "ordinal") checkpoint.ordinal = -1;
  if (kind === "metadata-count") checkpoint.payload.replacement_history_metadata = [];
  if (kind === "metadata-item") checkpoint.payload.replacement_history_metadata = [null];
  if (kind === "replacement-item") checkpoint.payload.replacement_history = [null];
  if (kind === "message-role") delete checkpoint.payload.replacement_history[0].role;
  if (kind === "message-text") checkpoint.payload.replacement_history[0].content[0].text = 42;
  if (kind === "guardian-item") checkpoint.payload.guardian_history = ["invalid"];
  if (kind === "reasoning-summary") checkpoint.payload.guardian_history[0].summary = null;
  if (kind === "tool-call") checkpoint.payload.guardian_history = [{ type: "function_call", name: "exec", call_id: "call" }];
  if (kind === "tool-output") checkpoint.payload.guardian_history = [{ type: "custom_tool_call_output", call_id: "call", output: {} }];
  if (kind === "unknown-item") checkpoint.payload.replacement_history = [{ type: "future_state" }];
  if (kind === "history-sequence") checkpoint.payload.replacement_history_metadata = [{ history_sequence: "5" }];
  if (kind === "next-item-ordinal") checkpoint.payload.resume_metadata = { next_item_ordinal: "broken" };
  if (kind === "token-usage") checkpoint.payload.latest_token_usage_record = {};
  if (kind === "retained-context") checkpoint.payload.retained_context = { verified_answers: [] };
  if (kind === "guardian-sources") checkpoint.payload.replacement_history_metadata = [{ guardian_sources: [null] }];
  if (kind === "dynamic-tools") checkpoint.payload.resume_metadata = { dynamic_tools: {} };
  if (kind === "verified-answers") checkpoint.payload.retained_context = { verified_answers: [{}], incomplete: false };
  if (kind === "window-allocation") checkpoint.payload.window_id = {};
  if (kind === "nested-namespace" || kind === "defer-loading") {
    const tool = kind === "nested-namespace"
      ? { type: "namespace", name: "inner", description: "", tools: [] }
      : { type: "function", name: "lookup", description: "", inputSchema: {}, deferLoading: "false" };
    checkpoint.payload.resume_metadata = { dynamic_tools: { thread_id: a, tools: [{ type: "namespace", name: "ns", description: "", tools: [tool] }] } };
  }
  if (kind === "usage-counters") checkpoint.payload.latest_token_usage_record = {
    thread_id: a, turn_id: "turn", session_id: a, root_turn_id: "root", response_id: "response", usage: {}, turn_token_usage: {}, thread_token_usage: {},
  };
  const f = fixture(a, [meta(a), row("response_item", reasoning("still-needed")), JSON.stringify(checkpoint) + "\n"]);
  expect((await pruneSnapshotReasoning(f.directory)).skippedReason).toBeString();
  expect(readFileSync(f.file)).toEqual(f.before);
});

const usage = { input_tokens: 2, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 3 };
const usageRecord = { thread_id: a, turn_id: "turn", session_id: a, root_turn_id: "root", response_id: "response", usage, turn_token_usage: usage, thread_token_usage: usage };
const replayImage = { prepared_url_digest: [0, 255], original_data_url: "data:image/png;base64,AA==", detail: "high" };

const realtimeInput = { event_id: "e", realtime_session_id: "s", observed_at_ms: 42, source_event_ids: ["prior"] };
const allocation = { salt: "window", ordinal: 2, value: 17 };

test.each([
  ["realtime input", { replacement_history_metadata: [{ realtime_session_input: {} }] }],
  ["realtime handoff mode", { replacement_history_metadata: [{ realtime_handoff: { ...realtimeInput, handoff_id: "h", mode: "future" } }] }],
  ["realtime session end", { guardian_history: [{ ...message, guardian_metadata: { realtime_session_end_input: "true" } }] }],
  ["retained message origin", { retained_context: { verified_answers: [], incomplete: false, user_messages: [{ turn_id: "t", text: "", complete: true, origin: null }] } }],
  ["numeric previous window ID", { previous_window_id: 17 }],
  ["guardian metadata", { guardian_history: [{ ...reasoning("g"), guardian_metadata: { history_sequence: "bad" } }] }],
  ["item allocation", { replacement_history: [{ ...message, id_allocation: {} }] }],
  ["passthrough metadata", { replacement_history: [{ ...message, internal_chat_message_metadata_passthrough: "bad" }] }],
  ["digest byte", { replacement_history_metadata: [{ image_replay_sources: [{ ...replayImage, prepared_url_digest: [256] }] }] }],
  ["image detail", { replacement_history_metadata: [{ image_replay_sources: [{ ...replayImage, detail: "future" }] }] }],
  ["message phase", { retained_context: { incomplete: false, verified_answers: [], user_messages: [{ turn_id: "t", text: "", complete: true, phase: "future" }] } }],
  ["agent path", { resume_metadata: { turn_attribution: { turn_id: "t", initiating_agent_path: "relative" } } }],
  ["reserved agent name", { resume_metadata: { turn_attribution: { turn_id: "t", initiating_agent_path: "/root/root" } } }],
  ["access program", { resume_metadata: { previous_turn_settings: { model: "m", cyber_access_program: "future" } } }],
  ["token thread ID", { latest_token_usage_record: { ...usageRecord, thread_id: "bad" } }],
  ["token session ID", { latest_token_usage_record: { ...usageRecord, session_id: "bad" } }],
  ["dynamic tool owner", { resume_metadata: { dynamic_tools: { thread_id: "bad", tools: [] } } }],
  ["unpaired surrogate", { message: "\ud800" }],
] as const)("preserves history when the checkpoint has invalid %s", async (_, fields) => {
  const f = fixture(a, [meta(a), row("response_item", reasoning("needed")), compact("current", fields)]);
  expect((await pruneSnapshotReasoning(f.directory)).skippedReason).toBeString();
  expect(readFileSync(f.file)).toEqual(f.before);
});

test.each([
  ["realtime handoff", { replacement_history_metadata: [{ realtime_handoff: { ...realtimeInput, handoff_id: "h", mode: "start" }, realtime_session_input: realtimeInput }] }],
  ["window references", { first_window_id: allocation, previous_window_id: allocation }],
  ["legacy window number", { window_number: null, window_id: 17 }],
  ["optional metadata", { resume_metadata: { previous_turn_settings: null, dynamic_tools: null, turn_attribution: null },
    retained_context: { verified_answers: [], incomplete: false, accepted_file_audio: null },
    replacement_history_metadata: [{ retained_source: null, sender_user_messages: null, guardian_retained_omissions: null }] }],
  ["unknown metadata key", { resume_metadata: { ["__proto__"]: true } }],
] as const)("prunes behind a checkpoint with valid %s", async (_, fields) => {
  const checkpoint = compact("current", fields);
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), checkpoint]);
  expect((await pruneSnapshotReasoning(f.directory)).records).toBe(1);
  expect(readFileSync(f.file).subarray(-Buffer.byteLength(checkpoint))).toEqual(Buffer.from(checkpoint));
});

test.each([
  ["[".repeat(140) + "0" + "]".repeat(140), 0],
  [JSON.stringify("\ud800"), 0],
  [JSON.stringify('braces [{ and a quote "'), 1],
  ['"\\ud83d\\ude00"', 1],
] as const)("checks raw duplicate values before selecting a checkpoint", async (earlier, records) => {
  const checkpoint = compact("current").replace('"message":""', '"message":' + earlier + ',"message":""');
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), checkpoint]);
  expect((await pruneSnapshotReasoning(f.directory)).records).toBe(records);
  if (!records) expect(readFileSync(f.file)).toEqual(f.before);
});

test.each([120, 121])("respects the rollout decoder's nesting limit with a tool schema %i levels deep", async depth => {
  let schema: object = { type: "string" };
  for (let i = 0; i < depth; i++) schema = { type: "array", items: schema };
  const tools = [{ type: "function", name: "lookup", description: "", inputSchema: schema }];
  const checkpoint = compact("current", { resume_metadata: { dynamic_tools: { thread_id: a, tools } } });
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), checkpoint]);
  expect((await pruneSnapshotReasoning(f.directory)).records).toBe(depth === 120 ? 1 : 0);
  if (depth === 121) expect(readFileSync(f.file)).toEqual(f.before);
});

test.each(["1.0", "1e0"])("preserves reasoning when an integer field is written as %s", async token => {
  // JSON.stringify normalizes both tokens to 1.
  const checkpoint = compact("current").replace('"window_number":1', '"window_number":' + token);
  const f = fixture(a, [meta(a), row("response_item", reasoning("needed")), checkpoint]);
  expect((await pruneSnapshotReasoning(f.directory)).skippedReason).toBeString();
  expect(readFileSync(f.file)).toEqual(f.before);
});

test("prunes behind a checkpoint whose metadata carries its wire types", async () => {
  const checkpoint = JSON.parse(compact("latest"));
  checkpoint.payload.replacement_history_metadata = [{ history_sequence: 9, sampled_through_sequence: 7, fallback_token_limit_override: 100 }];
  checkpoint.payload.resume_metadata = { next_item_ordinal: 24, rejected_audio_file_ids: ["file"], previous_turn_settings: { model: "gpt-6", realtime_active: false } };
  checkpoint.payload.latest_token_usage_record = usageRecord;
  checkpoint.payload.guardian_history[0].guardian_metadata = { image_replay_sources: [replayImage] };
  checkpoint.payload.replacement_history[0].id_allocation = { prefix: "msg", salt: "item", ordinal: 2, value: 17 };
  checkpoint.payload.replacement_history[0].internal_chat_message_metadata_passthrough = { turn_id: "t", create_time: 1.25 };
  checkpoint.payload.resume_metadata.turn_attribution = { turn_id: "t", initiating_agent_path: "/root/agent_2" };
  checkpoint.payload.resume_metadata.previous_turn_settings.cyber_access_program = "standard";
  checkpoint.payload.retained_context = { verified_answers: [], incomplete: false, next_order: 2 };
  checkpoint.payload.window_id = { salt: "window", ordinal: 1, value: 37 };
  checkpoint.payload.resume_metadata.dynamic_tools = { thread_id: a, tools: [
    { type: "namespace", name: "ns", description: "", tools: [{ type: "function", name: "lookup", description: "", inputSchema: {}, deferLoading: true }] },
  ] };
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), JSON.stringify(checkpoint) + "\n"]);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ files: 1, records: 1 });
  expect(readFileSync(f.file)).not.toContain("summary old");
});

test("preserves multimodal checkpoint content while pruning its obsolete prefix", async () => {
  const history = [{ ...message, content: [
    { type: "input_text", text: "Keep these attachments." }, { type: "input_image", file_id: "file-image", detail: "high" },
    { type: "input_audio", audio_url: "data:audio/wav;base64,AAAA" },
  ] }, { type: "compaction", encrypted_content: "opaque-checkpoint" }];
  const checkpoint = compact("guardian", { replacement_history: history, replacement_history_metadata: [{}, {}] });
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), checkpoint]);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ files: 1, records: 1 });
  expect(readFileSync(f.file).subarray(-Buffer.byteLength(checkpoint))).toEqual(Buffer.from(checkpoint));
});

test("preserves checkpoint tool calls and structured results", async () => {
  const guardian = [
    { type: "custom_tool_call", id: "tool", name: "exec", call_id: "call", input: "run()" },
    { type: "custom_tool_call_output", call_id: "call", output: [{ type: "input_text", text: "result" }] },
    { type: "function_call", name: "lookup", call_id: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "lookup", output: "found" },
  ];
  const checkpoint = compact("guardian", { guardian_history: guardian });
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), checkpoint]);
  expect(await pruneSnapshotReasoning(f.directory)).toMatchObject({ files: 1, records: 1 });
  expect(readFileSync(f.file).subarray(-Buffer.byteLength(checkpoint))).toEqual(Buffer.from(checkpoint));
});

test.each(["missing", "mid-record", "ordinal", "cycle", "duplicate", "symlink", "compressed"])("leaves all files unchanged for a %s lineage", async kind => {
  const rows = [meta(a), row("response_item", reasoning("old")), compact("latest")];
  const f = fixture(a, rows), end = f.before.length;
  const base = { thread_id: kind === "missing" ? c : a, end_byte_offset: kind === "mid-record" ? end - 1 : end, end_ordinal_exclusive: kind === "ordinal" ? 2 : 3 };
  if (kind === "cycle") {
    // Self-reference is invalid even when its recorded endpoint exists.
    write(f.directory, b, [meta(b, { thread_id: b, end_byte_offset: 0, end_ordinal_exclusive: 0 })]);
  } else if (kind === "duplicate") {
    mkdirSync(join(f.directory, "nested")); write(join(f.directory, "nested"), a, rows);
  } else if (kind === "symlink") symlinkSync(f.file, join(f.directory, `rollout-linked-${b}.jsonl`));
  else if (kind === "compressed") writeFileSync(join(f.directory, `rollout-future-${b}.jsonl.zst`), "opaque");
  else write(f.directory, b, [meta(b, base)]);
  const result = await pruneSnapshotReasoning(f.directory);
  expect(result.skippedReason).toBeString();
  expect(result.files).toBe(0);
  expect(readFileSync(f.file)).toEqual(f.before);
});

test("does not follow a linked sessions directory", async () => {
  const f = fixture(a, [meta(a), row("response_item", reasoning("old")), compact("latest")]);
  const parent = mkdtempSync(join(tmpdir(), "snapshot-session-link-")); directories.push(parent);
  const link = join(parent, "sessions"); symlinkSync(f.directory, link);
  expect((await pruneSnapshotReasoning(link)).skippedReason).toBeString();
  expect(readFileSync(f.file)).toEqual(f.before);
});
