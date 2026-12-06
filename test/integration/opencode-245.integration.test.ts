import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { searchHandoffHistory } from "../../src/handoff.ts";
import { measureHandoff } from "../../src/measurement.ts";
import { analyzeTokens, buildSessionHandoff, getSessionStepStatus } from "../../src/tokens.ts";
import { anthropicTextSse, createIsolatedOpenCode } from "../support/scripted-opencode.ts";

const CAPACITIES = { "fixture/claude-fixture": 200_000 };

function findSessionId(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT id FROM session_v2 ORDER BY time_updated DESC LIMIT 1").get() as { id: string } | undefined;
    assert.ok(row?.id, "Expected a persisted session in isolated opencode.db");
    return row.id;
  } finally {
    db.close();
  }
}

it("validates 2.4.4/2.4.5 fallback context, session_part hydration, and predecessor deep links against isolated opencode v2.4.5", () => {
  const env = createIsolatedOpenCode("int-fallback-");
  try {
    const fallbackTurn = anthropicTextSse(
      "Fallback verified marker: SPLIT_PART_TOKEN_AUDIT",
      {
        input_tokens: 150,
        output_tokens: 220,
        cache_read_input_tokens: 180_000,
        cache_creation_input_tokens: 500,
        iterations: [
          { type: "message", input_tokens: 100, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 500, output_tokens: 20 },
          { type: "fallback_message", input_tokens: 50, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0, output_tokens: 200 },
        ],
      },
      {
        startUsage: { input_tokens: 100, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 500, output_tokens: 0 },
      }
    );

    const run = env.run(["--title", "Fallback Verification", "Check fallback usage"], {
      responses: { primary: [{ ...fallbackTurn, label: "fallback-primary" }] },
    });
    assert.equal(run.status, 0, `opencode run failed: ${run.stderr}\n${run.stdout}`);
    assert.equal(run.trace.some((entry) => entry.handled === false), false, `Unhandled HTTP request: ${JSON.stringify(run.trace)}`);

    const sessionId = run.sessionId ?? findSessionId(env.dbPath);

    // Confirm OpenCode 2.4.5 persisted assistant content into session_part with empty inline envelope.
    const db = new DatabaseSync(env.dbPath, { readOnly: true });
    try {
      const partCount = db.prepare("SELECT COUNT(*) AS c FROM session_part WHERE session_id = ?").get(sessionId) as { c: number };
      assert.ok(partCount.c > 0, "Expected OpenCode 2.4.5 to store assistant parts in session_part");
    } finally {
      db.close();
    }

    // OpenCode 2.4.4+ stores context-sized prompt tokens (90_050) rather than double-counted 180_650.
    const status = getSessionStepStatus(sessionId, { dbPath: env.dbPath, modelCapacities: CAPACITIES });
    assert.equal(status?.steps, 1);
    assert.equal(status?.liveContextTokens, 90_050);
    assert.equal(status?.handoffPct, 45);

    // Handoff prompt includes opencode://session/<id> and hydrates split assistant excerpt; history finds split part text.
    const handoff = buildSessionHandoff(sessionId, { dbPath: env.dbPath, memoryDir: env.memoryDir });
    assert.equal(handoff.sessionLink, `opencode://session/${sessionId}`);
    assert.match(handoff.handoffPrompt, new RegExp(`Previous session link: opencode://session/${sessionId}`));
    assert.match(handoff.markdown, /SPLIT_PART_TOKEN_AUDIT/);

    const history = searchHandoffHistory({ sessionId, query: "SPLIT_PART_TOKEN_AUDIT" }, { dbPath: env.dbPath });
    assert.equal(history.matches.length, 1);
    assert.equal(history.sessionLinks[sessionId], `opencode://session/${sessionId}`);
    assert.equal(history.matches[0].sessionLink, `opencode://session/${sessionId}`);
  } finally {
    env.cleanup();
  }
});

it("validates 2.4.5 unsigned-thinking rejection/retry and interrupted-stream step settlement against isolated opencode v2.4.5", () => {
  const env = createIsolatedOpenCode("int-245-");
  try {
    // Turn 1: stream thinking block with empty signature "" (without setting compatibility.requireSignature).
    const turn1 = env.run(["--title", "Unsigned Thinking And Abort", "First turn"], {
      responses: {
        primary: [
          {
            ...anthropicTextSse(
              "Turn 1 reply",
              { input_tokens: 5_000, output_tokens: 400 },
              {
                thinking: { text: "Internal reasoning without signature", signature: "" },
                startUsage: { input_tokens: 5_000, output_tokens: 0 },
              }
            ),
            label: "turn1-unsigned-thinking",
          },
        ],
      },
    });
    assert.equal(turn1.status, 0, `turn1 failed: ${turn1.stderr}\n${turn1.stdout}`);
    assert.equal(turn1.trace.some((entry) => entry.handled === false), false);
    const sessionId = turn1.sessionId ?? findSessionId(env.dbPath);

    // Turn 2: first attempt receives unsigned thinking and rejects with Anthropic 400; OpenCode 2.4.5 retries once without it.
    const turn2 = env.run(["--session", sessionId, "Second turn"], {
      responses: {
        primary: [
          {
            kind: "json",
            label: "turn2-reject-unsigned",
            status: 400,
            body: {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "messages.1.content.0: Invalid `signature` in `thinking` block",
              },
            },
          },
          {
            ...anthropicTextSse(
              "Turn 2 strict reply",
              { input_tokens: 5_400, output_tokens: 200 },
              { startUsage: { input_tokens: 5_400, output_tokens: 0 } }
            ),
            label: "turn2-retry-strict",
          },
        ],
      },
    });
    assert.equal(turn2.status, 0, `turn2 failed: ${turn2.stderr}\n${turn2.stdout}`);
    assert.equal(turn2.trace.some((entry) => entry.handled === false), false);
    const primaryRequests = turn2.trace.filter((entry) => entry.hook === "http.request" && entry.kind === "primary");
    assert.equal(primaryRequests.length, 2, `Expected rejection + single retry, got: ${JSON.stringify(primaryRequests)}`);
    const firstAttemptBlocks = primaryRequests[0].summary?.messages?.flatMap((m: any) => (Array.isArray(m.blocks) ? m.blocks : [])) ?? [];
    const secondAttemptBlocks = primaryRequests[1].summary?.messages?.flatMap((m: any) => (Array.isArray(m.blocks) ? m.blocks : [])) ?? [];
    assert.equal(
      firstAttemptBlocks.some((b: any) => b.type === "thinking" && b.signature === ""),
      true,
      "Expected Turn 2 initial request to replay unsigned thinking"
    );
    assert.equal(
      secondAttemptBlocks.some((b: any) => b.type === "thinking"),
      false,
      "Expected Turn 2 retry to omit unsigned thinking"
    );

    const afterTurn2 = getSessionStepStatus(sessionId, { dbPath: env.dbPath, modelCapacities: CAPACITIES });
    assert.equal(afterTurn2?.steps, 2);
    assert.equal(afterTurn2?.liveContextTokens, 5_400);
    assert.equal(afterTurn2?.uncachedInputTokens, 10_400);

    // Turn 3: mid-stream disconnect settled by OpenCode 2.4.5 (with backoff retry disabled so test finishes quickly).
    const turn3 = env.run(["--session", sessionId, "Third turn interrupted"], {
      disableBackoffRetry: true,
      responses: {
        primary: [
          {
            kind: "truncated-sse",
            label: "turn3-broken-stream",
            events: [
              {
                type: "message_start",
                message: {
                  id: "msg_broken",
                  type: "message",
                  role: "assistant",
                  model: "claude-fixture",
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 6_000, output_tokens: 0 },
                },
              },
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial before drop" } },
            ],
          },
        ],
      },
    });
    assert.equal(turn3.trace.some((entry) => entry.handled === false), false);

    // Verify 2.4.5 settled the broken step and Local Tokens does not count it as a completed step or request.
    const db = new DatabaseSync(env.dbPath, { readOnly: true });
    try {
      const assistants = db
        .prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY time_created ASC, id ASC")
        .all(sessionId) as Array<{ data: string }>;
      assert.equal(assistants.length, 3);
      const broken = JSON.parse(assistants[2].data);
      assert.ok(broken.time?.completed, "Expected OpenCode 2.4.5 to close the interrupted assistant step");
      assert.ok(broken.error, "Expected error field on interrupted assistant step");
    } finally {
      db.close();
    }

    const afterBroken = getSessionStepStatus(sessionId, { dbPath: env.dbPath, modelCapacities: CAPACITIES });
    assert.equal(afterBroken?.steps, 2);
    assert.equal(afterBroken?.liveContextTokens, 5_400);

    const report = analyzeTokens({
      dbPath: env.dbPath,
      sidecarPath: env.sidecarPath,
      includeExternalCli: false,
      configPath: `${env.root}/tokens.json`,
    });
    assert.equal(report.sessions[0]?.steps, 2);

    measureHandoff(sessionId, "handoff", { dbPath: env.dbPath, memoryDir: env.memoryDir });
    const measurementsDir = join(env.memoryDir, "handoffs", "measurements");
    const handoffFile = readdirSync(measurementsDir).find((name) => name.startsWith("handoff-"));
    assert.ok(handoffFile, "Expected handoff measurement sidecar");
    const measurement = JSON.parse(readFileSync(join(measurementsDir, handoffFile), "utf8"));
    assert.equal(measurement.beforeSave.length, 2);
    assert.equal(measurement.lastRequest?.context, 5_400);
  } finally {
    env.cleanup();
  }
});
