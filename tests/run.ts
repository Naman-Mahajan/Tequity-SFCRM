/**
 * tests/run.ts
 * Minimal test runner — globs tests/*.test.ts and passes them to node --test.
 * Invoked by: npm test
 *
 * Why not shell glob?  PowerShell does not expand globs in CLI args, and a
 * cross-platform glob in package.json "test" script is fragile.
 * This runner works identically on Windows and Unix.
 */

import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const testsDir = path.join(__dirname);
const files = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => path.join(testsDir, f));

if (files.length === 0) {
  console.error("No test files found in tests/");
  process.exit(1);
}

console.log(`Running ${files.length} test file(s)...\n`);

const result = spawnSync(
  process.execPath,
  [
    "--require",
    "ts-node/register",
    "--test",
    "--test-reporter",
    "spec",
    "--test-concurrency",
    "1",   // run test files sequentially — the in-process store is shared
    ...files,
  ],
  {
    stdio: "inherit",
    cwd: path.join(__dirname, ".."),
  }
);

process.exit(result.status ?? 1);
