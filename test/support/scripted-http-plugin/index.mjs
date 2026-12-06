"use strict";

import { appendFileSync, readFileSync } from "node:fs";

const DEBUG = false;

function formatSse(events) {
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

function buildResponse(spec) {
  if (spec.kind === "sse") {
    return new Response(formatSse(spec.events), {
      status: spec.status ?? 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  }
  if (spec.kind === "truncated-sse") {
    const partial = formatSse(spec.events) + "event: content_block_delta\ndata: {\"type\":\"content_block_delta\"";
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(partial));
        controller.error(new Error("Simulated mid-stream disconnect"));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  }
  return new Response(JSON.stringify(spec.body ?? {}), {
    status: spec.status ?? 500,
    headers: { "content-type": "application/json" },
  });
}

function summarizeBody(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const messages = Array.isArray(parsed.messages)
      ? parsed.messages.map((m) => ({
          role: m.role,
          blocks: Array.isArray(m.content)
            ? m.content.map((b) => ({
                type: b.type,
                hasSignature: Object.prototype.hasOwnProperty.call(b, "signature"),
                signature: b.type === "thinking" ? b.signature : undefined,
              }))
            : typeof m.content,
        }))
      : [];
    return { model: parsed.model, messageCount: messages.length, messages };
  } catch {
    return null;
  }
}

export const server = {
  id: "tokens-scripted-http",
  async setup(ctx) {
    const scenarioPath = process.env.OPENCODE_TOKENS_SCENARIO;
    const tracePath = process.env.OPENCODE_TOKENS_TRACE;
    if (!scenarioPath || !tracePath) {
      throw new Error("OPENCODE_TOKENS_SCENARIO and OPENCODE_TOKENS_TRACE must be set.");
    }
    const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
    const queues = new Map();
    for (const [kind, items] of Object.entries(scenario.responses || {})) {
      queues.set(kind, [...items]);
    }
    const record = (entry) => {
      if (DEBUG) console.log("scripted-http:", entry);
      appendFileSync(tracePath, JSON.stringify(entry) + "\n", "utf8");
    };

    if (scenario.disableBackoffRetry) {
      await ctx.session.hook("retry", (event) => {
        record({ hook: "retry", attempt: event.attempt, errorType: event.error?.type ?? null });
        event.decision = { retry: false };
      });
    }

    await ctx.session.hook("http.request", async (event) => {
      const kind = event.kind;
      let rawBody = "";
      try {
        rawBody = await event.request.clone().text();
      } catch {}
      const queue = queues.get(kind);
      if (!queue || queue.length === 0) {
        record({
          hook: "http.request",
          kind,
          url: event.request.url,
          handled: false,
          summary: summarizeBody(rawBody),
        });
        event.response = Response.json(
          { error: { type: "test_fail_closed", message: `Unhandled scripted HTTP request kind: ${kind}` } },
          { status: 599 }
        );
        return;
      }
      const next = queue.shift();
      record({
        hook: "http.request",
        kind,
        url: event.request.url,
        handled: true,
        label: next.label ?? null,
        summary: summarizeBody(rawBody),
      });
      event.response = buildResponse(next);
    });
  },
};

export default server;
