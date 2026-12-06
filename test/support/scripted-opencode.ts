import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEBUG = false;
const PLUGIN_PATH = fileURLToPath(new URL("./scripted-http-plugin", import.meta.url));

export type ScriptedTurn =
  | { kind: "sse"; label?: string; status?: number; events: Array<Record<string, unknown>> }
  | { kind: "truncated-sse"; label?: string; events: Array<Record<string, unknown>> }
  | { kind: "json"; label?: string; status: number; body: Record<string, unknown> };

export interface ScriptedScenario {
  responses: Partial<Record<"primary" | "compaction" | "title" | "generate", ScriptedTurn[]>>;
  disableBackoffRetry?: boolean;
}

export interface IsolatedOpenCodeEnv {
  root: string;
  workspace: string;
  dbPath: string;
  memoryDir: string;
  sidecarPath: string;
  tracePath: string;
  scenarioPath: string;
  run(args: string[], scenario: ScriptedScenario): {
    status: number | null;
    stdout: string;
    stderr: string;
    sessionId: string | null;
    trace: Array<Record<string, any>>;
  };
  cleanup(): void;
}

export function anthropicTextSse(
  text: string,
  usage: Record<string, unknown>,
  options: { thinking?: { text: string; signature?: string }; startUsage?: Record<string, unknown> } = {}
): ScriptedTurn {
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-fixture",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: options.startUsage ?? { input_tokens: 0, output_tokens: 0 },
      },
    },
  ];
  let index = 0;
  if (options.thinking) {
    events.push(
      {
        type: "content_block_start",
        index,
        content_block: {
          type: "thinking",
          thinking: "",
          ...(options.thinking.signature !== undefined ? { signature: options.thinking.signature } : {}),
        },
      },
      {
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: options.thinking.text },
      },
      { type: "content_block_stop", index }
    );
    index += 1;
  }
  events.push(
    { type: "content_block_start", index, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" }
  );
  return { kind: "sse", events };
}

export function createIsolatedOpenCode(prefix = "opencode-245-int-"): IsolatedOpenCodeEnv {
  const root = mkdtempSync(join(import.meta.dirname, "..", prefix));
  const workspace = join(root, "workspace");
  const xdgData = join(root, "xdg-data");
  const xdgConfig = join(root, "xdg-config");
  const xdgCache = join(root, "xdg-cache");
  const xdgState = join(root, "xdg-state");
  const configDir = join(xdgConfig, "opencode");
  const memoryDir = join(root, "memory");
  const sidecarPath = join(root, "session-tags.json");
  const scenarioPath = join(root, "scenario.json");
  const tracePath = join(root, "trace.jsonl");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  // Custom provider points at an unreachable loopback port; every request must be answered by the fail-closed hook.
  const config = {
    $schema: "https://opencode.ai/config.json",
    plugins: [pathToFileURL(PLUGIN_PATH).href],
    providers: {
      fixture: {
        name: "Fixture Anthropic",
        package: "@opencode/ai/providers/anthropic-compatible",
        settings: {
          baseURL: "http://127.0.0.1:1/fail-closed",
          apiKey: "test-not-a-secret",
        },
        models: {
          "claude-fixture": {
            name: "Claude Fixture",
            limit: { context: 200_000, output: 16_000 },
            capabilities: {
              tools: true,
              input: ["text"],
              output: ["text"],
              reasoning: { supported: true },
            },
            cost: [
              { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
              { tier: { type: "context", size: 200_000 }, input: 6, output: 22.5, cache: { read: 0.6, write: 7.5 } },
            ],
          },
        },
      },
    },
  };
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify(config, null, 2), "utf8");

  // Strip ambient provider credentials so the isolated test never carries real keys.
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|AUTH|PASSWORD|COOKIE)/i.test(k)) continue;
    baseEnv[k] = v;
  }

  return {
    root,
    workspace,
    dbPath: join(xdgData, "opencode", "opencode.db"),
    memoryDir,
    sidecarPath,
    tracePath,
    scenarioPath,
    run(args, scenario) {
      writeFileSync(scenarioPath, JSON.stringify(scenario), "utf8");
      writeFileSync(tracePath, "", "utf8");
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        XDG_DATA_HOME: xdgData,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_CACHE_HOME: xdgCache,
        XDG_STATE_HOME: xdgState,
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_TEST_HOME: root,
        OPENCODE_DISABLE_FREE_MODELS: "true",
        OPENCODE_TOKENS_SCENARIO: scenarioPath,
        OPENCODE_TOKENS_TRACE: tracePath,
      };
      const fullArgs = ["run", "--standalone", "--model", "fixture/claude-fixture", "--format", "json", ...args];
      const isWin = process.platform === "win32";
      const result = isWin
        ? spawnSync("cmd.exe", ["/d", "/c", "opencode.cmd", ...fullArgs], {
            cwd: workspace,
            env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 45_000,
          })
        : spawnSync("opencode", fullArgs, {
            cwd: workspace,
            env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 45_000,
          });
      const stderr = [result.stderr || "", result.error ? String(result.error) : ""].filter(Boolean).join("\n");
      const trace = existsSync(tracePath)
        ? readFileSync(tracePath, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
      let sessionId: string | null = null;
      for (const line of (result.stdout || "").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed.sessionID === "string") {
            sessionId = parsed.sessionID;
            break;
          }
          if (typeof parsed.data?.sessionID === "string") {
            sessionId = parsed.data.sessionID;
            break;
          }
        } catch {}
      }
      if (DEBUG) {
        console.log("isolated opencode run:", { status: result.status, sessionId, traceCount: trace.length });
      }
      return {
        status: result.status,
        stdout: result.stdout || "",
        stderr,
        sessionId,
        trace,
      };
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
