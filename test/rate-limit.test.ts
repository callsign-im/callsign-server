import { afterEach, describe, expect, it, vi } from "vitest";
import { requestLogin } from "../src/domain/owners.ts";
import { rateLimit, resetLocalRateLimits } from "../src/lib/rate-limit.ts";
import { redis } from "../src/lib/redis.ts";
import { uuidv7 } from "../src/lib/ids.ts";

function valkeyDown() {
  return vi.spyOn(redis, "multi").mockImplementation(() => {
    throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
  });
}

async function attempts(key: string, limit: number, times: number): Promise<number> {
  let allowed = 0;
  for (let i = 0; i < times; i++) {
    try {
      await rateLimit(key, limit, 60);
      allowed += 1;
    } catch (error) {
      expect(error).toMatchObject({ code: "rate_limited" });
    }
  }
  return allowed;
}

describe("rate limits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetLocalRateLimits();
  });

  it("counts in Valkey", async () => {
    expect(await attempts(`test:${uuidv7()}`, 3, 5)).toBe(3);
  });

  it("keep holding when Valkey is unreachable", async () => {
    valkeyDown();
    expect(await attempts(`test:${uuidv7()}`, 3, 5)).toBe(3);
  });

  it("keep holding when Valkey answers with an error", async () => {
    vi.spyOn(redis, "multi").mockReturnValue({
      incr: () => ({
        expire: () => ({ exec: () => Promise.resolve([[new Error("READONLY"), null]]) }),
      }),
    } as unknown as ReturnType<typeof redis.multi>);
    expect(await attempts(`test:${uuidv7()}`, 2, 4)).toBe(2);
  });

  it("count each key on its own while Valkey is down", async () => {
    valkeyDown();
    const first = `test:${uuidv7()}`;
    const second = `test:${uuidv7()}`;
    expect(await attempts(first, 1, 2)).toBe(1);
    expect(await attempts(second, 1, 2)).toBe(1);
  });

  it("still stop sign-in floods while Valkey is down", async () => {
    valkeyDown();
    const email = `flood-${uuidv7()}@example.com`;
    for (let i = 0; i < 5; i++) await requestLogin(email, "203.0.113.7");
    await expect(requestLogin(email, "203.0.113.7")).rejects.toMatchObject({
      code: "rate_limited",
    });
  });

  it("start a fresh window after the old one ends", async () => {
    valkeyDown();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:05Z"));
      const key = `test:${uuidv7()}`;
      expect(await attempts(key, 2, 3)).toBe(2);
      vi.setSystemTime(new Date("2026-12-10T12:01:05Z"));
      expect(await attempts(key, 2, 3)).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
