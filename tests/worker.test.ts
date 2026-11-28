import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { calculateRecord, formatRecord, parseProfile } from "../src/index";

const HOUR = 60 * 60 * 1000;
const base = Date.parse("2026-11-05T12:00:00.000Z");

function match(hoursAgo: number, outcome: "win" | "loss" | "tie", rank: number) {
  return { finished_at: new Date(base - hoursAgo * HOUR).toISOString(), outcome, rank };
}

function profile(matches: unknown[], premier = 12_302) {
  return { ranks: { premier }, recent_matches: matches };
}

class MemoryCache {
  values = new Map<string, { response: Response; expiresAt: number }>();
  now = 0;

  async match(request: Request): Promise<Response | undefined> {
    const item = this.values.get(request.url);
    if (!item || item.expiresAt <= this.now) {
      this.values.delete(request.url);
      return undefined;
    }
    return item.response.clone();
  }

  async put(request: Request, response: Response): Promise<void> {
    const maxAge = Number(response.headers.get("Cache-Control")?.match(/max-age=(\d+)/)?.[1] ?? 0);
    this.values.set(request.url, { response: response.clone(), expiresAt: this.now + maxAge * 1000 });
  }
}

describe("session record calculation", () => {
  it("counts wins, losses, and ties in one session", () => {
    const parsed = parseProfile(profile([match(0, "win", 1), match(1, "loss", 2), match(2, "tie", 3), match(3, "win", 4), match(4, "loss", 5), match(5, "win", 6)]));
    expect(parsed && formatRecord(calculateRecord(parsed))).toBe("3W-2L-1T | N/A");
  });

  it("starts a new session at exactly six hours", () => {
    const parsed = parseProfile(profile([match(0, "win", 1), match(6, "loss", 2)]));
    expect(parsed && formatRecord(calculateRecord(parsed))).toBe("1W-0L-0T | +12,300");
  });

  it("keeps matches less than six hours apart in one session", () => {
    const parsed = parseProfile(profile([match(0, "tie", 1), match(5.99, "win", 2)]));
    expect(parsed && calculateRecord(parsed)).toEqual({ wins: 1, losses: 0, ties: 1, ratingDiff: null });
  });

  it("uses the match immediately before the detected break for the difference", () => {
    const parsed = parseProfile(profile([
      match(0, "win", 12_000),
      match(1, "loss", 11_900),
      match(8, "tie", 11_852),
      match(9, "win", 10_000),
    ]));
    expect(parsed && formatRecord(calculateRecord(parsed))).toBe("1W-1L-0T | +450");
  });

  it("returns N/A when no previous session is available", () => {
    const parsed = parseProfile(profile([match(0, "loss", 1)]));
    expect(parsed && formatRecord(calculateRecord(parsed))).toBe("0W-1L-0T | N/A");
  });

  it("returns a zero record for empty history", () => {
    const parsed = parseProfile(profile([]));
    expect(parsed && formatRecord(calculateRecord(parsed))).toBe("0W-0L-0T | N/A");
  });

  it("rejects missing or invalid required fields", () => {
    expect(parseProfile({ ranks: {}, recent_matches: [] })).toBeNull();
    expect(parseProfile(profile([{ finished_at: "bad", outcome: "win", rank: 1 }]))).toBeNull();
    expect(parseProfile(profile([{ finished_at: new Date().toISOString(), outcome: "draw", rank: 1 }]))).toBeNull();
    expect(parseProfile(profile([{ finished_at: new Date().toISOString(), outcome: "win", rank: "1" }]))).toBeNull();
  });
});

describe("Worker endpoint and cache", () => {
  let cache: MemoryCache;
  let upstreamFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cache = new MemoryCache();
    vi.stubGlobal("caches", { default: cache });
    upstreamFetch = vi.fn();
    vi.stubGlobal("fetch", upstreamFetch);
  });

  afterEach(() => vi.unstubAllGlobals());

  const call = (path = "/cs2/record") => worker.fetch(new Request(`https://worker.example${path}`), { STEAM64_ID: "76561198203919867" });

  it("returns the formatted current Premier rank", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 100)])), { status: 200 }));
    const response = await call("/cs2/rank");
    expect(await response.text()).toBe("CS2: 12,302");
    expect(response.headers.get("Content-Type")).toContain("text/plain");
  });

  it("shares the profile cache between record and rank endpoints", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 100)])), { status: 200 }));
    expect(await (await call("/cs2/rank")).text()).toBe("CS2: 12,302");
    expect(await (await call("/cs2/record")).text()).toBe("1W-0L-0T | N/A");
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it("fetches once and serves the cached response until it expires", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 100)])), { status: 200 }));
    expect(await (await call()).text()).toBe("1W-0L-0T | N/A");
    expect((await call()).headers.get("Cache-Control")).toContain("max-age=60");
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    cache.now = 60_000;
    await call();
    expect(upstreamFetch).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent misses", async () => {
    let resolveFetch!: (response: Response) => void;
    upstreamFetch.mockImplementation(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    const first = call();
    const second = call();
    await vi.waitFor(() => expect(upstreamFetch).toHaveBeenCalledTimes(1));
    resolveFetch(new Response(JSON.stringify(profile([match(0, "loss", 100)])), { status: 200 }));
    const results = await Promise.all([first, second]);
    expect(await results[0].text()).toBe("0W-1L-0T | N/A");
    expect(await results[1].text()).toBe("0W-1L-0T | N/A");
  });

  it.each([
    ["HTTP failure", () => Promise.resolve(new Response("private upstream detail", { status: 503 }))],
    ["invalid JSON", () => Promise.resolve(new Response("not json", { status: 200 }))],
    ["timeout/network error", () => Promise.reject(new Error("network failure"))],
  ])("handles Leetify %s without caching a failure", async (_label, implementation) => {
    upstreamFetch.mockImplementation(implementation);
    const response = await call();
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("CS2 record temporarily unavailable");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(cache.values.size).toBe(0);
  });
});
