# Handoff measurement

## Implemented functionality

`src/measurement.ts` collects local observations without model calls or additional agent tools. `src/handoff.ts` records a checkpoint-save observation after saving working state. `buildSessionHandoff` records a separate observation after writing the handoff Markdown. The server subscribes to `session.idle` to refresh recovery windows for explicitly linked child sessions. Cleanup aborts the subscription.

| Observation | Recorded data | Boundary |
| :--- | :--- | :--- |
| Checkpoint save | Session ID, timestamp, message count, previous five usage-bearing assistant records | After the checkpoint write, not the start of preparation |
| Handoff save | Structured/fallback status, checkpoint timestamp, stale-message count, last request context and model, configured capacity if known, previous five records | After the handoff Markdown write |
| After checkpoint save | Usage records between the observed checkpoint save and handoff save | Does not measure checkpoint composition or its generating request reliably |
| Linked recovery | First request, first five, following five (requests 2 through 6), first ten, model-change flag | Refreshed on child-session idle; incomplete windows are labeled |
| Review status | `outcome: "unreviewed"` | No automatic correctness or quality judgment |

Each request observation contains message ID, timestamp, model key, input/output/reasoning/cache-read/cache-write counters, context (input plus both cache counters), and counts of direct `read` and `handoff_history` tool parts. Windows include observed counts and totals. These are usage-bearing assistant records, not a claim that every possible auxiliary model call is represented. No dollar savings are calculated.

## Storage and privacy

Files are written under the existing memory directory at `handoffs/measurements/`. `checkpoint-<session-id>.json` holds the latest checkpoint observation. Each handoff save creates `handoff-<uuid>.json`, preserving repeated exports as separate observations. Records contain IDs, timestamps, model identifiers, counters, and status fields. Prompt bodies, checkpoint prose, file paths, tool arguments, and tool outputs are not copied into analytics. The collector reads message JSON locally to extract counters and the continuation marker. The existing working-state JSON and handoff Markdown still contain their normal content.

The source OpenCode database is opened with `readOnly: true`. Analytics never change source messages. Collection errors emit a warning with the error class, without message content, and do not block handoff creation or normal execution. No network requests or additional model calls are made by the collector. Existing checkpoint generation, tool schemas, and history results still consume ordinary context tokens.

## Attribution and limitations

A child is linked only when its first user message begins with the existing `Continuing from previous session` marker and the exact parent ID. No heuristic matching of titles, directories, or text similarity is used. This is evidence of a parent link, not proof that the checkpoint was read or that recovery succeeded. A repeated parent export cannot be identified uniquely from that marker, so matching saves are explicitly labeled `candidate-only`. Saves later than the child's first user message are excluded.

There is no historical backfill. Measurement begins with newly observed checkpoint and handoff saves. Idle collection is not a streaming completion detector. It reads the first ten usage-bearing records available at idle. Counts of direct tool parts miss calls nested inside Code Mode or wrappers. Unknown model capacity is stored as `null`; historical capacities are not inferred from current model names. The five/ten request windows are exploratory conventions, not validated thresholds, and do not represent equal work before and after handoff.

## Unchanged behavior

Manual handoff controls, checkpoint text, session creation behavior, context alerts, model selection, and automatic compaction are unchanged. Continuation prompts keep line 1 (`Continuing from previous session \`<id>\`...`) and checkpoint instructions intact while adding `Previous session link: opencode://session/<id>` on line 2 alongside the bare ID so Desktop deep-link navigation and TUI ID jump both work without modifying archive state (`session_v2.time_archived`). `handoff_history` likewise returns `sessionLinks` and per-match `sessionLink` values validated against OpenCode's session URI contract (`/^ses[A-Za-z0-9._-]+$/`, max 256 chars, no `..`) without widening retrieval scope or unarchiving sessions. The collector neither creates sessions nor recommends or triggers handoffs. Existing context warnings use 75% and 90% of the resolved model context capacity. Measurement does not change those values.

## OpenCode 2.4.4 and 2.4.5 validation notes

- **Split `session_part` storage**: OpenCode 2.4.4+ stores assistant text, reasoning, and tool parts in `session_part` with an empty inline `session_message.data.content` array by default. `loadSessionMessages` hydrates `session_part` rows before falling back to inline content across token analytics, summaries, handoff excerpts/history, and measurements.
- **Interrupted, pending, and failed steps (2.4.5)**: `isCompletedAssistantStep` excludes pending/streaming, retry-backoff, aborted, error, `content-filter`, and `finish: "unknown"` assistant records from completed `steps`, per-model `turns`, and measurement recovery windows (`beforeSave`, `firstFive`, `followingFive`, `firstTen`, `lastRequest`). Tokens attached to `Step.Failed` rows (such as tool decline or `content-filter`) remain in cumulative session/model totals, and `finish: "unknown"` is ignored for `lastStepContextTokens`.
- **Compaction and revert boundaries**: Live latest-request context resets to `0` at `type: "compaction"` with `status: "completed"` and ignores messages at or after `session_v2.revert.messageID`, while cumulative session totals remain intact.
- **Native context indicator formula difference**: OpenCode Desktop and TUI context indicators sum `TokenUsage.total` (`input + output + reasoning + cache.read + cache.write`) from the latest usage-bearing assistant record after compaction and before revert. Token Audit intentionally reports latest-request prompt context (`input + cacheRead + cacheWrite`, matching OpenCode's compaction prompt-context sizing and tier checks) and documents this difference rather than altering the formula.
- **2.4.4 context-sized tokens and cross-plugin billing note**: OpenCode 2.4.4+ writes context-sized prompt counters into `session_message.data.tokens` and `session_v2.tokens_*` (scaling prompt counters down on Anthropic server-side fallback and adjusting upward on Google Interactions continuations) while computing `cost` from full billed usage. Summing `message.tokens` therefore cannot be used to infer dollar spend on fallback or continuation turns. Neither Token Audit nor `opencode-usage-balance` should infer spend from `message.tokens` or host context indicators (`opencode-usage-balance` reads external account APIs and does not read `opencode.db`).
- **Unsigned thinking and Code Mode**: OpenCode 2.4.5 replays unsigned thinking blocks (`signature: ""`) on same-model turns and retries once without unsigned thinking when rejected with `400 Invalid \`signature\` in \`thinking\` block`; no global `compatibility.requireSignature` override is set. Direct `read` and `handoff_history` part counts continue to exclude tool calls nested inside Code Mode or wrappers.

## Proposed functionality, not implemented

| Proposal | Current boundary |
| :--- | :--- |
| Explicit preparation-start observation | Checkpoint-save is the first observation; preparation overhead remains unmeasured |
| Reviewed recovery milestone with correct / needed correction / unclear outcomes | Only `unreviewed` is initialized; no review command or UI exists |
| Aggregate report and review after ten additional handoffs | Raw local JSON observations only; ten is a practical review point, not statistical proof |
| Recovery completeness and retained-quality assessment | Requires human evidence; token reductions cannot establish quality |
| Automatic timing or different thresholds | Outside this pass; requires separate approval and evidence |

## Verification

Run `npm test`, `npm run build`, and `npm run test:integration` from this package. `test/measurement.test.ts` covers window sizes and totals, partial recovery, model switches, repeated-idle deduplication, explicit links, privacy, fallback metadata, unchanged source rows, and non-blocking collection errors. `test/tokens-validation.test.ts` covers step-finish vs message tokens, compaction/revert context resets, 2.4.4 fallback scaling, 2.4.5 pending/retry/aborted/unknown steps, unsigned-thinking replay/retry, `session_part` hydration, and Code Mode nested-call boundaries. `test/handoff.test.ts` covers working-state inclusion, `opencode://session/<id>` predecessor links, archive non-mutation, and unchanged alert status.

`npm run test:integration` runs `test/integration/opencode-245.integration.test.ts` against the installed `opencode` v2.4.5 CLI in isolated temporary XDG/config directories with credentials stripped and fail-closed `http.request` interception via `test/support/scripted-http-plugin/` (zero live network calls). Browser checks (`node test/handoff-browser.mjs` and `node test/tui-browser.mjs`) run real GUI and DOM-adapted TUI code with stubbed host RPC/clipboard and inspect screenshots under `.screenshots/`; they do not verify live Electron Desktop `opencode://session/<id>` activation, multi-server URI routing, or native OpenTUI cell layout.
