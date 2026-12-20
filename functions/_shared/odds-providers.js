import { retainSchedule } from "./odds-schedule.js";
import { NFL_TEAMS } from "./nfl-teams.js";
import { validMoneylinePrice, resolveMoneylineRows } from './moneyline.js';
import { providerFetch, sharedFeed } from "./feed-cache.js";
// Provider adapters: request/normalization semantics are independent of cache policy.
import {
  currentNflWeek,
  weekWindow,
  REGULAR_SEASON_WEEKS,
  seasonTypeFor,
  testConfig,
  pickCutoff,
} from "./nfl.js";
import { espnScoreboardEvents } from "./espn.js";
import { loadScoreboardSeed } from "./scoreseed.js";
const API_BASE =
  "https://api.the-odds-api.com/v4/sports/americanfootball_nfl/odds";
function currentSeasonWeek(env) {
  const cur = currentNflWeek(new Date(), env);
  const week =
    cur.status === "postseason" ? REGULAR_SEASON_WEEKS : cur.week || 1;
  return { season: cur.season || 2026, week };
}

function normalizeOddsApi(events) {
  return events.map((ev) => {
    const out = {
      id: ev.id,
      kickoff: ev.commence_time,
      home: ev.home_team,
      away: ev.away_team,
      books: {},
    };
    for (const bk of ev.bookmakers || []) {
      const key = bk.key;
      if (!["fanduel", "draftkings"].includes(key)) continue;
      const bookOut = { spread: null, total: null, updated: bk.last_update };
      for (const m of bk.markets || []) {
        if (m.key === "spreads") {
          const home = m.outcomes.find((o) => o.name === ev.home_team);
          const away = m.outcomes.find((o) => o.name === ev.away_team);
          if (home && away) {
            const favTeam = home.point < 0 ? ev.home_team : ev.away_team;
            const line = Math.min(home.point, away.point);
            const favPrice = home.point < 0 ? home.price : away.price;
            const dogPrice = home.point < 0 ? away.price : home.price;
            bookOut.spread = { fav: favTeam, line, favPrice, dogPrice };
          }
        }
        if (m.key === "totals") {
          const over = m.outcomes.find((o) => o.name === "Over");
          const under = m.outcomes.find((o) => o.name === "Under");
          if (over && under) {
            bookOut.total = {
              point: over.point,
              overPrice: over.price,
              underPrice: under.price,
            };
          }
        }
      }
      out.books[key] = bookOut;
    }
    return out;
  });
}

async function fetchOddsApi(env) {
  const apiUrl = new URL(API_BASE);
  apiUrl.searchParams.set("apiKey", env.ODDS_API_KEY);
  apiUrl.searchParams.set("regions", "us");
  apiUrl.searchParams.set("markets", "spreads,totals");
  apiUrl.searchParams.set("oddsFormat", "american");
  apiUrl.searchParams.set("bookmakers", "fanduel,draftkings");
  apiUrl.searchParams.set("dateFormat", "iso");
  const win = weekWindow(currentSeasonWeek(env).week, env);
  apiUrl.searchParams.set("commenceTimeFrom", win.from);
  apiUrl.searchParams.set("commenceTimeTo", win.to);

  const r = await providerFetch(env, "oddsapi", apiUrl, { signal: AbortSignal.timeout(5000) }, 2);
  if (!r.ok) throw new Error(`odds-api ${r.status}: ${await r.text()}`);
  const events = await r.json();
  return {
    source: "the-odds-api",
    live: true,
    fetched_at: new Date().toISOString(),
    remaining: r.headers.get("x-requests-remaining"),
    used: r.headers.get("x-requests-used"),
    games: normalizeOddsApi(events),
  };
}

// ── Source 2: ESPN scoreboard (free consensus line) ─────────────────────────
const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// Normalize raw ESPN scoreboard events → the board's games[] shape. Exported so
// the seed endpoint (fed ESPN events from a GitHub runner, which can reach ESPN
// when the CF colo can't) reuses the exact same parsing.
export function normalizeEspnEvents(events, env) {
  const games = [];
  for (const ev of events || []) {
    const comp = ev.competitions?.[0];
    if (!comp) continue;
    const competitors = comp.competitors || [];
    const homeC = competitors.find((c) => c.homeAway === "home");
    const awayC = competitors.find((c) => c.homeAway === "away");
    const home = homeC?.team?.displayName,
      away = awayC?.team?.displayName;
    if (!home || !away) continue;

    const o = (comp.odds || [])[0];
    const books = {};
    if (o) {
      // Favorite: prefer ESPN's explicit flags, else parse "ABBR -6.5".
      let favTeam = null;
      if (o.homeTeamOdds?.favorite) favTeam = home;
      else if (o.awayTeamOdds?.favorite) favTeam = away;
      let mag = typeof o.spread === "number" ? Math.abs(o.spread) : null;
      const detail = String(o.details || "");
      const dm = detail.match(/(-?\d+(?:\.\d+)?)/);
      if (mag == null && dm) mag = Math.abs(parseFloat(dm[1]));
      if (!favTeam && detail) {
        const favAbbr = detail.split(/\s+/)[0].toUpperCase();
        if (String(homeC?.team?.abbreviation || "").toUpperCase() === favAbbr)
          favTeam = home;
        else if (
          String(awayC?.team?.abbreviation || "").toUpperCase() === favAbbr
        )
          favTeam = away;
      }
      const homeFav = favTeam === home;
      const spread =
        favTeam && mag != null
          ? {
              fav: favTeam,
              line: -Math.abs(mag),
              favPrice: numOrNull(
                homeFav
                  ? o.homeTeamOdds?.spreadOdds
                  : o.awayTeamOdds?.spreadOdds,
              ),
              dogPrice: numOrNull(
                homeFav
                  ? o.awayTeamOdds?.spreadOdds
                  : o.homeTeamOdds?.spreadOdds,
              ),
            }
          : null;
      const total =
        numOrNull(o.overUnder) != null
          ? {
              point: Number(o.overUnder),
              overPrice: numOrNull(o.overOdds),
              underPrice: numOrNull(o.underOdds),
            }
          : null;
      if (spread || total)
        books.espn = {
          spread,
          total,
          updated: null,
          provider: o.provider?.name || "ESPN",
        };
    }
    // Preseason test insurance: ESPN rarely carries a preseason line, so seed a
    // nominal FD line (home a small favorite) to keep the board pickable if the
    // real FD/DK feed had no coverage. Marked so it's obviously a test line.
    if (testConfig(env) && !Object.keys(books).length) {
      books.fanduel = {
        spread: { fav: home, line: -2.5, favPrice: -110, dogPrice: -110 },
        total: { point: 38.5, overPrice: -110, underPrice: -110 },
        updated: null,
        provider: "Preseason test line",
      };
    }
    games.push({ id: ev.id, kickoff: ev.date, home, away, books });
  }
  return games;
}

async function fetchEspn(env) {
  const { season, week } = currentSeasonWeek(env);
  let events,
    seeded = false;
  try {
    events = await espnScoreboardEvents(season, seasonTypeFor(env), week);
  } catch (error) {
    events = await loadScoreboardSeed(env, season, week, seasonTypeFor(env));
    if (!events?.length) throw error;
    seeded = true;
  }
  const games = normalizeEspnEvents(events, env);
  if (!games.length) throw new Error("espn: no games");
  return {
    source: "espn",
    live: !seeded,
    stale: seeded,
    season,
    week,
    fetched_at: new Date().toISOString(),
    games,
  };
}

// ── Source: SharpAPI (free tier = FanDuel + DraftKings, 60s pregame) ─────────
// SharpAPI returns a flat, one-row-per-selection schema; the exact field that
// holds the spread/total number is not documented (it appears inside the
// `selection` string, e.g. "Over 44.5"), so parsing is deliberately defensive
// and team names are canonicalized to match the ESPN / Odds-API convention.
// Hit /api/odds?debug=sharp (with SHARPAPI_KEY set) to inspect a raw sample.
const _normName = (s) =>
  String(s || "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
function canonicalNflTeam(input) {
  const n = _normName(input);
  if (!n) return null;
  // Exact match first (abbr / full / nickname) so short abbreviations can't be
  // swallowed by a loose substring hit (e.g. "PHI" ⊂ "miamidolphins").
  for (const [abbr, full] of NFL_TEAMS) {
    if (
      n === _normName(abbr) ||
      n === _normName(full) ||
      n === _normName(full.split(" ").pop())
    )
      return full;
  }
  // Loose containment only for longer strings, to avoid 2-3 char collisions.
  if (n.length >= 5) {
    for (const [, full] of NFL_TEAMS) {
      const fn = _normName(full),
        nick = _normName(full.split(" ").pop());
      if (fn.includes(n) || n.includes(fn) || n.includes(nick)) return full;
    }
  }
  return String(input); // unknown -> pass through unchanged
}
// Extract the line/point from whatever field or string carries it.
function sharpPoint(row) {
  for (const k of [
    "point",
    "line",
    "handicap",
    "value",
    "spread",
    "total",
    "number",
    "points",
  ]) {
    if (row[k] != null && Number.isFinite(Number(row[k])))
      return Number(row[k]);
  }
  const m = String(row.selection ?? "").match(/(-?\d+(?:\.\d+)?)\s*$/);
  if (m) return Number(m[1]);
  const mi = String(row.id ?? "").match(/(-?\d+(?:\.\d+)?)\s*$/);
  return mi ? Number(mi[1]) : null;
}
const sharpBookKey = (sb) => {
  const s = String(sb || "").toLowerCase();
  if (s.includes("fanduel") || s === "fd") return "fanduel";
  if (s.includes("draftking") || s === "dk") return "draftkings";
  return null;
};

// SharpAPI mixes the main line with alternate lines (e.g. -3.5 main, -7 alt),
// and its is_main_line flag is only reliably set on one side. So we bucket by
// line magnitude and pick the MAIN line: prefer a magnitude that has any
// main-flagged row, breaking ties by whichever prices sit closest to -110
// (the standard main-line juice; alternates carry skewed prices).
const _juiceDist = (...prices) =>
  prices.reduce((s, p) => s + (p == null ? 200 : Math.abs(p + 110)), 0);
function resolveSpread(rows, g) {
  if (!rows.length) return null;
  const byMag = new Map();
  for (const r of rows) {
    const mag = Math.abs(r.point);
    const e =
      byMag.get(mag) ||
      byMag.set(mag, { mag, fav: null, dog: null, main: false }).get(mag);
    if (r.point < 0) e.fav = r;
    else if (r.point > 0) e.dog = r;
    else {
      e.fav = e.fav || r;
      e.dog = e.dog || r;
    }
    if (r.isMain) e.main = true;
  }
  const cands = [...byMag.values()];
  const pool = cands.some((c) => c.main) ? cands.filter((c) => c.main) : cands;
  pool.sort(
    (a, c) =>
      _juiceDist(a.fav?.price, a.dog?.price) -
      _juiceDist(c.fav?.price, c.dog?.price),
  );
  const pick = pool[0];
  let favTeam =
    pick.fav?.team ||
    (pick.dog?.team ? (pick.dog.team === g.home ? g.away : g.home) : null);
  if (!favTeam) return null;
  return {
    fav: favTeam,
    line: -Math.abs(pick.mag),
    favPrice: pick.fav?.price ?? null,
    dogPrice: pick.dog?.price ?? null,
    ...(pick.fav?.updated && pick.dog?.updated ? {updated:[pick.fav.updated,pick.dog.updated].sort()[0]} : {}),
  };
}
// Conservative board safety limits, not proof of market identity or universal
// historical bounds. Unknown markets must be rejected independently below.
const TOTAL_MIN = 28, TOTAL_MAX = 75, SPREAD_MAX = 30;
export const plausibleTotalPoint = (p) => Number.isFinite(p) && p >= TOTAL_MIN && p <= TOTAL_MAX;
export const plausibleSpreadLine = (l) => Number.isFinite(l) && Math.abs(l) <= SPREAD_MAX;

function resolveTotal(rows) {
  if (!rows.length) return null;
  const byPoint = new Map();
  for (const r of rows) {
    const e =
      byPoint.get(r.point) ||
      byPoint
        .set(r.point, { point: r.point, over: null, under: null, main: false })
        .get(r.point);
    if (r.ou === "over") e.over = r;
    else if (r.ou === "under") e.under = r;
    if (r.isMain) e.main = true;
  }
  const cands = [...byPoint.values()];
  const pool = cands.some((c) => c.main) ? cands.filter((c) => c.main) : cands;
  pool.sort(
    (a, c) =>
      _juiceDist(a.over?.price, a.under?.price) -
      _juiceDist(c.over?.price, c.under?.price),
  );
  const pick = pool[0];
  return {
    point: pick.point,
    overPrice: pick.over?.price ?? null,
    underPrice: pick.under?.price ?? null,
    ...(pick.over?.updated && pick.under?.updated ? {updated:[pick.over.updated,pick.under.updated].sort()[0]} : {}),
  };
}

// Recover only uniquely corroborated, two-sided quotes when a book's main
// market was entirely mislabeled as alternate. Never relax invalid/stale flags
// or replace a main quote; each book retains its own number and prices.
function recoverFlaggedMarkets(g, books) {
  const balanced = (p) =>
    Number.isInteger(p) && ((p >= -150 && p <= -100) || (p >= 100 && p <= 130));
  const candidates = (book, type) => {
    const groups = new Map();
    for (const row of book[`_alternate_${type}`] || []) {
      if (!row.marketId || !balanced(row.price)) continue;
      const key = `${row.marketId}:${Math.abs(row.point)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [...groups.values()].flatMap((rows) => {
      if (rows.length !== 2) return [];
      if (type === "spread") {
        const [a, b] = rows;
        if (
          a.point !== -b.point ||
          a.point === 0 ||
          a.team === b.team ||
          ![g.home, g.away].includes(a.team) ||
          ![g.home, g.away].includes(b.team)
        )
          return [];
        return [resolveSpread(rows, g)];
      }
      if (
        !rows.some((r) => r.ou === "over") ||
        !rows.some((r) => r.ou === "under")
      )
        return [];
      return [resolveTotal(rows)];
    });
  };
  const agrees = (a, b, type) =>
    a &&
    b &&
    (type === "spread"
      ? a.fav === b.fav && Math.abs(a.line - b.line) <= 1
      : Math.abs(a.point - b.point) <= 3);
  for (const type of ["spread", "total"]) {
    const pending = Object.fromEntries(
      ["fanduel", "draftkings"].map((k) => [
        k,
        g.books[k] ? candidates(g.books[k], type) : [],
      ]),
    );
    const restore = {};
    for (const key of ["fanduel", "draftkings"]) {
      if (books[key]?.[type]) continue;
      const other = key === "fanduel" ? "draftkings" : "fanduel";
      const anchors = books[other]?.[type]
        ? [books[other][type]]
        : pending[other];
      const matches = pending[key].filter((a) =>
        anchors.some((b) => agrees(a, b, type)),
      );
      if (matches.length === 1) restore[key] = matches[0];
    }
    // If both main markets are absent, both books must have a unique match.
    for (const [key, quote] of Object.entries(restore)) {
      const other = key === "fanduel" ? "draftkings" : "fanduel";
      if (!books[other]?.[type] && !restore[other]) continue;
      books[key] ||= {
        spread: null,
        total: null,
        updated: g.books[key].updated || null,
      };
      books[key][type] = quote;
    }
  }
}

export function normalizeSharp(rows) {
  // exported for tests; CF ignores non-handler exports
  // First pass: bucket every spread/total selection (main + alternate) per game+book.
  const games = new Map();
  for (const row of rows || []) {
    if (
      row.is_player_prop === true ||
      row.is_active === false ||
      row.is_stale_pregame_price === true ||
      row.is_impossible_scoreline === true
    )
      continue;
    // Only explicitly supported full-game points markets belong on this board.
    // A derivative's own is_main_line flag says nothing about its game scope.
    // Normalize spelling separators, but never strip period/team qualifiers.
    const mt = String(row.market_type ?? row.market ?? "").trim().toLowerCase()
      .replace(/[\s/-]+/g, "_");
    const isSpread = /^(?:point_spread|spread|spreads|handicap|full_game_point_spread|full_game_spread)$/.test(mt);
    const isTotal = /^(?:total_points|points_total|total|totals|over_under|full_game_total_points|full_game_total)$/.test(mt);
    const isMoneyline = /^(?:moneyline|money_line|h2h|full_game_moneyline)$/.test(mt);
    if (!isSpread && !isTotal && !isMoneyline) continue;
    const book = sharpBookKey(row.sportsbook);
    if (!book) continue;
    const home = canonicalNflTeam(row.home_team ?? row.home);
    const away = canonicalNflTeam(row.away_team ?? row.away);
    if (!home || !away) continue;
    const key = `${away}@${home}`;
    let g = games.get(key);
    if (!g) {
      g = {
        id: row.event_id ?? key,
        sharp_event_ids: [],
        kickoff: null,
        home,
        away,
        books: {},
      };
      games.set(key, g);
    }
    if (
      !row.espn_supplement && row.event_id != null &&
      !g.sharp_event_ids.includes(String(row.event_id))
    )
      g.sharp_event_ids.push(String(row.event_id));
    if (!g.kickoff) g.kickoff = sharpRowKickoff(row);
    const b = g.books[book] || (g.books[book] = { _spread: [], _total: [], _moneyline: [] });
    if (isMoneyline) {
      if (row.is_alternate_line === true) continue;
      const price = Number(row.odds_american);
      if (!validMoneylinePrice(price) || !Number.isFinite(Date.parse(row.timestamp))) continue;
      const named = canonicalNflTeam(row.selection);
      const side = String(row.team_side ?? row.selection_type ?? '').toLowerCase();
      const resolved = side === 'home' || side === 'away' ? side : named === home ? 'home' : named === away ? 'away' : 'unknown';
      b._moneyline.push({side:resolved,price,updated:row.timestamp});
      if (!b.updated || Date.parse(row.timestamp) > Date.parse(b.updated)) b.updated = row.timestamp;
      if (row.espn_supplement) b.supplementedAt = row.timestamp;
      continue;
    }
    if (
      Number.isFinite(Date.parse(row.timestamp)) &&
      (!b.updated || Date.parse(row.timestamp) > Date.parse(b.updated))
    )
      b.updated = row.timestamp;
    if (row.espn_supplement) b.supplementedAt = row.timestamp;
    const pt = sharpPoint(row);
    if (pt == null) continue;
    // Drop out-of-band numbers here as well as on the way out: a derivative
    // market sets is_main_line on its own rows, which would otherwise let it
    // win resolveTotal's main-line pool outright.
    if (isTotal ? !plausibleTotalPoint(pt) : !plausibleSpreadLine(pt)) continue;
    const price = Number.isFinite(Number(row.odds_american))
      ? Number(row.odds_american)
      : null;
    const isMain = row.is_main_line === true;
    const stype = String(row.selection_type ?? "").toLowerCase();
    const sel = String(row.selection ?? "").toLowerCase();
    if (isTotal) {
      const ou = stype === "over" || stype === "under" ? stype
        : !stype ? sel.match(/^(over|under)\b/)?.[1] : null;
      if (!ou) continue;
      if (row.is_alternate_line === true) {
        (b._alternate_total ||= []).push({
          point: pt,
          ou,
          price,
          isMain,
          marketId: row.market_id,
          updated: row.timestamp,
        });
      } else b._total.push({ point: pt, ou, price, isMain, updated: row.timestamp });
    } else {
      const side = String(row.team_side ?? stype).toLowerCase();
      const team =
        side === "home"
          ? home
          : side === "away"
            ? away
            : canonicalNflTeam(
                String(row.selection ?? "")
                  .replace(/\s*[-+]?\d+(?:\.\d+)?\s*$/, "")
                  .trim(),
              );
      if (row.is_alternate_line === true) {
        (b._alternate_spread ||= []).push({
          point: pt,
          team,
          price,
          isMain,
          marketId: row.market_id,
          updated: row.timestamp,
        });
      } else b._spread.push({ point: pt, team, price, isMain, updated: row.timestamp });
    }
  }
  // Second pass: resolve each book's main spread + total, drop empties.
  const out = [];
  for (const g of games.values()) {
    const books = {};
    for (const [bk, b] of Object.entries(g.books)) {
      const spread = resolveSpread(b._spread, g);
      const total = resolveTotal(b._total);
      const moneyline = resolveMoneylineRows(b._moneyline);
      if (spread || total || moneyline)
        books[bk] = {
          spread,
          total,
          ...(moneyline ? {moneyline} : {}),
          updated: b.supplementedAt || b.updated || null,
          ...(b.supplementedAt
            ? { supplemental: true, provider: "DraftKings via ESPN" }
            : {}),
        };
    }
    recoverFlaggedMarkets(g, books);
    if (Object.keys(books).length) {
      g.books = books;
      out.push(g);
    }
  }
  return out;
}

// SharpAPI is cursor-paginated (~50 rows/page); a full FD+DK spread+total week
// is ~3 pages. Follow pagination.has_more, capped so a runaway can't loop.
export async function fetchSharpRaw(env, maxPages = 8, overrides = null, priority = "board") {
  // exported for tests
  const base = "https://api.sharpapi.io/api/v1/odds";
  const q = {
    league: "nfl",
    sportsbook: "fanduel,draftkings",
    market: "point_spread,total_points,moneyline",
    limit: "200",
    ...(overrides || {}),
  };
  const all = [];
  // How the pull went, for the board's diagnostics: pages spent and why it
  // stopped early, if it did.
  const stats = { pages: 0, truncated: null };
  const deadline = Date.now() + 6000;
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    if (Date.now() >= deadline) { stats.truncated = "deadline"; break; }
    const url = new URL(base);
    for (const [k, v] of Object.entries(q))
      if (v !== undefined && v !== null) url.searchParams.set(k, v);
    if (cursor) url.searchParams.set("cursor", cursor);
    let r;
    try {
      r = await providerFetch(env, "sharp", url, {
        headers: { "X-API-Key": env.SHARPAPI_KEY },
        signal: AbortSignal.timeout(3000),
      }, 1, priority);
    } catch (e) {
      // Our own per-minute budget ran out mid-pull: keep the pages already
      // in, like a 429 below, rather than discarding the whole board.
      if (all.length && /feed-budget-wait/.test(String(e?.message))) { stats.truncated = "budget"; break; }
      throw e;
    }
    stats.pages++;
    if (!r.ok) {
      // SharpAPI's free tier caps at ~12 requests/min; a paginated pull can trip
      // that mid-stream (429). Keep whatever we've already paged in rather than
      // discarding the entire fetch — a partial slate beats a blank one. Only
      // surface the error when page 0 itself failed (nothing to salvage), so the
      // caller can fall back or serve stale.
      if (all.length) { stats.truncated = `http-${r.status}`; break; }
      throw new Error(
        `sharpapi ${r.status}: ${(await r.text()).slice(0, 200)}`,
      );
    }
    const j = await r.json();
    const rows = Array.isArray(j)
      ? j
      : (j.data ?? j.odds ?? j.results ?? j.events ?? []);
    all.push(...rows);
    const pg = j && j.pagination;
    if (!pg || !pg.has_more || !pg.next_cursor) break;
    if (page === maxPages - 1) stats.truncated = "max-pages";
    cursor = pg.next_cursor;
  }
  Object.defineProperty(all, "stats", { value: stats, enumerable: false });
  return all;
}
// One event's complete odds (main and alternate, every market) in a single
// request. Only full-game spread/total rows are kept. Fail-soft per event.
async function fetchSharpEventRows(env, ids) {
  const rows = [];
  for (const id of ids) {
    try {
      const r = await providerFetch(env, "sharp", `https://api.sharpapi.io/api/v1/events/${encodeURIComponent(id)}/odds`, {
        headers: { "X-API-Key": env.SHARPAPI_KEY }, signal: AbortSignal.timeout(3000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const data = Array.isArray(j) ? j : j.data;
      if (Array.isArray(data)) rows.push(...data.filter(row => String(row.event_id) === id && row.is_player_prop !== true &&
        /spread|handicap|total|moneyline|money_line|h2h/i.test(String(row.market_type ?? row.market ?? ""))));
    } catch { /* budget or provider failure: keep what the main pull has */ }
  }
  return rows;
}

// SharpAPI dropped event_start_time from its odds rows in December 2026. With
// no start time every row fell outside the pick week and the board lost all
// of its lines. The event IDs still carry the game's US date
// (nfl_bengals_panthers_2026-12-20_b2), which is enough to place a row in a
// week; the ESPN schedule gives the exact kickoff of that matchup on that date.
const validTime = (t) => t != null && t !== "" && Number.isFinite(Date.parse(t));
export function sharpRowKickoff(row, schedule = null) {
  for (const t of [row?.event_start_time, row?.start_time, row?.commence_time, row?.kickoff])
    if (validTime(t)) return t;
  const m = /_(\d{4}-\d{2}-\d{2})(?:_|$)/.exec(String(row?.event_id ?? ""));
  if (!m) return null;
  // A US game date runs from about 17:00 UTC to 04:00 UTC the next morning.
  const estimate = Date.parse(`${m[1]}T17:00:00Z`);
  if (!Number.isFinite(estimate)) return null;
  const home = canonicalNflTeam(row.home_team ?? row.home?.name ?? row.home);
  const away = canonicalNflTeam(row.away_team ?? row.away?.name ?? row.away);
  const known = home && away ? schedule?.get(`${away}@${home}`) : null;
  const offset = Date.parse(known) - estimate;
  if (offset >= -6 * 3600000 && offset <= 13 * 3600000) return known;
  return new Date(estimate).toISOString();
}
// Fill in each row's start time in place, so the week filters and the
// started-game checks below keep working on rows that arrive without one.
export function withSharpKickoffs(rows, events) {
  const schedule = scheduleKickoffs(events);
  for (const r of rows || []) {
    if (validTime(r?.event_start_time)) continue;
    const kickoff = sharpRowKickoff(r, schedule);
    if (kickoff) r.event_start_time = kickoff;
  }
  return rows;
}

// Bookmaker event times can differ by a few minutes. Match the current week's
// persisted ESPN schedule so the board countdown agrees with the pick guard.
function scheduleKickoffs(events) {
  return new Map(
    (events || []).flatMap((ev) => {
      const cs = ev.competitions?.[0]?.competitors || [];
      const home = canonicalNflTeam(
        cs.find((c) => c.homeAway === "home")?.team?.displayName,
      );
      const away = canonicalNflTeam(
        cs.find((c) => c.homeAway === "away")?.team?.displayName,
      );
      return home && away && Number.isFinite(Date.parse(ev.date))
        ? [[`${away}@${home}`, ev.date]]
        : [];
    }),
  );
}

export function alignSharpKickoffs(games, events) {
  const schedule = scheduleKickoffs(events);
  return games.map((g) => {
    const kickoff = schedule.get(`${g.away}@${g.home}`);
    return kickoff &&
      Math.abs(Date.parse(kickoff) - Date.parse(g.kickoff)) <= 3600000
      ? { ...g, kickoff }
      : g;
  });
}

// ESPN's current scoreboard names its sportsbook and carries exact current
// prices under pointSpread/total.*.close. Never relabel consensus or opening odds.
export function espnDraftKingsRows(events, games, updatedAt, now = Date.now()) {
  const age = now - Date.parse(updatedAt);
  if (!Number.isFinite(age) || age < 0 || age > 15 * 60 * 1000) return [];
  const out = [];
  const price = (v) =>
    /^[+-]?\d+$/.test(String(v)) && Math.abs(Number(v)) >= 100
      ? Number(v)
      : null;
  const line = (v, prefix = "") => {
    const text = String(v ?? "").replace(new RegExp(`^[${prefix || " "}]`), "");
    return /^[+-]?\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
  };
  for (const ev of events || []) {
    const comp = ev.competitions?.[0],
      cs = comp?.competitors || [];
    const home = cs.find((c) => c.homeAway === "home")?.team?.displayName;
    const away = cs.find((c) => c.homeAway === "away")?.team?.displayName;
    const g = games.find(
      (g) =>
        g.home === home &&
        g.away === away &&
        Math.abs(Date.parse(g.kickoff) - Date.parse(ev.date)) <= 3600000,
    );
    if (!g) continue;
    const odds = comp.odds?.find(
      (o) =>
        String(o.provider?.id) === "100" && o.provider?.name === "DraftKings",
    );
    if (!odds) continue;
    for (const type of ["spread", "total", "moneyline"]) {
      const existing = g.books?.draftkings?.[type];
      if (
        existing &&
        (type === "spread"
          ? [existing.favPrice, existing.dogPrice]
          : type === "moneyline" ? [existing.homePrice, existing.awayPrice] : [existing.overPrice, existing.underPrice]
        ).every((p) => Number.isFinite(p) && Math.abs(p) >= 100)
      )
        continue;
      const sides = type !== "total" ? ["home", "away"] : ["over", "under"];
      const market = type === "spread" ? odds.pointSpread : type === "moneyline" ? odds.moneyline : odds.total;
      const quotes = sides.map((side) => ({
        side,
        point: line(market?.[side]?.close?.line, type === "total" ? "ou" : ""),
        price: price(market?.[side]?.close?.odds),
      }));
      if (quotes.some((q) => (type !== "moneyline" && q.point === null) || q.price === null)) continue;
      if (
        type !== "moneyline" && (type === "spread"
          ? quotes[0].point !== -quotes[1].point || quotes[0].point === 0
          : quotes[0].point !== quotes[1].point || quotes[0].point <= 0)
      )
        continue;
      for (const q of quotes)
        out.push({
          home_team: home,
          away_team: away,
          event_id: g.id,
          event_start_time: ev.date,
          sportsbook: "draftkings",
          market_type: type === "spread" ? "point_spread" : type === "moneyline" ? "moneyline" : "total_points",
          market_id: `espn:${ev.id}:${type}`,
          selection_type: q.side,
          line: q.point,
          odds_american: q.price,
          is_main_line: true,
          is_active: true,
          timestamp: updatedAt,
          espn_supplement: true,
        });
    }
  }
  return out;
}

async function fetchSharpApi(env) {
  const curPeriod = currentSeasonWeek(env);
  if (Date.now() >= pickCutoff(curPeriod.season, curPeriod.week, env).getTime())
    return {source:"sharpapi",live:false,locked:true,games:[],fetched_at:new Date().toISOString()};
  const window = weekWindow(curPeriod.week,env);
  // Main lines only. Alternate lines were ~98% of the rows (391 of 400 in a
  // measured pull on Oct 8): the unfiltered pull spent the whole SharpAPI
  // minute and still stopped after a couple of games, leaving most of the
  // board without FanDuel and seven games without an event ID for their prop
  // menus. Main lines for the whole week fit in about two pages.
  const MAIN = { is_main_line: "true" };
  let seedEvents = null;
  try {
    seedEvents = await loadScoreboardSeed(env, curPeriod.season, curPeriod.week, seasonTypeFor(env));
  } catch { /* Event-ID dates still place rows in the week. */ }
  const catalog = await sharedFeed(env,`sharp-catalog-v4:${curPeriod.season}:${curPeriod.week}`,10*60*1000,async()=>{
    const rows = withSharpKickoffs(await fetchSharpRaw(env, 8, MAIN), seedEvents);
    const current = rows.filter(r=>Date.parse(r.event_start_time)>=Date.parse(window.from) && Date.parse(r.event_start_time)<Date.parse(window.to));
    return { rows:current,ids:[...new Set(current.map(r=>r.event_id).filter(Boolean))],fetched_at:new Date().toISOString(),
      stats:{ ...(rows.stats||{}), rows: rows.length, week_rows: current.length } };
  });
  const eligibleIds = [...new Set(catalog.rows.filter(r => Date.parse(r.event_start_time) > Date.now()).map(r => r.event_id).filter(Boolean))];
  const raw = Date.now()-Date.parse(catalog.fetched_at)<10000 ? catalog.rows
    : eligibleIds.length ? withSharpKickoffs(await fetchSharpRaw(env,8,{...MAIN,event_id:eligibleIds.join(',')}), seedEvents) : [];
  const sharpStats = { catalog: catalog.stats || null, catalog_events: catalog.ids?.length ?? null,
    pull: raw.stats ? { ...raw.stats, rows: raw.length, events: eligibleIds.length } : "catalog" };
  let normalizedRows = raw;
  let all = normalizeSharp(normalizedRows);
  // The main-line filter hides a market SharpAPI mislabeled as alternate, which
  // recoverFlaggedMarkets exists to repair. For a game still missing a book's
  // spread or total, fetch that one event's full odds (one request) and
  // normalize again with them. Bounded: two events per refresh.
  const incomplete = all.filter(g => Date.parse(g.kickoff) > Date.now() && ["fanduel","draftkings"].some(b => !g.books?.[b]?.spread || !g.books?.[b]?.total))
    .flatMap(g => g.sharp_event_ids || []).filter(id => /^[A-Za-z0-9_-]+$/.test(id)).slice(0, 2);
  if (incomplete.length) {
    const extra = withSharpKickoffs(await fetchSharpEventRows(env, incomplete), seedEvents);
    sharpStats.recovery = { events: incomplete.length, rows: extra.length };
    if (extra.length) { normalizedRows = [...raw, ...extra]; all = normalizeSharp(normalizedRows); }
  }
  // SharpAPI returns the whole season; scope to the current pick week's
  // kickoff window, exactly like the The-Odds-API path.
  const win = weekWindow(currentSeasonWeek(env).week, env);
  const from = Date.parse(win.from),
    to = Date.parse(win.to);
  const scoped = all.filter((g) => {
    const t = Date.parse(g.kickoff);
    return Number.isFinite(t) && t >= from && t < to;
  });
  // Normally never blank the board on a window miss; under preseason test mode
  // do NOT fall back to the full season, or regular-season games would leak in.
  let games = scoped;
  try {
    const cur = currentSeasonWeek(env);
    let events = seedEvents;
    games = retainSchedule({games}, events).games;
    const missing = games.some((g) =>
      ["spread", "total", "moneyline"].some((m) => !g.books?.draftkings?.[m]),
    );
    let updatedAt = events?.source_updated_at;
    if (
      missing &&
      (!updatedAt || Date.now() - Date.parse(updatedAt) > 60 * 1000)
    ) {
      try {
        events = await espnScoreboardEvents(
          cur.season,
          seasonTypeFor(env),
          cur.week,
        );
        updatedAt = new Date().toISOString();
      } catch {
        /* Old schedule remains usable for times, never for prices. */
      }
    }
    games = retainSchedule({games}, events).games;
    const extra = missing ? espnDraftKingsRows(events, games, updatedAt) : [];
    if (extra.length)
      games = normalizeSharp([...normalizedRows, ...extra]).filter((g) => {
        const t = Date.parse(g.kickoff);
        return t >= from && t < to;
      });
    games = alignSharpKickoffs(games, events);
  } catch {
    /* Retain provider times when the schedule snapshot is unavailable. */
  }
  if (!games.length) throw new Error("sharpapi: no games parsed");
  return {
    source: "sharpapi",
    live: true,
    fetched_at: new Date().toISOString(),
    sharp: sharpStats,
    games,
  };
}

export { currentSeasonWeek, fetchOddsApi, fetchEspn, fetchSharpApi, canonicalNflTeam, sharpBookKey };
