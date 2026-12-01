import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { calculateRecord, formatRecord, mergeMatches, parseProfile, reconcileMatches } from "../src/index";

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
    expect(parsed && formatRecord(calculateRecord(parsed.ranks.premier, parsed.recent_matches))).toBe("3W-2L-1T | N/A");
  });

  it("starts a new session at exactly six hours", () => {
    const parsed = parseProfile(profile([match(0, "win", 1), match(6, "loss", 2)]));
    expect(parsed && formatRecord(calculateRecord(parsed.ranks.premier, parsed.recent_matches))).toBe("1W-0L-0T | +12,300");
  });

  it("keeps matches less than six hours apart in one session", () => {
    const parsed = parseProfile(profile([match(0, "tie", 1), match(5.99, "win", 2)]));
    expect(parsed && calculateRecord(parsed.ranks.premier, parsed.recent_matches)).toEqual({ wins: 1, losses: 0, ties: 1, ratingDiff: null });
  });

  it("uses the match immediately before the detected break for the difference", () => {
    const parsed = parseProfile(profile([
      match(0, "win", 12_000),
      match(1, "loss", 11_900),
      match(8, "tie", 11_852),
      match(9, "win", 10_000),
    ]));
    expect(parsed && formatRecord(calculateRecord(parsed.ranks.premier, parsed.recent_matches))).toBe("1W-1L-0T | +450");
  });

  it("returns N/A when no previous session is available", () => {
    const parsed = parseProfile(profile([match(0, "loss", 1)]));
    expect(parsed && formatRecord(calculateRecord(parsed.ranks.premier, parsed.recent_matches))).toBe("0W-1L-0T | N/A");
  });

  it("returns a zero record for empty history", () => {
    const parsed = parseProfile(profile([]));
    expect(parsed && formatRecord(calculateRecord(parsed.ranks.premier, parsed.recent_matches))).toBe("0W-0L-0T | N/A");
  });

  it("rejects missing or invalid required fields", () => {
    expect(parseProfile({ ranks: {}, recent_matches: [] })).toBeNull();
    expect(parseProfile(profile([{ finished_at: "bad", outcome: "win", rank: 1 }]))).toBeNull();
    expect(parseProfile(profile([{ finished_at: new Date().toISOString(), outcome: "draw", rank: 1 }]))).toBeNull();
    expect(parseProfile(profile([{ finished_at: new Date().toISOString(), outcome: "win", rank: "1" }]))).toBeNull();
  });

  it("merges newest first and prefers Leetify for a duplicate match", () => {
    const api = [{ id: "api-1", ...match(1, "win", 120), source: "leetify" as const }];
    const manual = [
      { id: 1, ...match(0.99, "win", 120), leetify_match_id: null },
      { id: 2, ...match(0, "loss", 130), leetify_match_id: null },
    ];
    const merged = mergeMatches(api, manual);
    expect(merged.map((m) => [m.outcome, m.rank, m.source])).toEqual([
      ["loss", 130, "manual"],
      ["win", 120, "leetify"],
    ]);
  });
  it("links delayed matches once, within a 24-hour window and on exact result/rank", () => {
    const api = [{ id: "api-1", ...match(0, "win", 12_000) }];
    const delayed = [{ id: 1, ...match(3, "win", 12_000), leetify_match_id: null }];
    const linked = reconcileMatches(api, delayed);
    expect(linked.matches).toHaveLength(1);
    expect(linked.links).toEqual([{ manualId: 1, leetifyMatchId: "api-1" }]);
    expect(reconcileMatches(api, [{ id: 1, ...match(24, "win", 12_000), leetify_match_id: null }]).links).toHaveLength(1);
    expect(reconcileMatches(api, [{ id: 1, ...match(24.001, "win", 12_000), leetify_match_id: null }]).links).toHaveLength(0);
    expect(reconcileMatches(api, [{ id: 1, ...match(1, "win", 12_001), leetify_match_id: null }]).links).toHaveLength(0);
    expect(reconcileMatches(api, [{ id: 1, ...match(1, "loss", 12_000), leetify_match_id: null }]).links).toHaveLength(0);
  });

  it("uses closest candidates one-to-one and retains a linked manual fallback", () => {
    const api = [
      { id: "near", ...match(0, "win", 12_000) },
      { id: "far", ...match(12, "win", 12_000) },
    ];
    const manual = [
      { id: 1, ...match(1, "win", 12_000), leetify_match_id: null },
      { id: 2, ...match(2, "win", 12_000), leetify_match_id: null },
    ];
    expect(reconcileMatches(api, manual).links).toEqual([
      { manualId: 1, leetifyMatchId: "near" },
      { manualId: 2, leetifyMatchId: "far" },
    ]);
    const linked = [{ id: 3, ...match(1, "tie", 12_100), leetify_match_id: "dropped" }];
    expect(reconcileMatches([], linked).matches).toMatchObject([{ id: 3, source: "manual" }]);
  });

});

describe("Worker endpoint and cache", () => {
  let cache: MemoryCache;
  let upstreamFetch: ReturnType<typeof vi.fn>;
  let manualRows: Array<{ id: number; finished_at: string; outcome: "win" | "loss" | "tie"; rank: number; leetify_match_id: string | null }>;
  let nextId: number;
  let db: unknown;

  beforeEach(() => {
    cache = new MemoryCache();
    vi.stubGlobal("caches", { default: cache });
    upstreamFetch = vi.fn();
    vi.stubGlobal("fetch", upstreamFetch);
    manualRows = [];
    nextId = 1;
    db = {
      withSession: () => ({
        prepare: (sql: string) => ({
          all: async () => ({ results: [...manualRows].sort((a, b) => b.finished_at.localeCompare(a.finished_at)) }),
          bind: (...values: unknown[]) => ({
            run: async () => {
              if (sql.startsWith("INSERT")) {
                const row = { id: nextId++, finished_at: String(values[0]), outcome: values[1] as "win" | "loss" | "tie", rank: Number(values[2]), leetify_match_id: null };
                manualRows.push(row);
                return { meta: { last_row_id: row.id, changes: 1 } };
              }
              if (sql.startsWith("UPDATE")) {
                const row = manualRows.find((item) => item.id === Number(values[1]) && item.leetify_match_id === null);
                if (row) row.leetify_match_id = String(values[0]);
                return { meta: { last_row_id: 0, changes: row ? 1 : 0 } };
              }
              if (sql.startsWith("DELETE")) {
                const before = manualRows.length;
                manualRows = manualRows.filter((row) => row.id !== Number(values[0]));
                return { meta: { last_row_id: 0, changes: before - manualRows.length } };
              }
              return { meta: { last_row_id: 0, changes: 0 } };
            },
          }),
        }),
      }),
    };
  });

  afterEach(() => vi.unstubAllGlobals());

  const call = (path = "/cs2/record", init?: RequestInit) => worker.fetch(
    new Request(`https://worker.example${path}`, init),
    { STEAM64_ID: "76561198203919867", ADMIN_TOKEN: "test-token", DB: db as never },
  );

  it("returns the formatted current Premier rank", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 100)])), { status: 200 }));
    const response = await call("/cs2/rank");
    expect(await response.text()).toBe("CS2: 100");
    expect(response.headers.get("Content-Type")).toContain("text/plain");
  });

  it("shares the profile cache between record and rank endpoints", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 100)])), { status: 200 }));
    expect(await (await call("/cs2/rank")).text()).toBe("CS2: 100");
    expect(await (await call("/cs2/record")).text()).toBe("1W-0L-0T | N/A");
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it("fetches once and serves the cached response until it expires", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 100)])), { status: 200 }));
    expect(await (await call()).text()).toBe("1W-0L-0T | N/A");
    expect((await call()).headers.get("Cache-Control")).toBe("no-store");
    expect([...cache.values.values()][0].response.headers.get("Cache-Control")).toContain("max-age=60");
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

  it("selects the newest match rank from manual data or Leetify", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(1, "win", 10_100)])), { status: 200 }));
    manualRows.push({ id: 1, ...match(0, "loss", 10_125) });
    expect(await (await call("/cs2/rank")).text()).toBe("CS2: 10,125");
    expect(await (await call("/cs2/record")).text()).toBe("1W-1L-0T | N/A");
  });

  it("persists a discovered link across requests and returns one match", async () => {
    const apiMatch = { id: "delayed-1", ...match(0, "win", 10_000) };
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([apiMatch])), { status: 200 }));
    manualRows.push({ id: 1, ...match(3, "win", 10_000), leetify_match_id: null });
    expect(await (await call()).text()).toBe("1W-0L-0T | N/A");
    expect(manualRows[0].leetify_match_id).toBe("delayed-1");
    expect(await (await call()).text()).toBe("1W-0L-0T | N/A");
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it("uses N/A when there are no matches", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([])), { status: 200 }));
    expect(await (await call("/cs2/rank")).text()).toBe("CS2: N/A");
  });

  it("protects the admin API and adds, lists, and deletes matches", async () => {
    const denied = await call("/admin/api/matches");
    expect(denied.status).toBe(401);
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(0, "win", 10_000)])), { status: 200 }));
    const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const added = await call("/admin/api/matches", {
      method: "POST", headers,
      body: JSON.stringify({ finished_at: match(0, "loss", 10_050).finished_at, outcome: "loss", rank: 10_050 }),
    });
    expect(added.status).toBe(201);
    const listed = await call("/admin/api/matches", { headers });
    const listedBody = await listed.json();
    expect(listedBody).toMatchObject({ matches: [{ id: 1, outcome: "loss", rank: 10_050 }], latestRank: 10_000 });
    expect(listedBody.referenceMatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "manual", id: 1, rank: 10_050 }),
    ]));
    const deleted = await call("/admin/api/matches/1", { method: "DELETE", headers });
    expect(deleted.status).toBe(200);
    expect(manualRows).toHaveLength(0);
  });

  it("serves the click-friendly admin form with timezone picker and bounded rank controls", async () => {
    const response = await call("/admin/matches");
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('type="datetime-local"');
    expect(html).toContain('id="change" class="change" type="number"');
    expect(html).toContain('id="modeRank" class="mode" aria-pressed="false">Enter rank');
    expect(html).toContain("mode==='rank'?current.rank:current.delta");
    expect(html).toContain("Step 4 of 4 · Confirm this match before saving");
    expect(html).toContain('data-minutes="5"');
    expect(html).toContain('data-minutes="10"');
    expect(html).toContain("Confirm and save");
    expect(html).toContain("if(saving||Date.now()-lastSaveAt<700)return");
    expect(html).toContain("$('#save').disabled=true");
    expect(html).toContain("America/Sao_Paulo");
    expect(html).toContain("Date.parse(m.finished_at)<=time");
    expect(html).toContain("b.source==='manual'");
    expect(html).toContain('data-delta="-100"');
    expect(html).toContain('data-delta="100"');
    expect(html).toContain('data-minutes="15"');
    expect(html).toContain("rating change");
    expect(html).toContain("referenceMatches=data.referenceMatches||[]");
    expect(html).toContain("Matched with Leetify");
  });

  it("reflects manual edits immediately while Leetify profile stays cached", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(1, "win", 10_000)])), { status: 200 }));
    expect(await (await call("/cs2/rank")).text()).toBe("CS2: 10,000");
    manualRows.push({ id: 1, ...match(0, "tie", 10_025) });
    expect(await (await call("/cs2/rank")).text()).toBe("CS2: 10,025");
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it("uses the newest merged match rank, including a manual match, for the record delta", async () => {
    upstreamFetch.mockResolvedValue(new Response(JSON.stringify(profile([match(8, "loss", 11_852)])), { status: 200 }));
    manualRows.push({ id: 1, ...match(0, "win", 12_345) });
    expect(await (await call("/cs2/record")).text()).toBe("1W-0L-0T | +493");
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
