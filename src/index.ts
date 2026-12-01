interface Env {
  STEAM64_ID: string;
  ADMIN_TOKEN: string;
  DB: D1Database;
}

type Outcome = "win" | "loss" | "tie";
interface Match {
  id?: string | number;
  finished_at: string;
  outcome: Outcome;
  rank: number;
  source?: "leetify" | "manual";
}
interface LeetifyProfile {
  ranks: { premier: number };
  recent_matches: Match[];
}
interface ManualMatch {
  id: number;
  finished_at: string;
  outcome: Outcome;
  rank: number;
  leetify_match_id: string | null;
}
interface Reconciliation {
  matches: Match[];
  links: Array<{ manualId: number; leetifyMatchId: string }>;
}
interface RecordResult {
  wins: number;
  losses: number;
  ties: number;
  ratingDiff: number | null;
}
interface CachedProfile {
  premier: number;
  matches: Match[];
}

const SESSION_GAP_MS = 6 * 60 * 60 * 1000;
const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
const CACHE_SECONDS = 60;
const FETCH_TIMEOUT_MS = 8_000;
const LEETIFY_PROFILE_URL = "https://api-public.cs-prod.leetify.com/v3/profile";
const inFlight = new Map<string, Promise<CachedProfile>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProfile(value: unknown): LeetifyProfile | null {
  if (!isRecord(value) || !isRecord(value.ranks) || !Array.isArray(value.recent_matches)) return null;
  const premier = value.ranks.premier;
  if (typeof premier !== "number" || !Number.isFinite(premier)) return null;

  const matches: Match[] = [];
  for (const item of value.recent_matches) {
    if (!isRecord(item)) return null;
    const finishedAt = item.finished_at;
    if (typeof finishedAt !== "string" || !Number.isFinite(Date.parse(finishedAt))) return null;
    if (item.outcome !== "win" && item.outcome !== "loss" && item.outcome !== "tie") return null;
    if (typeof item.rank !== "number" || !Number.isFinite(item.rank)) return null;
    matches.push({
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      finished_at: finishedAt,
      outcome: item.outcome,
      rank: item.rank,
      source: "leetify",
    });
  }
  return { ranks: { premier }, recent_matches: matches };
}

function reconcileMatches(apiMatches: Match[], manualMatches: ManualMatch[]): Reconciliation {
  const apiById = new Map(apiMatches
    .filter((match): match is Match & { id: string } => typeof match.id === "string")
    .map((match) => [match.id, match]));
  const reservedApiIds = new Set(manualMatches
    .map((manual) => manual.leetify_match_id)
    .filter((id): id is string => id !== null));
  const links: Reconciliation["links"] = [];
  const candidatePairs: Array<{ manual: ManualMatch; api: Match & { id: string }; distance: number }> = [];

  for (const manual of manualMatches) {
    if (manual.leetify_match_id) continue;
    for (const api of apiById.values()) {
      if (reservedApiIds.has(api.id) || api.outcome !== manual.outcome || api.rank !== manual.rank) continue;
      const distance = Math.abs(Date.parse(api.finished_at) - Date.parse(manual.finished_at));
      if (distance <= RECONCILE_WINDOW_MS) candidatePairs.push({ manual, api, distance });
    }
  }

  candidatePairs.sort((a, b) => a.distance - b.distance ||
    Date.parse(b.api.finished_at) - Date.parse(a.api.finished_at) || a.manual.id - b.manual.id);
  const claimedManualIds = new Set<number>();
  for (const pair of candidatePairs) {
    if (claimedManualIds.has(pair.manual.id) || reservedApiIds.has(pair.api.id)) continue;
    claimedManualIds.add(pair.manual.id);
    reservedApiIds.add(pair.api.id);
    links.push({ manualId: pair.manual.id, leetifyMatchId: pair.api.id });
  }

  const representedManualIds = new Set<number>([
    ...manualMatches.filter((manual) => manual.leetify_match_id && apiById.has(manual.leetify_match_id)).map((manual) => manual.id),
    ...claimedManualIds,
  ]);
  const matches: Match[] = [
    ...apiMatches.map((match) => ({ ...match, source: "leetify" as const })),
    ...manualMatches
      .filter((manual) => !representedManualIds.has(manual.id))
      .map((manual) => ({ ...manual, source: "manual" as const })),
  ];
  matches.sort((a, b) => Date.parse(b.finished_at) - Date.parse(a.finished_at));
  return { matches, links };
}

function mergeMatches(apiMatches: Match[], manualMatches: ManualMatch[]): Match[] {
  return reconcileMatches(apiMatches, manualMatches).matches;
}

function calculateRecord(premier: number, matches: Match[]): RecordResult {
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let previousSessionLastRank: number | null = null;

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    if (i > 0 && Date.parse(matches[i - 1].finished_at) - Date.parse(match.finished_at) >= SESSION_GAP_MS) {
      previousSessionLastRank = match.rank;
      break;
    }
    if (match.outcome === "win") wins += 1;
    else if (match.outcome === "loss") losses += 1;
    else ties += 1;
  }

  return {
    wins,
    losses,
    ties,
    ratingDiff: previousSessionLastRank === null ? null : premier - previousSessionLastRank,
  };
}

function formatRecord(result: RecordResult): string {
  const rating = result.ratingDiff === null
    ? "N/A"
    : `${result.ratingDiff > 0 ? "+" : ""}${result.ratingDiff.toLocaleString("en-US")}`;
  return `${result.wins}W-${result.losses}L-${result.ties}T | ${rating}`;
}

function cacheKey(steam64Id: string): Request {
  return new Request(`https://cs2-record-cache.invalid/profile/${encodeURIComponent(steam64Id)}`);
}

async function loadProfile(steam64Id: string): Promise<CachedProfile> {
  const key = cacheKey(steam64Id);
  const cache = (caches as CacheStorage & { default: Cache }).default;
  const cached = await cache.match(key);
  if (cached) {
    try {
      const value: unknown = await cached.json();
      if (isRecord(value) && typeof value.premier === "number" && Array.isArray(value.matches)) {
        const parsed = parseProfile({ ranks: { premier: value.premier }, recent_matches: value.matches });
        if (parsed) return { premier: parsed.ranks.premier, matches: parsed.recent_matches };
      }
    } catch {
      // Refresh malformed cache entries from Leetify.
    }
  }
  const pending = inFlight.get(steam64Id);
  if (pending) return pending;

  const fetchPromise = (async () => {
    const url = new URL(LEETIFY_PROFILE_URL);
    url.searchParams.set("steam64_id", steam64Id);
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Leetify returned ${response.status}`);
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new Error("Leetify returned invalid JSON");
    }
    const profile = parseProfile(json);
    if (!profile) throw new Error("Leetify profile is missing required fields");
    const result = { premier: profile.ranks.premier, matches: profile.recent_matches };
    await cache.put(key, new Response(JSON.stringify(result), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${CACHE_SECONDS}, s-maxage=${CACHE_SECONDS}`,
      },
    }));
    return result;
  })();

  inFlight.set(steam64Id, fetchPromise);
  try {
    return await fetchPromise;
  } catch (error) {
    console.error("CS2 profile refresh failed", error);
    throw error;
  } finally {
    inFlight.delete(steam64Id);
  }
}

async function getManualMatches(db: D1Database): Promise<ManualMatch[]> {
  const session = db.withSession("first-primary");
  const result = await session.prepare(
    "SELECT id, finished_at, outcome, rank, leetify_match_id FROM manual_matches ORDER BY finished_at DESC, id DESC",
  ).all<ManualMatch>();
  return result.results ?? [];
}

async function currentMatches(env: Env): Promise<{ profile: CachedProfile; manual: ManualMatch[]; merged: Match[] }> {
  const [profile, manual] = await Promise.all([
    loadProfile(env.STEAM64_ID.trim()),
    getManualMatches(env.DB),
  ]);
  const reconciliation = reconcileMatches(profile.matches, manual);
  if (reconciliation.links.length) {
    try {
      const session = env.DB.withSession("first-primary");
      for (const link of reconciliation.links) {
        await session.prepare(
          "UPDATE manual_matches SET leetify_match_id = ? WHERE id = ? AND leetify_match_id IS NULL",
        ).bind(link.leetifyMatchId, link.manualId).run();
      }
      for (const link of reconciliation.links) {
        const row = manual.find((match) => match.id === link.manualId);
        if (row) row.leetify_match_id = link.leetifyMatchId;
      }
    } catch (error) {
      console.error("Could not persist Leetify match links", error);
    }
  }
  return { profile, manual, merged: reconciliation.matches };
}

function textResponse(body: string, status = 200, cacheControl = "no-store"): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": cacheControl },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function isAuthorized(request: Request, env: Env): boolean {
  const token = env.ADMIN_TOKEN?.trim();
  return Boolean(token && request.headers.get("Authorization") === `Bearer ${token}`);
}

function adminPage(): Response {
  return new Response(ADMIN_HTML, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function adminApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (!isAuthorized(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
  const idMatch = url.pathname.match(/^\/admin\/api\/matches\/(\d+)$/);

  if (request.method === "GET" && url.pathname === "/admin/api/matches") {
    try {
      const { profile, manual, merged } = await currentMatches(env);
      return jsonResponse({
        matches: manual,
        latestRank: merged[0]?.rank ?? profile.premier,
        latestFinishedAt: merged[0]?.finished_at ?? null,
        referenceMatches: merged.map(({ finished_at, rank, source, id }) => ({ finished_at, rank, source, id })),
        fallbackRank: profile.premier,
      });
    } catch (error) {
      console.error("Could not load manual matches", error);
      return jsonResponse({ error: "Unable to load matches" }, 502);
    }
  }

  if (request.method === "POST" && url.pathname === "/admin/api/matches") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400);
    }
    if (!isRecord(body) || typeof body.finished_at !== "string" || !Number.isFinite(Date.parse(body.finished_at)) ||
      (body.outcome !== "win" && body.outcome !== "loss" && body.outcome !== "tie") ||
      typeof body.rank !== "number" || !Number.isInteger(body.rank) || body.rank < 0 || body.rank > 50_000) {
      return jsonResponse({ error: "Enter a valid time, outcome, and rank" }, 400);
    }
    try {
      const session = env.DB.withSession("first-primary");
      const result = await session.prepare(
        "INSERT INTO manual_matches (finished_at, outcome, rank) VALUES (?, ?, ?)",
      ).bind(new Date(body.finished_at).toISOString(), body.outcome, body.rank).run();
      return jsonResponse({ id: result.meta.last_row_id }, 201);
    } catch (error) {
      console.error("Could not add manual match", error);
      return jsonResponse({ error: "Unable to save match" }, 500);
    }
  }

  if (request.method === "DELETE" && url.pathname === "/admin/api/matches/matched") {
    try {
      const session = env.DB.withSession("first-primary");
      const result = await session.prepare(
        "DELETE FROM manual_matches WHERE leetify_match_id IS NOT NULL",
      ).run();
      return jsonResponse({ ok: true, deleted: result.meta.changes });
    } catch (error) {
      console.error("Could not delete matched manual matches", error);
      return jsonResponse({ error: "Unable to delete matched matches" }, 500);
    }
  }

  if (request.method === "DELETE" && idMatch) {
    try {
      const session = env.DB.withSession("first-primary");
      const result = await session.prepare("DELETE FROM manual_matches WHERE id = ?").bind(Number(idMatch[1])).run();
      return result.meta.changes > 0 ? jsonResponse({ ok: true }) : jsonResponse({ error: "Match not found" }, 404);
    } catch (error) {
      console.error("Could not delete manual match", error);
      return jsonResponse({ error: "Unable to delete match" }, 500);
    }
  }
  return jsonResponse({ error: "Not found" }, 404);
}

const ADMIN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Add CS2 match</title><style>
:root{color-scheme:dark;font:16px system-ui,sans-serif;background:#101319;color:#f3f5fa}*{box-sizing:border-box}body{margin:0;padding:20px;max-width:560px;margin-inline:auto}h1{font-size:1.6rem;margin:8px 0 18px}.panel{background:#191e27;border:1px solid #303846;border-radius:16px;padding:18px;margin:14px 0}.muted{color:#aab4c4;font-size:.9rem}.outcomes,.choices,.modes{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.choices{grid-template-columns:repeat(4,1fr);margin:12px 0}.modes{grid-template-columns:repeat(2,1fr);margin:12px 0}.outcome,.step,.choice,.mode,.save,.delete,.nav{border:1px solid #414c5e;background:#242c38;color:#fff;border-radius:12px;padding:14px;font-size:1rem}.outcome,.choice,.mode{font-weight:700}.outcome[aria-pressed=true],.choice[aria-pressed=true],.mode[aria-pressed=true]{background:#315d45;border-color:#62c78b}.outcome[data-outcome=loss][aria-pressed=true]{background:#6a3438;border-color:#ee7c83}.outcome[data-outcome=tie][aria-pressed=true]{background:#675526;border-color:#e9c15c}label{display:block;margin:16px 0 8px}.time{width:100%;padding:14px;border:1px solid #414c5e;border-radius:10px;background:#101319;color:white;font:inherit}.stepper{display:grid;grid-template-columns:repeat(7,1fr);gap:7px;align-items:center}.step{padding:12px 4px}.change{grid-column:1/-1;width:100%;text-align:center;font-size:1.8rem;font-weight:700;padding:10px;border:1px solid #414c5e;border-radius:10px;background:#101319;color:#fff;font:inherit}.save{width:100%;margin-top:18px;background:#316344;border:0;font-weight:700}.save:disabled{opacity:.6;cursor:wait}.navrow{display:flex;gap:10px;margin-top:16px}.navrow button{flex:1}.summary{display:grid;grid-template-columns:1fr auto;gap:12px;padding:8px 0;border-bottom:1px solid #303846}.summary:last-child{border:0}.msg{min-height:1.4em;margin-top:10px}.match{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 0;border-bottom:1px solid #303846}.match:last-child{border:0}.delete{padding:8px 11px;color:#ffb3b7}.hidden{display:none}input,button{touch-action:manipulation}button{cursor:pointer}
</style></head><body><h1>Missed CS2 match</h1>
<section id="step1" class="panel hidden"><div class="muted">Step 1 of 4 · What was the result?</div>
<div class="outcomes" role="group" aria-label="Match outcome"><button class="outcome" data-outcome="win" aria-pressed="false">Win</button><button class="outcome" data-outcome="loss" aria-pressed="false">Loss</button><button class="outcome" data-outcome="tie" aria-pressed="false">Tie</button></div>
<button id="next1" class="save">Next</button></section>
<section id="step2" class="panel hidden"><div class="muted">Step 2 of 4 · How much Premier rating did you gain or lose?</div>
<div class="modes"><button id="modeDelta" class="mode" aria-pressed="true">Gained / lost</button><button id="modeRank" class="mode" aria-pressed="false">Enter rank</button></div><p id="baseline" class="muted"></p><label id="changeLabel" for="change">Rating gained or lost</label><div class="stepper"><button class="step" data-delta="-100">−100</button><button class="step" data-delta="-10">−10</button><button class="step" data-delta="-1">−1</button><input id="change" class="change" type="number" min="-5000" max="5000" step="1" value="0" inputmode="numeric" aria-label="Premier rating change"><button class="step" data-delta="1">+1</button><button class="step" data-delta="10">+10</button><button class="step" data-delta="100">+100</button></div>
<p id="resultingRank" class="muted"></p><div class="navrow"><button id="back2" class="nav">Back</button><button id="next2" class="save">Next</button></div></section>
<section id="step3" class="panel hidden"><div class="muted">Step 3 of 4 · When did the match end?</div>
<div class="choices"><button class="choice" data-minutes="0" aria-pressed="true">Now</button><button class="choice" data-minutes="5" aria-pressed="false">5 min ago</button><button class="choice" data-minutes="10" aria-pressed="false">10 min ago</button><button class="choice" data-minutes="15" aria-pressed="false">15 min ago</button></div>
<button id="customTime" class="nav">Choose another time</button><label id="timeLabel" for="finished" class="hidden">Match end time (São Paulo)</label><input id="finished" class="time hidden" type="datetime-local">
<div class="navrow"><button id="back3" class="nav">Back</button><button id="next3" class="save">Review</button></div></section>
<section id="step4" class="panel hidden"><div class="muted">Step 4 of 4 · Confirm this match before saving</div><div id="summary"></div>
<div class="navrow"><button id="back4" class="nav">Edit time</button><button id="save" class="save">Confirm and save</button></div><div id="message" class="msg" role="status"></div></section>
<div id="flowMessage" class="msg" role="status"></div><section class="panel"><h2>Manual matches</h2><button id="deleteMatched" class="delete" disabled>Delete all matches matched with Leetify</button><div id="matches" class="muted">Enter admin token to load.</div></section>
<section class="panel"><label for="token">Admin token</label><input id="token" class="time" type="password" autocomplete="current-password" placeholder="Enter once per browser session"><button id="connect" class="save">Connect</button><div id="authMessage" class="msg" role="status"></div></section>
<script>
const $=s=>document.querySelector(s), $$=s=>Array.from(document.querySelectorAll(s));let outcome=null,entryMode='delta',token=sessionStorage.getItem('cs2-admin-token')||'',saving=false,lastSaveAt=0,referenceMatches=[],fallbackRank=0;
$('#token').value=token;
function partsAt(date){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date).reduce((o,p)=>(o[p.type]=p.value,o),{})}
function localNow(){const p=partsAt(new Date());return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute}
function saoPauloToIso(value){const m=value.match(/^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})$/);if(!m)throw Error('Choose a valid match time');const target=Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5]);let guess=target;for(let i=0;i<3;i++){const p=partsAt(new Date(guess));const asUtc=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute);guess+=target-asUtc}return new Date(guess).toISOString()}
$('#finished').value=localNow();
function showStep(n){[1,2,3,4].forEach(i=>$('#step'+i).classList.toggle('hidden',i!==n));$('#message').textContent='';$('#flowMessage').textContent=''}
function baselineAtTime(){const iso=saoPauloToIso($('#finished').value||localNow()),time=Date.parse(iso);const previous=referenceMatches.filter(m=>Date.parse(m.finished_at)<=time).sort((a,b)=>Date.parse(b.finished_at)-Date.parse(a.finished_at)||(b.source==='manual'?1:0)-(a.source==='manual'?1:0)||Number(b.id||0)-Number(a.id||0))[0];return{iso,base:previous?previous.rank:fallbackRank}}
function setInputValue(v){const min=entryMode==='rank'?0:-5000,max=entryMode==='rank'?50000:5000;$('#change').value=String(Math.max(min,Math.min(max,Math.round(v))));renderResultingRank()}
function resultingRankAtTime(){const{iso,base}=baselineAtTime(),raw=$('#change').value;if(raw===''||!Number.isInteger(Number(raw)))throw Error('Enter a whole number.');const entered=Number(raw);if(entryMode==='rank'){if(entered<0||entered>50000)throw Error('Rank must be between 0 and 50,000.');return{iso,base,rank:entered,delta:entered-base}}if(entered< -5000||entered>5000)throw Error('Rating change must be between −5,000 and +5,000.');return{iso,base,rank:base+entered,delta:entered}}
function setEntryMode(mode){let current;try{current=resultingRankAtTime()}catch{const{base}=baselineAtTime();current={base,rank:base+Number($('#change').value||0),delta:Number($('#change').value||0)}}entryMode=mode;$('#modeDelta').setAttribute('aria-pressed',String(mode==='delta'));$('#modeRank').setAttribute('aria-pressed',String(mode==='rank'));$('#change').min=mode==='rank'?'0':'-5000';$('#change').max=mode==='rank'?'50000':'5000';$('#change').setAttribute('aria-label',mode==='rank'?'Premier rank':'Premier rating change');$('#changeLabel').textContent=mode==='rank'?'Premier rank':'Rating gained or lost';$('#change').value=String(mode==='rank'?current.rank:current.delta);renderResultingRank()}
function setDelta(v){setInputValue(v)}
function resultingRankLabel(){const value=resultingRankAtTime();$('#baseline').textContent='Starting from rank '+value.base.toLocaleString('en-US');$('#resultingRank').textContent='New match rank: '+value.rank.toLocaleString('en-US')}
function renderResultingRank(){try{resultingRankLabel()}catch(e){$('#resultingRank').textContent=e.message}}
$$('.step').forEach(b=>b.addEventListener('click',()=>setInputValue(Number($('#change').value||0)+Number(b.dataset.delta))));
$('#modeDelta').addEventListener('click',()=>setEntryMode('delta'));$('#modeRank').addEventListener('click',()=>setEntryMode('rank'));
$('#change').addEventListener('input',renderResultingRank);
$('#change').addEventListener('change',()=>setInputValue($('#change').value===''?0:Number($('#change').value)));
$$('.outcome').forEach(b=>b.addEventListener('click',()=>{outcome=b.dataset.outcome;$$('.outcome').forEach(x=>x.setAttribute('aria-pressed',String(x===b)))}));
async function api(path,options={}){const r=await fetch(path,{...options,headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json',...(options.headers||{})}});const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(data.error||'Request failed');return data}
function timeLabel(iso){return new Intl.DateTimeFormat(undefined,{timeZone:'America/Sao_Paulo',dateStyle:'medium',timeStyle:'short'}).format(new Date(iso))}
async function refresh(){const data=await api('/admin/api/matches');referenceMatches=data.referenceMatches||[];fallbackRank=Number(data.fallbackRank||data.latestRank||0);renderResultingRank();const box=$('#matches');box.replaceChildren();const matchedCount=data.matches.filter(m=>m.leetify_match_id).length;$('#deleteMatched').disabled=matchedCount===0;if(!data.matches.length){box.textContent='No manual matches yet.';return}for(const m of data.matches){const row=document.createElement('div');row.className='match';const info=document.createElement('span');info.textContent=m.outcome.toUpperCase()+' · '+timeLabel(m.finished_at)+' · '+Number(m.rank).toLocaleString('en-US')+(m.leetify_match_id?' · Matched with Leetify':'');const del=document.createElement('button');del.className='delete';del.textContent='Delete';del.addEventListener('click',async()=>{if(!confirm('Delete this manual match?'))return;try{await api('/admin/api/matches/'+m.id,{method:'DELETE'});await refresh()}catch(e){$('#authMessage').textContent=e.message}});row.append(info,del);box.append(row)}}
$('#deleteMatched').addEventListener('click',async()=>{if(!confirm('Delete all manual matches that have been matched with Leetify? This cannot be undone.'))return;const button=$('#deleteMatched');button.disabled=true;try{const result=await api('/admin/api/matches/matched',{method:'DELETE'});$('#authMessage').textContent='Deleted '+result.deleted+' matched manual match(es).';await refresh()}catch(e){$('#authMessage').textContent=e.message;await refresh()}});
$('#connect').addEventListener('click',async()=>{token=$('#token').value.trim();if(!token){$('#authMessage').textContent='Enter the admin token.';return}sessionStorage.setItem('cs2-admin-token',token);try{await refresh();$('#step1').classList.remove('hidden');$('#authMessage').textContent='Connected.'}catch(e){$('#authMessage').textContent=e.message}});
function chooseTime(minutes){const p=partsAt(new Date(Date.now()-minutes*60000));$('#finished').value=p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute;$$('.choice').forEach(b=>b.setAttribute('aria-pressed',String(Number(b.dataset.minutes)===minutes)));$('#finished').classList.add('hidden');$('#timeLabel').classList.add('hidden');renderResultingRank()}
$$('.choice').forEach(b=>b.addEventListener('click',()=>chooseTime(Number(b.dataset.minutes))));
$('#customTime').addEventListener('click',()=>{$('#finished').classList.remove('hidden');$('#timeLabel').classList.remove('hidden');$$('.choice').forEach(b=>b.setAttribute('aria-pressed','false'));renderResultingRank()});
$('#finished').addEventListener('input',renderResultingRank);
$('#next1').addEventListener('click',()=>{if(!outcome){$('#flowMessage').textContent='Choose Win, Loss, or Tie.';return}setEntryMode('delta');setDelta(0);showStep(2)});
$('#back2').addEventListener('click',()=>showStep(1));
$('#next2').addEventListener('click',()=>{const result=resultingRankAtTime();if(result.rank<0||result.rank>50000){$('#flowMessage').textContent='The resulting rank must be between 0 and 50,000.';return}showStep(3)});
$('#back3').addEventListener('click',()=>showStep(2));
$('#next3').addEventListener('click',()=>{try{const result=resultingRankAtTime();if(result.rank<0||result.rank>50000)throw Error('The resulting rank must be between 0 and 50,000.');$('#summary').replaceChildren();const rows=[['Result',outcome.toUpperCase()],['Rating change',(result.delta>0?'+':'')+result.delta.toLocaleString('en-US')],['Match time',timeLabel(result.iso)],['Starting rank',result.base.toLocaleString('en-US')],['Resulting rank',result.rank.toLocaleString('en-US')]];for(const [label,value] of rows){const row=document.createElement('div');row.className='summary';const left=document.createElement('span');left.textContent=label;const right=document.createElement('strong');right.textContent=value;row.append(left,right);$('#summary').append(row)}showStep(4)}catch(e){$('#flowMessage').textContent=e.message}});
$('#back4').addEventListener('click',()=>showStep(3));
$('#save').addEventListener('click',async()=>{if(saving||Date.now()-lastSaveAt<700)return;saving=true;lastSaveAt=Date.now();$('#save').disabled=true;$('#save').textContent='Saving…';try{const result=resultingRankAtTime();if(result.rank<0||result.rank>50000)throw Error('The resulting rank must be between 0 and 50,000.');await api('/admin/api/matches',{method:'POST',body:JSON.stringify({finished_at:result.iso,outcome,rank:result.rank})});$('#message').textContent='Match saved.';outcome=null;setEntryMode('delta');setDelta(0);chooseTime(0);$$('.outcome').forEach(x=>x.setAttribute('aria-pressed','false'));showStep(1);await refresh()}catch(e){$('#message').textContent=e.message}finally{saving=false;$('#save').disabled=false;$('#save').textContent='Confirm and save'}});
if(token)refresh().then(()=>{$('#step1').classList.remove('hidden')}).catch(()=>{sessionStorage.removeItem('cs2-admin-token');token='';$('#token').value=''});
</script></body></html>`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/admin/matches" && request.method === "GET") return adminPage();
    if (url.pathname.startsWith("/admin/api/")) return adminApi(request, env, url);

    const endpoint = url.pathname === "/cs2/record" ? "record" : url.pathname === "/cs2/rank" ? "rank" : null;
    if (!endpoint) return textResponse("Not found", 404);
    if (request.method !== "GET") {
      const response = textResponse("Method not allowed", 405);
      response.headers.set("Allow", "GET");
      return response;
    }

    const steam64Id = env.STEAM64_ID?.trim();
    if (!steam64Id || !/^\d{17}$/.test(steam64Id)) {
      console.error("STEAM64_ID is missing or invalid");
      return textResponse("CS2 record temporarily unavailable", 503);
    }
    try {
      const { profile, merged } = await currentMatches(env);
      if (endpoint === "rank") return textResponse(merged[0] ? `CS2: ${merged[0].rank.toLocaleString("en-US")}` : "CS2: N/A");
      const latestRank = merged[0]?.rank ?? profile.premier;
      return textResponse(formatRecord(calculateRecord(latestRank, merged)));
    } catch (error) {
      console.error("CS2 result refresh failed", error);
      return textResponse("CS2 record temporarily unavailable", 502);
    }
  },
};

export { calculateRecord, formatRecord, mergeMatches, parseProfile, reconcileMatches };
