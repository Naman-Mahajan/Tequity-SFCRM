/**
 * tests/rateLimiter.test.ts
 * Unit tests for the TokenBucket rate limiter.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { TokenBucket } from "../src/rateLimiter";

test("acquire resolves immediately when tokens are available", async () => {
  const bucket = new TokenBucket(10);
  const start = Date.now();
  await bucket.acquire();
  assert.ok(Date.now() - start < 50, "should resolve in < 50 ms");
});

test("available decrements after acquire", async () => {
  const bucket = new TokenBucket(10);
  const before = bucket.available;
  await bucket.acquire();
  assert.equal(bucket.available, before - 1);
});

test("bucket starts full", () => {
  const bucket = new TokenBucket(5);
  assert.equal(bucket.available, 5);
});

test("bucket never exceeds capacity", async () => {
  const bucket = new TokenBucket(3);
  // Drain it
  await bucket.acquire();
  await bucket.acquire();
  await bucket.acquire();
  // Wait for more than a full refill cycle
  await new Promise(r => setTimeout(r, 1200));
  assert.ok(bucket.available <= 3);
});

test("acquire throttles when tokens are exhausted", async () => {
  // 2 rps bucket — third acquire must wait ~500 ms
  const bucket = new TokenBucket(2);
  await bucket.acquire(); // token 1
  await bucket.acquire(); // token 2 — bucket now empty
  const start = Date.now();
  await bucket.acquire(); // must wait for refill
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 400, `expected >= 400 ms wait, got ${elapsed} ms`);
});

test("multiple sequential acquires do not resolve before their turn", async () => {
  const bucket = new TokenBucket(4);
  // Drain all 4 tokens
  for (let i = 0; i < 4; i++) await bucket.acquire();
  // Next two must each wait ~250 ms (1000 ms / 4 rps)
  const t0 = Date.now();
  await bucket.acquire();
  await bucket.acquire();
  assert.ok(Date.now() - t0 >= 400, "two more tokens should take >= 400 ms");
});
