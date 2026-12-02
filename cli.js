#!/usr/bin/env node
"use strict";

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const cliName = "open" + "code";
const packageVersion = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;

export function resolveConfigDir(explicitDir) {
  if (explicitDir) {
    if (explicitDir === "~") return os.homedir();
    if (explicitDir.startsWith("~/") || explicitDir.startsWith("~\\")) {
      return path.join(os.homedir(), explicitDir.slice(2));
    }
    return path.resolve(explicitDir);
  }
  if (process.env.OPENCODE_CONFIG_DIR) return path.resolve(process.env.OPENCODE_CONFIG_DIR);
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, cliName);
  return path.join(os.homedir(), ".config", cliName);
}

function findPluginsArraySpan(raw) {
  const pluginsMatch = /"plugins"\s*:\s*\[/.exec(raw);
  if (!pluginsMatch) return null;
  const openBracketIdx = pluginsMatch.index + pluginsMatch[0].length - 1;
  let depth = 0;
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBracketIdx; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return { openBracketIdx, closeBracketIdx: i };
      }
    }
  }
  return null;
}

function findLastCodeCharIndex(str) {
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  let lastCodeIdx = -1;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (escape) {
      escape = false;
      lastCodeIdx = i;
      continue;
    }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      lastCodeIdx = i;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      lastCodeIdx = i;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastCodeIdx = i;
    }
  }
  return lastCodeIdx;
}

function addPluginToJsoncFile(filePath, defaultSchema, pluginEntryStr, matchSubstr) {
  if (!fs.existsSync(filePath)) {
    const initial =
      "{\n" +
      '  "$schema": "' +
      defaultSchema +
      '",\n' +
      '  "plugins": [\n' +
      "    " +
      pluginEntryStr +
      "\n" +
      "  ]\n" +
      "}\n";
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, initial, "utf8");
    return "created";
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const span = findPluginsArraySpan(raw);
  if (span) {
    const inside = raw.slice(span.openBracketIdx + 1, span.closeBracketIdx);
    let depth = 0;
    let previous = "";
    let beforePrevious = "";
    const replacements = [];
    let tokenEntries = 0;
    for (const match of inside.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|[{}\[\]:,]/g)) {
      const token = match[0];
      if (token.startsWith("/")) continue;
      if (token.startsWith('"') && (depth === 0 || (depth === 1 && previous === ":" && beforePrevious === '"package"'))) {
        const value = JSON.parse(token);
        const legacyPackage = /^(?:@nandoblanco\/)?opencode-local-tokens(@.*)?$/.exec(value);
        const legacyGitHub = /^github:nandoblanco\/opencode-local-tokens(#.*)?$/.exec(value);
        const legacyDirectory = /[\\/]opencode-local-tokens[\\/]?$/.test(value);
        if (legacyPackage || legacyGitHub || legacyDirectory) {
          tokenEntries++;
          const pinned = legacyPackage?.[1] || legacyGitHub?.[1];
          replacements.push({ start: match.index, length: token.length, value: JSON.stringify("@nandoblanco/opencode-token-audit" + (pinned ? "@" + packageVersion : "")) });
        } else if (/^(?:@nandoblanco\/)?opencode-token-audit(?:@.*)?$/.test(value) || /^github:nandoblanco\/opencode-token-audit(?:#.*)?$/.test(value) || /[\\/]opencode-token-audit[\\/]?$/.test(value)) {
          tokenEntries++;
        }
      }
      if (token === "{" || token === "[") depth++;
      if (token === "}" || token === "]") depth--;
      beforePrevious = previous;
      previous = token;
    }
    if (replacements.length) {
      if (tokenEntries > 1) throw new Error("Multiple Token Audit entries: keep one entry with your preferred options, then rerun install. Configuration was not changed.");
      let updated = inside;
      for (const replacement of replacements.reverse()) {
        updated = updated.slice(0, replacement.start) + replacement.value + updated.slice(replacement.start + replacement.length);
      }
      fs.writeFileSync(filePath, raw.slice(0, span.openBracketIdx + 1) + updated + raw.slice(span.closeBracketIdx), "utf8");
      return "updated";
    }
  }
  if (raw.includes(matchSubstr)) {
    return "already-present";
  }

  if (span) {
    const { openBracketIdx, closeBracketIdx } = span;
    const insideRaw = raw.slice(openBracketIdx + 1, closeBracketIdx);
    const lastCodeIdx = findLastCodeCharIndex(insideRaw);
    if (lastCodeIdx === -1) {
      const updated =
        raw.slice(0, openBracketIdx + 1) +
        "\n    " +
        pluginEntryStr +
        "\n  " +
        raw.slice(closeBracketIdx);
      fs.writeFileSync(filePath, updated, "utf8");
      return "updated";
    }
    const lastChar = insideRaw[lastCodeIdx];
    const withComma =
      lastChar === ","
        ? insideRaw.replace(/\s+$/, "")
        : insideRaw.slice(0, lastCodeIdx + 1) + "," + insideRaw.slice(lastCodeIdx + 1).replace(/\s+$/, "");
    const updated =
      raw.slice(0, openBracketIdx + 1) +
      withComma +
      "\n    " +
      pluginEntryStr +
      "\n  " +
      raw.slice(closeBracketIdx);
    fs.writeFileSync(filePath, updated, "utf8");
    return "updated";
  }

  const lastBraceIdx = raw.lastIndexOf("}");
  if (lastBraceIdx !== -1) {
    const beforeRaw = raw.slice(0, lastBraceIdx);
    const lastCodeIdx = findLastCodeCharIndex(beforeRaw);
    const lastChar = lastCodeIdx !== -1 ? beforeRaw[lastCodeIdx] : "{";
    const needsComma = lastChar !== "{" && lastChar !== ",";
    const withComma = needsComma
      ? beforeRaw.slice(0, lastCodeIdx + 1) + "," + beforeRaw.slice(lastCodeIdx + 1).replace(/\s+$/, "")
      : beforeRaw.replace(/\s+$/, "");
    const updated =
      withComma +
      '\n  "plugins": [\n    ' +
      pluginEntryStr +
      "\n  ]\n}\n";
    fs.writeFileSync(filePath, updated, "utf8");
    return "updated";
  }

  return "skipped";
}

export async function installPlugin(options) {
  const opts = options || {};
  const configDir = resolveConfigDir(opts.configDir);
  fs.mkdirSync(configDir, { recursive: true });

  const pkgName = "@nandoblanco/opencode-token-audit";
  const matchKey = "opencode-token-audit";
  const entryStr = opts.cacheAlerts === true
    ? JSON.stringify({ package: pkgName, options: { cacheAlerts: true } })
    : JSON.stringify(pkgName);

  const jsoncCandidate = path.join(configDir, cliName + ".jsonc");
  const jsonCandidate = path.join(configDir, cliName + ".json");
  const serverConfigFile = fs.existsSync(jsoncCandidate)
    ? jsoncCandidate
    : fs.existsSync(jsonCandidate)
      ? jsonCandidate
      : jsoncCandidate;

  const serverStatus = addPluginToJsoncFile(
    serverConfigFile,
    "https://" + cliName + ".ai/config.json",
    entryStr,
    matchKey
  );

  return {
    configDir,
    serverConfigFile,
    serverStatus,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "opencode-tokens install [--dir <config-dir>] [--cache-alerts]\n" +
      "opencode-tokens [query] [--project name] [--model name] [--tag tag] [--liked] [--limit count] [--sort mode]\n" +
      "Sort: billed, total, steps, updated, newest, oldest, title, relevance\n" +
      "Commands: install, like <session>, unlike <session>, tag <session> <tags>, untag <session> <tags>, note <session> <text>\n" +
      "Tags: comma-separated, e.g. review,billing\n" +
      "In OpenCode: /tokens opens analytics (Ctrl+S sort, Ctrl+T add tags, Ctrl+R remove tags); /handoff creates a checkpoint for a fresh session."
    );
  } else if (cmd === "install" || cmd === "init" || cmd === "setup") {
    let configDir;
    let cacheAlerts = false;
    for (let i = 1; i < args.length; i++) {
      if ((args[i] === "--dir" || args[i] === "-d") && args[i + 1]) {
        configDir = args[i + 1];
        i++;
      } else if (args[i] === "--cache-alerts") {
        cacheAlerts = true;
      }
    }
    installPlugin({ configDir, cacheAlerts })
      .then((res) => {
        console.log("opencode-token-audit installed:");
        console.log("  Config file: " + res.serverConfigFile + " (" + res.serverStatus + ")");
      })
      .catch((err) => {
        console.error("Install failed:", err);
        process.exit(1);
      });
  } else {
    import("./src/tokens.ts")
      .then(({ runTokensCli }) => runTokensCli(args))
      .catch((err) => {
        console.error("Command failed:", err);
        process.exit(1);
      });
  }
}
