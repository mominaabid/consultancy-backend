import test from "node:test";
import assert from "node:assert/strict";
import { GeminiEmbeddingLimiter, getEmbeddingLimiterConfig, getRetryDelayMs, isRetryableEmbeddingError, retryEmbeddingRequest } from "./geminiEmbeddingLimiter.js";

test("limiter applies configured spacing and caps input rate for more than 100 inputs", async () => {
  let now = 1_000_000;
  const limiter = new GeminiEmbeddingLimiter({ maxRequestsPerMinute: 80, concurrency: 1, retryAttempts: 5, minIntervalMs: 800 }, () => now, async (ms) => { now += ms; }, () => 0);
  for (let i = 0; i < 105; i += 1) await limiter.run((request) => request(async () => i));
  assert.equal(limiter.getStatus().requestsLastMinute, 75);
  assert.equal(limiter.getStatus().maxRequestsPerMinute, 80);
  assert.ok(now >= 1_000_000 + (104 * 800));
});

test("embedding retry policy retries only temporary quota and server errors", () => {
  assert.equal(isRetryableEmbeddingError({ status: 429 }), true);
  assert.equal(isRetryableEmbeddingError({ code: "RESOURCE_EXHAUSTED" }), true);
  assert.equal(isRetryableEmbeddingError({ status: 503 }), true);
  assert.equal(isRetryableEmbeddingError({ status: 400 }), false);
  assert.equal(isRetryableEmbeddingError({ status: 401 }), false);
});

test("retry delay honors provider delay and otherwise uses exponential backoff with jitter", () => {
  assert.equal(getRetryDelayMs({ details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3s" }] }, 0, () => 0), 3000);
  assert.equal(getRetryDelayMs({}, 0, () => 0), 2000);
  assert.equal(getRetryDelayMs({}, 1, () => 0), 4000);
  assert.equal(getRetryDelayMs({}, 4, () => 0), 30000);
  assert.equal(getRetryDelayMs({}, 0, () => 0.5), 2250);
});

test("429 retry waits using backoff and eventually succeeds; invalid keys do not retry", async () => {
  const waits = [];
  let calls = 0;
  const result = await retryEmbeddingRequest(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error("quota"), { status: 429 });
    return "embedded";
  }, { maxRetries: 5, wait: async (ms) => waits.push(ms), random: () => 0 });
  assert.equal(result, "embedded");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 4000]);

  calls = 0;
  await assert.rejects(retryEmbeddingRequest(async () => {
    calls += 1;
    throw Object.assign(new Error("invalid key"), { status: 401 });
  }, { maxRetries: 5, wait: async () => { throw new Error("must not wait"); } }), /invalid key/);
  assert.equal(calls, 1);
});

test("limiter configuration defaults to a conservative shared single request", () => {
  assert.deepEqual(getEmbeddingLimiterConfig({}), { maxRequestsPerMinute: 80, concurrency: 1, retryAttempts: 5, minIntervalMs: 800 });
  assert.equal(getEmbeddingLimiterConfig({ GEMINI_EMBEDDING_MAX_REQUESTS_PER_MINUTE: "200" }).maxRequestsPerMinute, 100);
});
