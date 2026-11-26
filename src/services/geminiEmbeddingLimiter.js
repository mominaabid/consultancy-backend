const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function positiveInteger(value, fallback, min = 1) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
}

export function getEmbeddingLimiterConfig(env = process.env) {
  return {
    maxRequestsPerMinute: Math.min(positiveInteger(env.GEMINI_EMBEDDING_MAX_REQUESTS_PER_MINUTE, 80), 100),
    concurrency: positiveInteger(env.GEMINI_EMBEDDING_CONCURRENCY, 1),
    retryAttempts: positiveInteger(env.GEMINI_EMBEDDING_RETRY_ATTEMPTS, 5),
    minIntervalMs: positiveInteger(env.GEMINI_EMBEDDING_MIN_INTERVAL_MS, 800),
  };
}

export function isRetryableEmbeddingError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || ["RESOURCE_EXHAUSTED", "UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED"].includes(error?.code);
}

export function getRetryDelayMs(error, retryNumber, random = Math.random) {
  const retryInfo = error?.details?.find?.((item) => /RetryInfo/i.test(item?.['@type'] || item?.type || ""));
  const retryAfter = error?.retryAfter ?? error?.headers?.['retry-after'] ?? error?.response?.headers?.['retry-after'];
  const raw = retryInfo?.retryDelay ?? retryAfter;
  let serverDelay = 0;
  if (typeof raw === "number") serverDelay = raw * 1000;
  else if (typeof raw === "string") {
    const seconds = raw.match(/^(\d+(?:\.\d+)?)s$/);
    if (seconds) serverDelay = Number(seconds[1]) * 1000;
    else if (/^\d+(?:\.\d+)?$/.test(raw)) serverDelay = Number(raw) * 1000;
    else if (raw) serverDelay = Math.max(0, Date.parse(raw) - Date.now());
  }
  const fallback = [2000, 4000, 8000, 16000, 30000][Math.min(retryNumber, 4)];
  return Math.max(serverDelay, fallback) + Math.floor(random() * 500);
}

export async function retryEmbeddingRequest(send, { maxRetries = 5, schedule = (request) => request(), wait = sleep, random = Math.random, onRetry = () => {} } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await schedule(send); }
    catch (error) {
      if (!isRetryableEmbeddingError(error) || attempt >= maxRetries) throw error;
      onRetry(error, attempt + 1);
      await wait(getRetryDelayMs(error, attempt, random));
    }
  }
}

export class GeminiEmbeddingLimiter {
  constructor(config = getEmbeddingLimiterConfig(), clock = Date.now, wait = sleep, random = Math.random) {
    this.config = config;
    this.clock = clock;
    this.wait = wait;
    this.random = random;
    this.queue = [];
    this.active = 0;
    this.lastStartedAt = 0;
    this.startedAt = [];
    this.retryCount = 0;
    this.requestTail = Promise.resolve();
  }

  getStatus() {
    const cutoff = this.clock() - 60_000;
    this.startedAt = this.startedAt.filter((time) => time > cutoff);
    return { requestsLastMinute: this.startedAt.length, maxRequestsPerMinute: this.config.maxRequestsPerMinute, concurrency: this.config.concurrency, retries: this.retryCount, minIntervalMs: this.config.minIntervalMs };
  }

  async run(task) {
    await new Promise((resolve) => {
      this.queue.push(resolve);
      this.drain();
    });
    try {
      return await task(async (request) => {
        const scheduled = this.requestTail.then(async () => {
          const now = this.clock();
          const cutoff = now - 60_000;
          this.startedAt = this.startedAt.filter((time) => time > cutoff);
          const intervalWait = Math.max(0, this.lastStartedAt + this.config.minIntervalMs - now);
          const quotaWait = this.startedAt.length >= this.config.maxRequestsPerMinute ? Math.max(0, this.startedAt[0] + 60_000 - now) : 0;
          const delay = Math.max(intervalWait, quotaWait);
          if (delay) await this.wait(delay);
          const startedAt = this.clock();
          this.lastStartedAt = startedAt;
          this.startedAt.push(startedAt);
        });
        this.requestTail = scheduled.catch(() => {});
        await scheduled;
        return request();
      });
    } finally {
      this.active -= 1;
      this.drain();
    }
  }

  drain() {
    while (this.active < this.config.concurrency && this.queue.length) {
      this.active += 1;
      this.queue.shift()();
    }
  }
}

export const geminiEmbeddingLimiter = new GeminiEmbeddingLimiter();
