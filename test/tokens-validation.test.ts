import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { measureHandoff } from "../src/measurement.ts";
import {
  analyzeTokens,
  extractSessionDetails,
  getSessionStepStatus,
} from "../src/tokens.ts";

function createTestDb(root: string, withPartTable = false) {
  const dbPath = join(root, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER, time_created INTEGER, revert TEXT, time_archived INTEGER); " +
      "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)"
  );
  if (withPartTable) {
    db.exec(
      "CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))"
    );
  }
  return { dbPath, db };
}

it("separates latest request context from cumulative input/billed usage across step-finish and message-level tokens", () => {
  const messages = [
    { id: "u1", type: "user", time_created: 1000, data: JSON.stringify({ text: "Turn 1" }) },
    {
      id: "a1",
      type: "assistant",
      time_created: 1100,
      data: JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        // Both step-finish parts and message-level tokens present: step-finish wins without double-counting.
        tokens: { input: 999_999, output: 999_999, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [
          {
            type: "step-finish",
            tokens: { input: 2_000, output: 100, reasoning: 50, cache: { read: 10_000, write: 1_000 } },
          },
          {
            type: "step-finish",
            tokens: { input: 3_000, output: 200, reasoning: 25, cache: { read: 15_000, write: 500 } },
          },
        ],
        finish: "tool-calls",
        time: { created: 1050, completed: 1100 },
      }),
    },
    { id: "u2", type: "user", time_created: 2000, data: JSON.stringify({ text: "Turn 2" }) },
    {
      id: "a2",
      type: "assistant",
      time_created: 2100,
      data: JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        // OpenCode V2 standard message-level tokens (no step-finish parts).
        tokens: { input: 4_000, output: 500, reasoning: 150, cache: { read: 20_000, write: 2_000 } },
        content: [{ type: "text", text: "Done" }],
        finish: "stop",
        time: { created: 2050, completed: 2100 },
      }),
    },
  ];

  const details = extractSessionDetails(messages);
  assert.equal(details.steps, 2);
  // Latest request prompt context excludes output and reasoning (distinct from native TokenUsage.total = 26_650).
  assert.equal(details.lastStepContextTokens, 4_000 + 20_000 + 2_000);
  // Cumulative counters sum step-finish parts from a1 plus message-level tokens from a2 without double-counting a1.
  assert.deepEqual(details.sessionTokens, {
    input: 2_000 + 3_000 + 4_000,
    output: 100 + 200 + 500,
    reasoning: 50 + 25 + 150,
    cacheRead: 10_000 + 15_000 + 20_000,
    cacheWrite: 1_000 + 500 + 2_000,
  });
});

it("resets live context at completed compaction and staged revert boundaries without altering cumulative totals", () => {
  const root = mkdtempSync(join(import.meta.dirname, "validation-compact-"));
  const { dbPath, db } = createTestDb(root);
  const capacities = { "anthropic/claude-sonnet-4-5": 200_000 };
  const base = 1_700_000_000_000;
  try {
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "ses_compact",
      "Compaction session",
      root,
      base + 4_000,
      base,
      null,
      null
    );
    const ins = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
    ins.run("u1", "ses_compact", "user", base + 100, JSON.stringify({ text: "Long task" }));
    ins.run(
      "a1",
      "ses_compact",
      "assistant",
      base + 1_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 20_000, output: 1_000, reasoning: 0, cache: { read: 140_000, write: 0 } },
        content: [{ type: "text", text: "Pre-compaction" }],
        finish: "stop",
        time: { created: base + 500, completed: base + 1_000 },
      })
    );
    // Failed compaction must NOT reset context.
    ins.run(
      "c_fail",
      "ses_compact",
      "compaction",
      base + 1_500,
      JSON.stringify({
        status: "failed",
        reason: "auto",
        error: { type: "compaction.failed", message: "retry" },
        time: { created: base + 1_500 },
      })
    );
    const beforeComplete = getSessionStepStatus("ses_compact", {
      dbPath,
      modelCapacities: capacities,
      now: base + 1_600,
    });
    assert.equal(beforeComplete?.liveContextTokens, 160_000);
    assert.equal(beforeComplete?.handoffPct, 80);
    assert.equal(beforeComplete?.approaching, true);

    // Completed compaction resets live context until the next assistant reports usage.
    ins.run(
      "c_done",
      "ses_compact",
      "compaction",
      base + 2_000,
      JSON.stringify({
        status: "completed",
        reason: "auto",
        summary: "Condensed summary",
        tokens: { input: 160_000, output: 4_000, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: base + 2_000 },
      })
    );
    const rightAfterCompact = getSessionStepStatus("ses_compact", {
      dbPath,
      modelCapacities: capacities,
      now: base + 400_000,
    });
    assert.equal(rightAfterCompact?.liveContextTokens, 0);
    assert.equal(rightAfterCompact?.handoffPct, 0);
    assert.equal(rightAfterCompact?.approaching, false);
    assert.equal(rightAfterCompact?.overLimit, false);
    assert.equal(rightAfterCompact?.cacheAlert, false);
    assert.equal(rightAfterCompact?.steps, 1);
    assert.equal(rightAfterCompact?.uncachedInputTokens, 20_000);

    // Post-compaction assistant step sets live context to the smaller post-compaction window.
    ins.run("u2", "ses_compact", "user", base + 2_500, JSON.stringify({ text: "Continue" }));
    ins.run(
      "a2",
      "ses_compact",
      "assistant",
      base + 3_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 4_000, output: 500, reasoning: 0, cache: { read: 18_000, write: 0 } },
        content: [{ type: "text", text: "Post-compaction" }],
        finish: "stop",
        time: { created: base + 2_600, completed: base + 3_000 },
      })
    );
    const postCompact = getSessionStepStatus("ses_compact", {
      dbPath,
      modelCapacities: capacities,
      now: base + 3_100,
    });
    assert.equal(postCompact?.liveContextTokens, 22_000);
    assert.equal(postCompact?.handoffPct, 11);
    assert.equal(postCompact?.steps, 2);
    assert.equal(postCompact?.uncachedInputTokens, 24_000);

    // Staged revert boundary stops live context before the reverted message.
    ins.run(
      "a3",
      "ses_compact",
      "assistant",
      base + 4_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 10_000, output: 400, reasoning: 0, cache: { read: 170_000, write: 0 } },
        content: [{ type: "text", text: "Reverted turn" }],
        finish: "stop",
        time: { created: base + 3_600, completed: base + 4_000 },
      })
    );
    db.prepare("UPDATE session_v2 SET revert = ? WHERE id = ?").run(
      JSON.stringify({ messageID: "a3" }),
      "ses_compact"
    );
    const reverted = getSessionStepStatus("ses_compact", {
      dbPath,
      modelCapacities: capacities,
      now: base + 4_100,
    });
    assert.equal(reverted?.liveContextTokens, 22_000);
    assert.equal(reverted?.handoffPct, 11);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps 2.4.4 Anthropic fallback context accurate without double-correcting or inferring spend", () => {
  // Mirrors OpenCode 2.4.4 PR #67833 (packages/core/test/session-usage.test.ts):
  // Two 120k iterations billed 240k input/cache (cost $0.195), stored context-sized as 20k input + 100k cache.read.
  const root = mkdtempSync(join(import.meta.dirname, "validation-fallback-"));
  const { dbPath, db } = createTestDb(root);
  const base = 1_700_000_000_000;
  try {
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "ses_fallback",
      "Anthropic fallback",
      root,
      base + 2_000,
      base,
      null,
      null
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "u1",
      "ses_fallback",
      "user",
      base + 100,
      JSON.stringify({ text: "Question" })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "a1",
      "ses_fallback",
      "assistant",
      base + 2_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        cost: 0.195,
        tokens: { input: 20_000, output: 1_000, reasoning: 0, cache: { read: 100_000, write: 0 } },
        content: [{ type: "text", text: "Fallback answer" }],
        finish: "stop",
        time: { created: base + 1_000, completed: base + 2_000 },
      })
    );
    const status = getSessionStepStatus("ses_fallback", {
      dbPath,
      modelCapacities: { "anthropic/claude-sonnet-4-5": 200_000 },
      now: base + 2_100,
    });
    assert.equal(status?.liveContextTokens, 120_000);
    assert.equal(status?.handoffPct, 60);
    assert.equal(status?.steps, 1);
    assert.equal(status?.uncachedInputTokens, 20_000);
    assert.equal(status?.tokens.billed, 21_000);
    assert.equal(status?.tokens.total, 121_000);
    assert.equal("cost" in (status as object), false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not count pending, retry-backoff, or aborted/failed 2.4.5 steps as completed requests", () => {
  const root = mkdtempSync(join(import.meta.dirname, "validation-interrupted-"));
  const { dbPath, db } = createTestDb(root);
  const sidecarPath = join(root, "tags.json");
  const capacities = { "anthropic/claude-sonnet-4-5": 200_000 };
  const base = 1_700_000_000_000;
  try {
    const insSess = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insMsg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");

    // Session 1: 1 completed step + pending streaming + retry backoff + mid-stream abort + unknown finish + tool-decline abort with tokens + hack row.
    insSess.run("ses_int", "Interrupted session", root, base + 9_000, base, null, null);
    insMsg.run("u1", "ses_int", "user", base + 100, JSON.stringify({ text: "Run task" }));
    insMsg.run(
      "a_ok",
      "ses_int",
      "assistant",
      base + 1_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 10_000, output: 500, reasoning: 0, cache: { read: 50_000, write: 0 } },
        content: [{ type: "text", text: "Step 1 done" }],
        finish: "stop",
        time: { created: base + 500, completed: base + 1_000 },
      })
    );
    // Pending streaming step (open Step.Started, no completed, no finish, no tokens).
    insMsg.run(
      "a_pending",
      "ses_int",
      "assistant",
      base + 2_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        content: [],
        time: { created: base + 2_000 },
      })
    );
    // Pending retry-backoff step.
    insMsg.run(
      "a_retry",
      "ses_int",
      "assistant",
      base + 3_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        content: [],
        retry: { attempt: 2, at: base + 8_000, error: { type: "transport", message: "reset" } },
        time: { created: base + 3_000 },
      })
    );
    // 2.4.5 interrupted stream settled with Step.Failed (no tokens).
    insMsg.run(
      "a_aborted_empty",
      "ses_int",
      "assistant",
      base + 4_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        content: [{ type: "text", text: "Partial" }],
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        time: { created: base + 3_500, completed: base + 4_000 },
      })
    );
    // Incomplete stream with finish: "unknown" and partial tokens (must NOT overwrite live context or count as a step).
    insMsg.run(
      "a_unknown",
      "ses_int",
      "assistant",
      base + 5_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 1_234, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [],
        finish: "unknown",
        error: { type: "provider.output", message: "unknown finish reason" },
        time: { created: base + 4_500, completed: base + 5_000 },
      })
    );
    // Ignored hack provider row must not count as a step.
    insMsg.run(
      "a_hack",
      "ses_int",
      "assistant",
      base + 5_500,
      JSON.stringify({
        model: { providerID: "hack", id: "internal" },
        content: [],
        finish: "stop",
        time: { created: base + 5_400, completed: base + 5_500 },
      })
    );

    const statusBeforeToolDecline = getSessionStepStatus("ses_int", {
      dbPath,
      modelCapacities: capacities,
      now: base + 5_600,
    });
    assert.equal(statusBeforeToolDecline?.steps, 1);
    assert.equal(statusBeforeToolDecline?.liveContextTokens, 60_000);

    // Tool-decline abort AFTER provider finish (real provider tokens billed, but step failed/aborted).
    insMsg.run(
      "a_aborted_after_finish",
      "ses_int",
      "assistant",
      base + 6_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        cost: 0.08,
        tokens: { input: 30_000, output: 300, reasoning: 0, cache: { read: 60_000, write: 0 } },
        content: [{ type: "text", text: "Calling tool" }],
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        time: { created: base + 5_700, completed: base + 6_000 },
      })
    );

    const status = getSessionStepStatus("ses_int", {
      dbPath,
      modelCapacities: capacities,
      now: base + 6_100,
    });
    assert.equal(status?.steps, 1);
    assert.equal(status?.liveContextTokens, 90_000);
    // Cumulative totals preserve provider-reported tokens across the failed/aborted steps.
    assert.equal(status?.uncachedInputTokens, 10_000 + 1_234 + 30_000);

    // Session 2: compaction followed by aborted mid-stream step -> live context stays 0 (not stale pre-compaction 160k).
    insSess.run("ses_compact_abort", "Compact then abort", root, base + 9_000, base, null, null);
    insMsg.run("ca_u1", "ses_compact_abort", "user", base + 100, JSON.stringify({ text: "Heavy" }));
    insMsg.run(
      "ca_a1",
      "ses_compact_abort",
      "assistant",
      base + 1_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 20_000, output: 500, reasoning: 0, cache: { read: 140_000, write: 0 } },
        finish: "stop",
        time: { created: base + 500, completed: base + 1_000 },
      })
    );
    insMsg.run(
      "ca_c1",
      "ses_compact_abort",
      "compaction",
      base + 2_000,
      JSON.stringify({ status: "completed", reason: "auto", summary: "Summary", time: { created: base + 2_000 } })
    );
    insMsg.run(
      "ca_a2",
      "ses_compact_abort",
      "assistant",
      base + 3_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        time: { created: base + 2_500, completed: base + 3_000 },
      })
    );
    const compactAbort = getSessionStepStatus("ses_compact_abort", {
      dbPath,
      modelCapacities: capacities,
      now: base + 3_100,
    });
    assert.equal(compactAbort?.steps, 1);
    assert.equal(compactAbort?.liveContextTokens, 0);

    // Session 3: only aborted step -> steps must be 0 in both status and analyzeTokens (never fallback to turns: 1).
    insSess.run("ses_only_abort", "Only aborted", root, base + 9_000, base, null, null);
    insMsg.run("oa_u1", "ses_only_abort", "user", base + 100, JSON.stringify({ text: "Start" }));
    insMsg.run(
      "oa_a1",
      "ses_only_abort",
      "assistant",
      base + 1_000,
      JSON.stringify({
        model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
        tokens: { input: 500, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "content-filter",
        error: { type: "content-policy", message: "Blocked" },
        time: { created: base + 500, completed: base + 1_000 },
      })
    );
    const report = analyzeTokens({
      dbPath,
      sidecarPath,
      includeExternalCli: false,
      configPath: join(root, "tokens.json"),
    });
    const intRow = report.sessions.find((s) => s.id === "ses_int");
    assert.equal(intRow?.steps, 1);
    assert.equal(intRow?.modelBreakdown["anthropic/claude-sonnet-4-5"]?.turns, 1);
    const onlyAbortRow = report.sessions.find((s) => s.id === "ses_only_abort");
    assert.equal(onlyAbortRow?.steps, 0);
    assert.equal(onlyAbortRow?.modelBreakdown["anthropic/claude-sonnet-4-5"]?.turns, 0);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("tracks 2.4.5 unsigned-thinking replay and single retry without altering reasoning or context accounting", () => {
  // Verified from PR #68182: Turn 1 streams thinking with signature: "".
  // Turn 2 rejects unsigned thinking before output (400 invalid-reasoning; no tokens persisted, same message ID retried once without unsigned thinking).
  const messages = [
    { id: "u1", type: "user", time_created: 1000, data: JSON.stringify({ text: "Reason first" }) },
    {
      id: "a1",
      type: "assistant",
      time_created: 2000,
      data: JSON.stringify({
        model: { providerID: "custom-anthropic", id: "glm-4.6" },
        content: [
          { type: "reasoning", text: "Unsigned thought", native: { signature: "" } },
          { type: "text", text: "Answer 1" },
        ],
        tokens: { input: 5_000, output: 400, reasoning: 600, cache: { read: 0, write: 0 } },
        finish: "stop",
        time: { created: 1200, completed: 2000 },
      }),
    },
    { id: "u2", type: "user", time_created: 3000, data: JSON.stringify({ text: "Follow up" }) },
    {
      id: "a2",
      type: "assistant",
      time_created: 4000,
      data: JSON.stringify({
        model: { providerID: "custom-anthropic", id: "glm-4.6" },
        content: [{ type: "text", text: "Answer 2 after strict retry" }],
        tokens: { input: 5_400, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
        time: { created: 3500, completed: 4000 },
      }),
    },
  ];
  const details = extractSessionDetails(messages);
  assert.equal(details.steps, 2);
  assert.equal(details.lastStepContextTokens, 5_400);
  assert.deepEqual(details.sessionTokens, {
    input: 10_400,
    output: 600,
    reasoning: 600,
    cacheRead: 0,
    cacheWrite: 0,
  });
});

it("hydrates OpenCode 2.4.4/2.4.5 session_part rows, excludes aborted steps from measurements, and keeps Code Mode nested calls uncounted", () => {
  const root = mkdtempSync(join(import.meta.dirname, "validation-parts-"));
  const { dbPath, db } = createTestDb(root, true);
  const base = Date.now() - 10_000;
  try {
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "ses_parts",
      "Split parts session",
      root,
      base + 3_000,
      base,
      null,
      null
    );
    const insMsg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
    const insPart = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    insMsg.run("u1", "ses_parts", "user", base + 100, JSON.stringify({ text: "Inspect files" }));
    // Assistant envelope has content: [] (default part_rows behavior in OpenCode 2.4.4/2.4.5).
    insMsg.run(
      "a1",
      "ses_parts",
      "assistant",
      base + 1_000,
      JSON.stringify({
        model: { providerID: "fixture", id: "model-a" },
        tokens: { input: 1_000, output: 200, reasoning: 0, cache: { read: 5_000, write: 100 } },
        content: [],
        finish: "tool-calls",
        time: { created: base + 500, completed: base + 1_000 },
      })
    );
    insPart.run(
      "a1",
      "ses_parts",
      0,
      "text",
      null,
      base + 600,
      base + 600,
      JSON.stringify({ type: "text", text: "Reading config" })
    );
    insPart.run(
      "a1",
      "ses_parts",
      1,
      "tool",
      "call_1",
      base + 700,
      base + 800,
      JSON.stringify({
        type: "tool",
        id: "call_1",
        name: "read",
        state: { status: "completed", input: { filePath: "src/tokens.ts" }, content: [{ type: "text", text: "ok" }] },
      })
    );
    insPart.run(
      "a1",
      "ses_parts",
      2,
      "tool",
      "call_2",
      base + 810,
      base + 850,
      JSON.stringify({
        type: "tool",
        id: "call_2",
        name: "handoff_history",
        state: { status: "completed", input: { sessionId: "ses_prev", query: "limit" }, content: [{ type: "text", text: "{}" }] },
      })
    );
    // Code Mode execute tool contains nested read/handoff_history mentions: direct tool parts do not enumerate nested calls.
    insPart.run(
      "a1",
      "ses_parts",
      3,
      "tool",
      "call_3",
      base + 860,
      base + 900,
      JSON.stringify({
        type: "tool",
        id: "call_3",
        name: "execute",
        state: {
          status: "completed",
          input: { code: "await tools.read({ filePath: 'nested.ts' }); await tools.handoff_history({});" },
          content: [{ type: "text", text: "nested read done" }],
        },
      })
    );
    // Aborted step with tokens must NOT be counted as a completed measurement request.
    insMsg.run(
      "a2_aborted",
      "ses_parts",
      "assistant",
      base + 2_000,
      JSON.stringify({
        model: { providerID: "fixture", id: "model-a" },
        tokens: { input: 2_000, output: 100, reasoning: 0, cache: { read: 5_000, write: 0 } },
        content: [],
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        time: { created: base + 1_500, completed: base + 2_000 },
      })
    );
    insPart.run(
      "a2_aborted",
      "ses_parts",
      0,
      "tool",
      "call_4",
      base + 1_600,
      base + 1_700,
      JSON.stringify({
        type: "tool",
        id: "call_4",
        name: "read",
        state: { status: "error", input: { filePath: "aborted.ts" }, error: { type: "aborted", message: "aborted" } },
      })
    );

    const status = getSessionStepStatus("ses_parts", { dbPath });
    assert.equal(status?.steps, 1);
    assert.equal(status?.toolCalls, 4);
    assert.ok(status?.tools.includes("read"));
    assert.ok(status?.tools.includes("handoff_history"));
    assert.ok(status?.tools.includes("execute"));
    assert.ok(status?.touchedFiles.includes("src/tokens.ts"));

    measureHandoff("ses_parts", "handoff", { dbPath, memoryDir: root });
    const dir = join(root, "handoffs", "measurements");
    const file = join(dir, readdirSync(dir).find((name) => name.startsWith("handoff-"))!);
    const record = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(record.beforeSave.length, 1);
    assert.equal(record.lastRequest.messageId, "a1");
    assert.equal(record.lastRequest.context, 6_100);
    assert.equal(record.lastRequest.readCalls, 1);
    assert.equal(record.lastRequest.historyCalls, 1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
