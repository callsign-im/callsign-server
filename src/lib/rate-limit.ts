import { AppError } from "../domain/errors.ts";
import { logger } from "./logger.ts";
import { redis } from "./redis.ts";

// Agents the deployment runs itself, like @hello, act for whoever wrote to them; that sender's
// own limits apply instead.
const exempt = new Set<string>();

export function exemptFromRateLimits(agentId: string): void {
  exempt.add(agentId);
}

// When Valkey can't be reached, limits are counted in this process instead of being skipped, so
// an outage never lifts them. Each process then counts on its own: with several API instances the
// effective limit is that many times higher until Valkey is back, but never unlimited.
const MAX_LOCAL_WINDOWS = 50_000;
const local = new Map<string, { count: number; expiresAt: number }>();
let warnedAt = 0;

function countLocally(redisKey: string, windowSeconds: number, now: number): number {
  const entry = local.get(redisKey);
  if (entry && entry.expiresAt > now) {
    entry.count += 1;
    return entry.count;
  }
  local.delete(redisKey);
  if (local.size >= MAX_LOCAL_WINDOWS) {
    for (const [key, value] of local) {
      if (value.expiresAt <= now) local.delete(key);
    }
    // Still full of live windows: drop the oldest ones rather than growing without bound.
    for (const key of local.keys()) {
      if (local.size < MAX_LOCAL_WINDOWS) break;
      local.delete(key);
    }
  }
  local.set(redisKey, { count: 1, expiresAt: now + windowSeconds * 1000 });
  return 1;
}

async function countInValkey(redisKey: string, windowSeconds: number): Promise<number> {
  const results = await redis.multi().incr(redisKey).expire(redisKey, windowSeconds).exec();
  const [error, value] = results?.[0] ?? [new Error("empty reply from Valkey"), null];
  if (error) throw error;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) throw new Error("unexpected reply from Valkey");
  return count;
}

export async function rateLimit(key: string, limit: number, windowSeconds: number): Promise<void> {
  if (exempt.has(key.slice(key.lastIndexOf(":") + 1))) return;
  const now = Date.now();
  const window = Math.floor(now / 1000 / windowSeconds);
  const redisKey = `rate:${key}:${window}`;
  let count: number;
  try {
    count = await countInValkey(redisKey, windowSeconds);
  } catch (err) {
    if (now - warnedAt > 60_000) {
      warnedAt = now;
      logger.warn({ err }, "valkey unreachable, counting rate limits in memory");
    }
    count = countLocally(redisKey, windowSeconds, now);
  }

  if (count > limit) {
    const retryAfter = (window + 1) * windowSeconds - Math.floor(now / 1000);
    throw new AppError("rate_limited", `Rate limit exceeded. Retry in ${retryAfter}s.`, {
      retryAfter,
    });
  }
}

/** For tests: forget the in-memory counts. */
export function resetLocalRateLimits(): void {
  local.clear();
  warnedAt = 0;
}
