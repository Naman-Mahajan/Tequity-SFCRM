/**
 * tests/config.test.ts
 * Unit tests for loadDotEnv() and the config default values.
 *
 * We test loadDotEnv in isolation by writing temp files and importing
 * the function directly.  config itself is tested for its defaults only
 * (the live process.env values are set by the time the module loads,
 * so we just verify the shape and fallback logic of int() / str()).
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { loadDotEnv } from "../src/config";

let TMP: string;
before(() => { TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sf-config-test-")); });
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function writeDotEnv(content: string): string {
  const p = path.join(TMP, `.env-${Date.now()}`);
  fs.writeFileSync(p, content, "utf8");
  return p;
}

test("loadDotEnv does nothing when file does not exist", () => {
  // Should not throw
  loadDotEnv(path.join(TMP, "nonexistent.env"));
});

test("loadDotEnv sets an env var from a plain KEY=VALUE line", () => {
  const p = writeDotEnv("LDTEST_A=hello\n");
  delete process.env.LDTEST_A;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_A, "hello");
  delete process.env.LDTEST_A;
});

test("loadDotEnv strips double-quote wrappers from values", () => {
  const p = writeDotEnv('LDTEST_B="world"\n');
  delete process.env.LDTEST_B;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_B, "world");
  delete process.env.LDTEST_B;
});

test("loadDotEnv strips single-quote wrappers from values", () => {
  const p = writeDotEnv("LDTEST_C='value'\n");
  delete process.env.LDTEST_C;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_C, "value");
  delete process.env.LDTEST_C;
});

test("loadDotEnv skips comment lines", () => {
  const p = writeDotEnv("# this is a comment\nLDTEST_D=42\n");
  delete process.env.LDTEST_D;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_D, "42");
  delete process.env.LDTEST_D;
});

test("loadDotEnv skips blank lines without throwing", () => {
  const p = writeDotEnv("\n\n   \nLDTEST_E=ok\n");
  delete process.env.LDTEST_E;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_E, "ok");
  delete process.env.LDTEST_E;
});

test("loadDotEnv does NOT override a variable already set in process.env", () => {
  process.env.LDTEST_F = "original";
  const p = writeDotEnv("LDTEST_F=overridden\n");
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_F, "original");
  delete process.env.LDTEST_F;
});

test("loadDotEnv handles CRLF line endings", () => {
  const p = writeDotEnv("LDTEST_G=crlf\r\nLDTEST_H=also\r\n");
  delete process.env.LDTEST_G;
  delete process.env.LDTEST_H;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_G, "crlf");
  assert.equal(process.env.LDTEST_H, "also");
  delete process.env.LDTEST_G;
  delete process.env.LDTEST_H;
});

test("loadDotEnv handles a line with no value (KEY=)", () => {
  const p = writeDotEnv("LDTEST_EMPTY=\n");
  delete process.env.LDTEST_EMPTY;
  loadDotEnv(p);
  assert.equal(process.env.LDTEST_EMPTY, "");
  delete process.env.LDTEST_EMPTY;
});

test("config defaults are the expected demo-safe values", async () => {
  // Spin up a child process with a clean env (no SF_* vars set) to verify
  // the fallback values in config.ts.  We write a temp script file to avoid
  // Windows shell-quoting issues with inline -e code.
  const { execSync } = await import("node:child_process");
  const scriptPath = path.join(TMP, "check-config.ts");
  fs.writeFileSync(scriptPath, `
    const { config } = require(${JSON.stringify(path.join(__dirname, "..", "src", "config"))});
    process.stdout.write(JSON.stringify({
      portalPort: config.portalPort,
      sfPort: config.sfPort,
      sfIntegrationUser: config.sfIntegrationUser,
      sfWebhookSecret: config.sfWebhookSecret,
      sfApiToken: config.sfApiToken,
      sfRatePerSecond: config.sfRatePerSecond,
    }));
  `);
  const result = execSync(
    `node --require ts-node/register "${scriptPath}"`,
    {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
      // Strip every SF_* variable so we get the defaults
      env: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("SF_") && k !== "PORTAL_PORT")
      ) as NodeJS.ProcessEnv,
    }
  );
  // stdout may have ts-node warnings before the JSON — find the JSON object
  const jsonStart = result.indexOf("{");
  const cfg = JSON.parse(result.slice(jsonStart));
  assert.equal(cfg.portalPort, 3000);
  assert.equal(cfg.sfPort, 3001);
  assert.equal(cfg.sfIntegrationUser, "sync@tequity-portal.example");
  assert.equal(cfg.sfWebhookSecret, "");
  assert.equal(cfg.sfApiToken, "demo-token");
  assert.equal(cfg.sfRatePerSecond, 5);
});
