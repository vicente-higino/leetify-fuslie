interface Env {
  STEAM64_ID: string;
}

interface LeetifyMatch {
  finished_at: string;
  outcome: "win" | "loss" | "tie";
  rank: number;
}

interface LeetifyProfile {
  ranks: { premier: number };
  recent_matches: LeetifyMatch[];
}

interface RecordResult {
  wins: number;
  losses: number;
  ties: number;
  ratingDiff: number | null;
}

interface CachedResults {
  record: string;
  rank: string;
}

const SESSION_GAP_MS = 6 * 60 * 60 * 1000;
const CACHE_SECONDS = 60;
const FETCH_TIMEOUT_MS = 8_000;
const LEETIFY_PROFILE_URL = "https://api-public.cs-prod.leetify.com/v3/profile";

// In-flight promises coalesce concurrent misses within this Worker isolate.
// Cloudflare Cache API entries themselves are local to a data center.
const inFlight = new Map<string, Promise<CachedResults>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProfile(value: unknown): LeetifyProfile | null {
  if (!isRecord(value) || !isRecord(value.ranks) || !Array.isArray(value.recent_matches)) {
    return null;
  }

  const premier = value.ranks.premier;
  if (typeof premier !== "number" || !Number.isFinite(premier)) return null;

  const matches: LeetifyMatch[] = [];
  for (const item of value.recent_matches) {
    if (!isRecord(item)) return null;
    const finishedAt = item.finished_at;
    const timestamp = typeof finishedAt === "string" ? Date.parse(finishedAt) : Number.NaN;
    if (!Number.isFinite(timestamp)) return null;
    if (item.outcome !== "win" && item.outcome !== "loss" && item.outcome !== "tie") return null;
    if (typeof item.rank !== "number" || !Number.isFinite(item.rank)) return null;
    matches.push({ finished_at: finishedAt as string, outcome: item.outcome, rank: item.rank });
  }

  return { ranks: { premier }, recent_matches: matches };
}

function calculateRecord(profile: LeetifyProfile): RecordResult {
  const matches = profile.recent_matches;
  if (matches.length === 0) return { wins: 0, losses: 0, ties: 0, ratingDiff: null };

  let wins = 0;
  let losses = 0;
  let ties = 0;
  let previousSessionLastRank: number | null = null;

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    if (i > 0) {
      const newerTime = Date.parse(matches[i - 1].finished_at);
      const olderTime = Date.parse(match.finished_at);
      if (newerTime - olderTime >= SESSION_GAP_MS) {
        // The older match immediately before this gap is the previous session's
        // last match; its rank is the required comparison point.
        previousSessionLastRank = match.rank;
        break;
      }
    }

    if (match.outcome === "win") wins += 1;
    else if (match.outcome === "loss") losses += 1;
    else ties += 1;
  }

  return {
    wins,
    losses,
    ties,
    ratingDiff: previousSessionLastRank === null ? null : profile.ranks.premier - previousSessionLastRank,
  };
}

function formatRecord(result: RecordResult): string {
  const rating = result.ratingDiff === null
    ? "N/A"
    : `${result.ratingDiff > 0 ? "+" : ""}${result.ratingDiff.toLocaleString("en-US")}`;
  return `${result.wins}W-${result.losses}L-${result.ties}T | ${rating}`;
}

function cacheKey(steam64Id: string): Request {
  return new Request(`https://cs2-record-cache.invalid/results/${encodeURIComponent(steam64Id)}`);
}

async function loadResults(steam64Id: string): Promise<CachedResults> {
  const key = cacheKey(steam64Id);
  const cache = (caches as CacheStorage & { default: Cache }).default;
  const cached = await cache.match(key);
  if (cached) {
    try {
      const value: unknown = await cached.json();
      if (isRecord(value) && typeof value.record === "string" && typeof value.rank === "string") {
        return { record: value.record, rank: value.rank };
      }
    } catch {
      // Ignore a malformed cache entry and refresh it from Leetify.
    }
  }

  const pending = inFlight.get(steam64Id);
  if (pending) return pending;

  const request = (async () => {
    const upstreamUrl = new URL(LEETIFY_PROFILE_URL);
    upstreamUrl.searchParams.set("steam64_id", steam64Id);
    const upstream = await fetch(upstreamUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!upstream.ok) throw new Error(`Leetify returned ${upstream.status}`);

    let json: unknown;
    try {
      json = await upstream.json();
    } catch {
      throw new Error("Leetify returned invalid JSON");
    }

    const profile = parseProfile(json);
    if (!profile) throw new Error("Leetify profile is missing required fields");

    const results = {
      record: formatRecord(calculateRecord(profile)),
      rank: `CS2: ${profile.ranks.premier.toLocaleString("en-US")}`,
    };
    await cache.put(key, new Response(JSON.stringify(results), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${CACHE_SECONDS}, s-maxage=${CACHE_SECONDS}`,
      },
    }));
    return results;
  })();

  inFlight.set(steam64Id, request);
  try {
    return await request;
  } catch (error) {
    // Keep upstream detail in server logs only; failed results are never cached.
    console.error("CS2 profile refresh failed", error);
    throw error;
  } finally {
    inFlight.delete(steam64Id);
  }
}

async function serve(steam64Id: string, result: "record" | "rank"): Promise<Response> {
  try {
    const results = await loadResults(steam64Id);
    return new Response(results[result], {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": `public, max-age=${CACHE_SECONDS}, s-maxage=${CACHE_SECONDS}`,
      },
    });
  } catch {
    return new Response("CS2 record temporarily unavailable", {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

function unavailable(status = 503): Response {
  return new Response("CS2 record temporarily unavailable", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const endpoint = url.pathname === "/cs2/record" ? "record" : url.pathname === "/cs2/rank" ? "rank" : null;
    if (!endpoint) return new Response("Not found", { status: 404 });

    const steam64Id = env.STEAM64_ID?.trim();
    if (!steam64Id || !/^\d{17}$/.test(steam64Id)) {
      console.error("STEAM64_ID is missing or invalid");
      return unavailable();
    }

    return serve(steam64Id, endpoint);
  },
};

export { calculateRecord, formatRecord, parseProfile };
