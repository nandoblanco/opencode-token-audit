import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installPlugin } from "../cli.js";

const { version: currentVersion } = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
);

test("installPlugin writes V2 plugin entry into opencode.jsonc only and preserves comments", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-token-audit-cfg-"));
  const tmpOpts = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-token-audit-opts-"));
  try {
    const jsoncPath = path.join(tmpDir, "opencode.jsonc");
    fs.writeFileSync(
      jsoncPath,
      '{\n  // Keep user comment\n  "plugins": [\n    "opencode-local-search"\n  ]\n}\n',
      "utf8"
    );

    const first = await installPlugin({ configDir: tmpDir });
    assert.equal(first.serverStatus, "updated");
    assert.equal(fs.existsSync(path.join(tmpDir, "cli.json")), false);

    const updated = fs.readFileSync(jsoncPath, "utf8");
    assert.ok(updated.includes("// Keep user comment"));
    assert.ok(updated.includes('"@nandoblanco/opencode-token-audit"'));

    const second = await installPlugin({ configDir: tmpDir });
    assert.equal(second.serverStatus, "already-present");

    const withOpts = await installPlugin({ configDir: tmpOpts, cacheAlerts: true });
    assert.equal(withOpts.serverStatus, "created");
    const parsed = JSON.parse(fs.readFileSync(withOpts.serverConfigFile, "utf8"));
    assert.deepEqual(parsed.plugins, [
      { package: "@nandoblanco/opencode-token-audit", options: { cacheAlerts: true } }
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpOpts, { recursive: true, force: true });
  }
});

test("installPlugin replaces legacy package and local entries while preserving options and comments", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-token-audit-migrate-"));
  try {
    const jsoncPath = path.join(tmpDir, "opencode.jsonc");
    for (const entry of [
      '"@nandoblanco/opencode-local-tokens"',
      '{ "package": "@nandoblanco/opencode-local-tokens@0.1.3", "options": { "cacheAlerts": true, "note": "opencode-local-tokens" } }',
      '"C:/plugins/opencode-local-tokens"',
    ]) {
      fs.writeFileSync(jsoncPath, '{\n  // Keep opencode-local-tokens comment\n  "plugins": ["other-plugin", ' + entry + ']\n}\n');
      const result = await installPlugin({ configDir: tmpDir });
      assert.equal(result.serverStatus, "updated");
      const updated = fs.readFileSync(jsoncPath, "utf8");
      assert.ok(updated.includes("// Keep opencode-local-tokens comment"));
      const parsed = JSON.parse(updated.replace(/\/\/[^\n]*/g, ""));
      const expected = entry.startsWith("{")
        ? { package: `@nandoblanco/opencode-token-audit@${currentVersion}`, options: { cacheAlerts: true, note: "opencode-local-tokens" } }
        : "@nandoblanco/opencode-token-audit";
      assert.deepEqual(parsed.plugins, ["other-plugin", expected]);
      assert.equal((await installPlugin({ configDir: tmpDir })).serverStatus, "already-present");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installPlugin migrates pinned npm and GitHub targets to the current release and refuses conflicting entries", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-token-audit-pins-"));
  try {
    const file = path.join(tmpDir, "opencode.jsonc");
    for (const legacy of [
      "opencode-local-tokens@0.1.2",
      "@nandoblanco/opencode-local-tokens@latest",
      "github:nandoblanco/opencode-local-tokens",
      "github:nandoblanco/opencode-local-tokens#v0.1.3",
    ]) {
      fs.writeFileSync(file, JSON.stringify({ plugins: [{ package: legacy, options: { cacheAlerts: true } }] }));
      assert.equal((await installPlugin({ configDir: tmpDir })).serverStatus, "updated");
      const target = /[@#](?:0|latest|v)/.test(legacy) ? `@nandoblanco/opencode-token-audit@${currentVersion}` : "@nandoblanco/opencode-token-audit";
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).plugins, [{ package: target, options: { cacheAlerts: true } }]);
    }
    for (const plugins of [
      ["@nandoblanco/opencode-token-audit", "@nandoblanco/opencode-local-tokens"],
      [{ package: "@nandoblanco/opencode-local-tokens", options: { cacheAlerts: true } }, "@nandoblanco/opencode-token-audit"],
      ["@nandoblanco/opencode-local-tokens", "github:nandoblanco/opencode-local-tokens#v0.1.3"],
    ]) {
      const raw = JSON.stringify({ plugins });
      fs.writeFileSync(file, raw);
      await assert.rejects(installPlugin({ configDir: tmpDir }), /Multiple Token Audit entries/);
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
