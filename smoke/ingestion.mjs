import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { neonConfig } from '@neondatabase/serverless';
// These exercise the provider/edge layer; feed-cache.mjs exercises global SQL coordination.
mock.module('../functions/_shared/feed-cache.js', { namedExports: {
  sharedFeed: async (_env, _key, _ttl, load) => load(),
  providerFetch: async (_env, _provider, url, init) => fetch(url, init),
  feedBudgetState: async () => [],
} });
const { getUnshared: onRequestGet, onRequestPost, scopedPayload, fetchSharpRaw, normalizeSharp } = await import('../functions/api/odds.js');
import { espnBoxscore, espnSummary, espnScoreboardEvents } from '../functions/_shared/espn.js';
import { fetchScoreboard, pushWeekResults } from '../functions/_shared/grader.js';
import { seedWeeks, seedRegularSeason } from '../scripts/seed-regular-season.mjs';

const env = { DATABASE_URL: 'postgresql://test:test@database.invalid/test', CRON_SECRET: 'test-secret' };
const summary = { header: { competitions: [{ status: { type: { completed: true, state: 'post' } } }] }, _seedFinal: true, boxscore: { players: [{ team: { displayName: 'Seattle Seahawks' }, statistics: [] }] }, leaders: [] };
const event = (id = '1', date = '2026-09-10T00:20:00Z', state = 'pre') => ({ id, date,
  status: { type: { state, completed: state === 'post' } },
  competitions: [{ competitors: [
    { homeAway: 'home', team: { displayName: 'Seattle Seahawks' } },
    { homeAway: 'away', team: { displayName: 'New England Patriots' } },
  ] }],
});
const game = date => ({ kickoff: date, home: 'Seattle Seahawks', away: 'New England Patriots', books: {} });
const json = data => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
const dbRows = (name, value) => json({ fields: name ? [{ name, dataTypeID: 3802 }] : [], rows: name ? [[JSON.stringify(value)]] : [] });
function mockDb(t, fn = () => dbRows()) {
  const previous = neonConfig.fetchFunction;
  neonConfig.fetchFunction = async (_url, init) => fn(JSON.parse(init.body));
  t.after(() => { neonConfig.fetchFunction = previous; });
}
function clock(t, iso) {
  const OriginalDate = globalThis.Date;
  const timestamp = OriginalDate.parse(iso);
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [timestamp])); }
    static now() { return timestamp; }
  };
  t.after(() => { globalThis.Date = OriginalDate; });
}
function seedRequest(body) {
  return new Request('https://lock-league.pages.dev/api/odds?action=seed', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-Cron-Secret': env.CRON_SECRET },
    body: JSON.stringify(body),
  });
}

test('seed schedule covers preparation, Wednesday opener, rollover and final settlement', () => {
  assert.deepEqual(seedWeeks(Date.parse('2026-09-06T12:00Z')), [1]);
  assert.deepEqual(seedWeeks(Date.parse('2026-09-10T00:20Z')), [1]);
  assert.deepEqual(seedWeeks(Date.parse('2026-09-15T08:00Z')), [2, 1]);
  assert.deepEqual(seedWeeks(Date.parse('2027-01-12T09:00Z')), [18, 17]);
  assert.deepEqual(seedWeeks(Date.parse('2027-02-01T00:00Z')), []);
});

test('unprivileged debug and mock cannot call providers or change shared cache', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('must not fetch'); });
  for (const query of ['debug=props', 'mock=1&fresh=1']) {
    const response = await onRequestGet({ env, request: new Request(`https://lock-league.pages.dev/api/odds?${query}`) });
    assert.equal(response.status, 401);
  }
});

test('administrator mock remains outside shared production cache', async t => {
  const mock = await onRequestGet({ env, request: new Request('https://lock-league.pages.dev/api/odds?mock=1', {
    headers: { 'X-Cron-Secret': env.CRON_SECRET },
  }) });
  assert.equal((await mock.json()).source, 'mock');
  // A subsequent normal read must touch the edge/provider, rather than L1 mock.
  let edgeRead = false;
  const previousCaches = globalThis.caches;
  globalThis.caches = { default: { match: async () => { edgeRead = true; return null; } } };
  t.after(() => { if (previousCaches === undefined) delete globalThis.caches; else globalThis.caches = previousCaches; });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  mockDb(t);
  const normal = await onRequestGet({ env, request: new Request('https://lock-league.pages.dev/api/odds') });
  assert.equal(edgeRead, true);
  assert.equal(normal.status, 502);
  assert.notEqual((await normal.json()).source, 'mock');
});

test('scoreboard-only seed persists historical scores and summaries without changing odds', async t => {
  const queries = [];
  mockDb(t, statement => { queries.push(statement); return dbRows(); });
  const response = await onRequestPost({ env, request: seedRequest({ season: 2026, week: 1, seasontype: 2,
    scoreboardOnly: true, events: [event()], summaries: { '1': summary } }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, games: 1, source: 'espn', oddsSeeded: false,
    scoreboardSeeded: true, summariesSeeded: 1 });
  assert.equal(queries.some(s => s.query.includes('odds_snapshot')), false);
  assert.ok(queries.some(s => s.query.includes('INSERT INTO scoreboard_snapshot')));
  assert.ok(queries.some(s => s.query.includes('INSERT INTO game_summary_snapshot')));
});

test('seed persistence failure returns 503 rather than false success', async t => {
  mockDb(t, () => { throw new Error('database down'); });
  const response = await onRequestPost({ env, request: seedRequest({ season: 2026, week: 1, seasontype: 2,
    scoreboardOnly: true, events: [event()] }) });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).scoreboardSeeded, false);
});

test('seed rejects invalid season and summary belonging to another event', async t => {
  mockDb(t);
  const invalid = await onRequestPost({ env, request: seedRequest({ season: 2027, week: 1, seasontype: 2, events: [event()] }) });
  assert.equal(invalid.status, 400);
  const mismatch = await onRequestPost({ env, request: seedRequest({ season: 2026, week: 1, seasontype: 2,
    scoreboardOnly: true, events: [event()], summaries: { '2': summary } }) });
  assert.equal(mismatch.status, 400);
});

test('ESPN summary and prop boxscore fall back to persisted runner data', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    return new Response('', { status: 403 });
  });
  mockDb(t, ({ query }) => query.includes('SELECT summary') ? dbRows('summary', summary) : dbRows());
  assert.deepEqual(await espnBoxscore('1', env), summary.boxscore);
  assert.deepEqual(await espnSummary('1', env), { ...summary, source_updated_at: null });
});

test('hanging ESPN attempt aborts and moves to fallback', async t => {
  let calls = 0, signal;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (calls++ > 0) return new Response('', { status: 403 });
    signal = init.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  mockDb(t, ({ query }) => query.includes('SELECT summary') ? dbRows('summary', summary) : dbRows());
  assert.deepEqual(await espnBoxscore('1', env), summary.boxscore);
  assert.equal(signal.aborted, true);
  assert.equal(calls, 6);
});

test('runner ingests final-game boxscore and verifies persistence acknowledgment', async t => {
  let submitted;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).includes('scoreboard?')) return json({ events: [event('1', undefined, 'post')] });
    if (String(url).includes('summary?')) return json(summary);
    submitted = JSON.parse(init.body);
    return json({ ok: true, scoreboardSeeded: true, summariesSeeded: 1 });
  });
  const result = await seedRegularSeason({ siteUrl: 'https://example.invalid', cronSecret: 'test', now: Date.parse('2026-09-10T06:00Z'), log: () => {} });
  assert.deepEqual(result, [{ week: 1, events: 1, summaries: 1 }]);
  assert.equal(submitted.scoreboardOnly, true);
  assert.equal(submitted.summaries['1']._seedFinal, true);
  assert.deepEqual(submitted.summaries['1'].boxscore, summary.boxscore);
});

test('runner rejects HTTP 200 that did not persist the scoreboard', async t => {
  t.mock.method(globalThis, 'fetch', async url => String(url).includes('scoreboard?')
    ? json({ events: [event()] }) : json({ ok: true, scoreboardSeeded: false, summariesSeeded: 0 }));
  await assert.rejects(seedRegularSeason({ siteUrl: 'https://example.invalid', cronSecret: 'test', now: Date.parse('2026-09-06T06:00Z'), log: () => {} }), /persistence not acknowledged/);
});

test('runner fails if current week missing even when previous week persisted', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('week=2')) return json({ events: [] });
    if (String(url).includes('scoreboard?')) return json({ events: [event()] });
    return json({ ok: true, scoreboardSeeded: true, summariesSeeded: 0 });
  });
  await assert.rejects(seedRegularSeason({ siteUrl: 'https://example.invalid', cronSecret: 'test', now: Date.parse('2026-09-15T09:00Z'), log: () => {} }), /week 2: scoreboard unavailable/);
});

test('odds cache scopes a mixed board to the active week and rejects old metadata', t => {
  clock(t, '2026-09-15T09:00Z');
  const games = [game('2026-09-10T00:20Z'), game('2026-09-17T00:20Z'), game(null)];
  assert.deepEqual(scopedPayload({ source: 'espn', games }, env)?.games, [games[1]]);
  assert.equal(scopedPayload({ source: 'espn', season: 2026, week: 1, games }, env), null);
  assert.equal(scopedPayload({ source: 'mock', games }, env), null);
});

test('previous-week legacy seed does not overwrite current-week odds snapshot', async t => {
  clock(t, '2026-09-15T09:00Z');
  const queries = [];
  mockDb(t, statement => { queries.push(statement); return dbRows(); });
  const response = await onRequestPost({ env, request: seedRequest({ season: 2026, week: 1, seasontype: 2, events: [event()] }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).oddsSeeded, false);
  assert.equal(queries.some(s => s.query.includes('odds_snapshot')), false);
});

test('live summary seed cannot grade props when scoreboard final arrives first', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }));
  mockDb(t, ({ query }) => query.includes('SELECT summary') ? dbRows('summary', { ...summary, _seedFinal: false }) : dbRows());
  assert.equal(await espnBoxscore('1', env), null);
  assert.ok((await espnSummary('1', env)).boxscore);
});

test('public UI refresh uses the shared cache without spending provider quota', async t => {
  clock(t, '2026-09-06T12:00Z');
  const previousCaches = globalThis.caches;
  globalThis.caches = { default: { match: async () => json({ source: 'sharpapi', games: [game('2026-09-10T00:20Z')] }) } };
  t.after(() => { if (previousCaches === undefined) delete globalThis.caches; else globalThis.caches = previousCaches; });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('provider must not be called'); });
  const response = await onRequestGet({ env, request: new Request('https://lock-league.pages.dev/api/odds?fresh=1') });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Cache'), 'HIT-EDGE');
});

test('ESPN schedule without odds preserves usable last-good lines during provider outage', async t => {
  clock(t, '2026-09-17T12:00Z');
  const previousCaches = globalThis.caches;
  globalThis.caches = { default: { match: async () => null, put: async () => {} } };
  t.after(() => { if (previousCaches === undefined) delete globalThis.caches; else globalThis.caches = previousCaches; });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }));
  const last = { source: 'sharpapi', games: [{ ...game('2026-09-20T17:00Z'), books: { fanduel: { total: { point: 44.5 } } } }] };
  const statements = [];
  mockDb(t, statement => {
    statements.push(statement.query);
    if (statement.query.includes('SELECT events')) return dbRows('events', [event('2', '2026-09-20T17:00Z')]);
    if (statement.query.includes('SELECT payload')) return dbRows('payload', last);
    return dbRows();
  });
  const response = await onRequestGet({ env, request: new Request('https://lock-league.pages.dev/api/odds') });
  assert.equal(response.headers.get('X-Cache'), 'STALE');
  assert.equal((await response.json()).games[0].books.fanduel.total.point, 44.5);
  assert.equal(statements.some(query => query.includes('INSERT INTO odds_snapshot')), false);
});

test('expired isolate scores refresh from the latest runner seed during continuous ESPN outage', async t => {
  let now = Date.parse('2026-09-10T01:00Z');
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }));
  const raw = event();
  raw.competitions[0].competitors[0].score = '7';
  raw.competitions[0].competitors[1].score = '0';
  let seed = [raw], seedReads = 0;
  mockDb(t, ({ query }) => {
    if (query.includes('SELECT events')) { seedReads++; return dbRows('events', seed); }
    return dbRows();
  });
  assert.equal((await fetchScoreboard(2026, 1, 2, env))[0].home_score, 7);
  now += 70000;
  seed = structuredClone(seed);
  seed[0].competitions[0].competitors[0].score = '14';
  assert.equal((await fetchScoreboard(2026, 1, 2, env))[0].home_score, 14);
  assert.equal(seedReads, 2);
});

test('pending weekly results never reserve notification delivery', async t => {
  clock(t, '2026-09-15T09:00Z');
  const statements = [];
  const rows = data => {
    const fields = Object.keys(data[0] || {}).map(name => ({ name, dataTypeID: 3802 }));
    return json({ fields, rows: data.map(row => fields.map(field => JSON.stringify(row[field.name]))) });
  };
  mockDb(t, ({ query }) => {
    statements.push(query);
    if (query.includes('FROM members')) return rows([{ id: 1, name: 'Jacob' }]);
    if (query.includes('FROM picks')) return rows([{ member_id: 1, week: 1, bet_type: 'Super Lock', result: null }]);
    return dbRows();
  });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('must not send notifications'); });
  assert.deepEqual(await pushWeekResults(env, 2026, 1), { skipped: 'pending-results' });
  assert.equal(statements.some(query => query.includes('week_notifications')), false);
});

test('runner does not label a lagging live summary final merely because scoreboard finished', async t=>{
 let submitted;
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  if(String(url).includes('scoreboard?'))return json({events:[event('1',undefined,'post')]});
  if(String(url).includes('summary?'))return json({...summary,header:{competitions:[{status:{type:{state:'in',completed:false}}}]}});
  submitted=JSON.parse(init.body);return json({ok:true,scoreboardSeeded:true,summariesSeeded:1});
 });
 await seedRegularSeason({siteUrl:'https://example.invalid',cronSecret:'test',now:Date.parse('2026-09-10T06:00Z'),log:()=>{}});
 assert.equal(submitted.summaries['1']._seedFinal,false);
});

test('game board requests exact full-game markets and preserves both books event IDs',async t=>{
 let url;
 t.mock.method(globalThis,'fetch',async input=>{url=new URL(input);return json({data:[],pagination:{has_more:false}});});
 await fetchSharpRaw({SHARPAPI_KEY:'test'});
 assert.equal(url.searchParams.get('market'),'point_spread,total_points,moneyline');assert.equal(url.searchParams.get('limit'),'200');
 const row={away_team:'New England Patriots',home_team:'Seattle Seahawks',market_type:'point_spread',selection_type:'home',line:-3.5,odds_american:-110,event_start_time:'2026-09-10T00:20Z'};
 const games=normalizeSharp([{...row,event_id:'fd-event',sportsbook:'fanduel'},{...row,event_id:'dk-event',sportsbook:'draftkings'}]);
 assert.deepEqual(games[0].sharp_event_ids,['fd-event','dk-event']);
});


test('seeded score and summary timestamps preserve data age through fallback', async t => {
  const stamp = '2026-09-13T17:00:00.000Z';
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }));
  mockDb(t, ({ query }) => {
    if (query.includes('SELECT events')) { return json({fields:[{name:'events',dataTypeID:3802},{name:'updated_at',dataTypeID:25}],rows:[[JSON.stringify([event()]),stamp]]}); }
    if (query.includes('SELECT summary')) { return json({fields:[{name:'summary',dataTypeID:3802},{name:'updated_at',dataTypeID:25}],rows:[[JSON.stringify(summary),stamp]]}); }
    return dbRows();
  });
  const { loadScoreboardSeed } = await import('../functions/_shared/scoreseed.js');
  assert.equal((await loadScoreboardSeed(env, 2026, 1, 2)).source_updated_at, stamp);
  assert.equal((await espnSummary('freshness-test', env)).source_updated_at, stamp);
});


test('live player progress uses boxscore stats and leaves unreported markets unavailable', async () => {
  const { parsePlayerProgress } = await import('../functions/api/game.js');
  const players = parsePlayerProgress({boxscore:{players:[{statistics:[{keys:['receptions','receivingYards','receivingTouchdowns'],athletes:[{athlete:{displayName:'Cooper Kupp',headshot:{href:'https://a.espncdn.com/i/headshots/nfl/players/full/test.png'}},stats:['3','42','0']}]}]}]}});
  assert.equal(players[0].name, 'Cooper Kupp');
  assert.deepEqual(players[0].markets.receptions, {actual:3,unit:'rec'});
  assert.equal(players[0].markets.rec_yds.actual, 42);
  assert.equal(players[0].markets.anytime_td.actual, 0);
  assert.equal(players[0].markets.pass_yds, undefined);
  assert.equal(players[0].headshot,'https://a.espncdn.com/i/headshots/nfl/players/full/test.png');
  assert.deepEqual(parsePlayerProgress({}), []);
});

test('backup fills missing book markets without overwriting primary or accepting old quotes', async () => {
  const { mergeBookSupplement, needsBookSupplement } = await import('../functions/api/odds.js');
  const now = Date.parse('2026-09-11T12:00Z');
  const spread = {fav:'Seattle Seahawks',line:-3.5,favPrice:-110,dogPrice:-110};
  const total = {point:44.5,overPrice:-110,underPrice:-110};
  const primary = {games:[{away:'New England Patriots',home:'Seattle Seahawks',kickoff:'2026-09-10T00:20Z',books:{fanduel:{spread,total}}}]};
  const backup = {fetched_at:new Date(now).toISOString(),games:[{...primary.games[0],books:{fanduel:{spread:{...spread,line:-7},total,updated:new Date(now).toISOString()},draftkings:{spread,total,updated:new Date(now).toISOString()}}}]};
  assert.equal(needsBookSupplement(primary),true);
  const merged = mergeBookSupplement(primary,backup,now);
  assert.equal(needsBookSupplement(merged),false);
  assert.equal(merged.games[0].books.fanduel.spread.line,-3.5);
  assert.equal(merged.games[0].books.draftkings.supplemental,true);
  assert.equal(primary.games[0].books.draftkings,undefined);
  assert.equal(mergeBookSupplement(primary,backup,now+16*60000),primary);
  backup.games[0].kickoff='2026-09-20T17:00Z';
  assert.equal(mergeBookSupplement(primary,backup,now).games[0].books.draftkings,undefined);
});


test('primary outage keeps a recent two-book backup ahead of ESPN consensus', async t => {
  clock(t, '2026-09-07T14:00:00Z');
  const book = {spread:{fav:'Seattle Seahawks',line:-3.5,favPrice:-110,dogPrice:-110},total:{point:44.5,overPrice:-110,underPrice:-110},updated:'2026-09-07T13:59:00Z'};
  const backup = {source:'the-odds-api',live:true,fetched_at:'2026-09-07T13:59:00Z',games:[{away:'New England Patriots',home:'Seattle Seahawks',kickoff:'2026-09-10T00:20Z',books:{fanduel:book,draftkings:book}}]};
  const originalCaches=globalThis.caches;
  globalThis.caches={default:{match:async()=>null,put:async()=>{}}};
  t.after(()=>{globalThis.caches=originalCaches;});
  let espnCalls=0;
  t.mock.method(globalThis,'fetch',async url=>{if(String(url).includes('espn'))espnCalls++;return new Response('',{status:503});});
  mockDb(t, ({query})=>query.includes('SELECT payload FROM odds_backup_snapshot')?dbRows('payload',backup):dbRows());
  const pending=[];
  const response=await onRequestGet({env:{...env,ODDS_PROVIDER:'sharpapi',SHARPAPI_KEY:'test',ODDS_API_KEY:'test'},request:new Request('https://lock-league.pages.dev/api/odds?fresh=1',{headers:{'X-Cron-Secret':env.CRON_SECRET}}),waitUntil:p=>pending.push(p)});
  const body=await response.json();await Promise.all(pending);
  assert.equal(body.source,'the-odds-api');
  assert.ok(body.games[0].books.draftkings.total);
  assert.equal(body.games[0].books.draftkings.supplemental,true);
  assert.equal(espnCalls,0);
});

test('conflicting main totals require independent confirmation, including cached payloads',async()=>{
 const {mergeBookSupplement,needsBookSupplement,quarantineConflictingTotals}=await import('../functions/api/odds.js');
 const now=Date.parse('2026-09-07T14:00Z');
 const book=point=>({total:{point,overPrice:-115,underPrice:-115},spread:{fav:'Chicago Bears',line:-3,favPrice:-110,dogPrice:-110},updated:new Date(now).toISOString()});
 const game={away:'Chicago Bears',home:'Carolina Panthers',kickoff:'2026-09-13T17:00Z',books:{fanduel:book(47.5),draftkings:book(73.5)}};
 const primary={source:'sharpapi',games:[game]};
 const backup={fetched_at:new Date(now).toISOString(),games:[{...game,books:{fanduel:book(47.5),draftkings:book(46.5)}}]};
 assert.equal(needsBookSupplement(primary),true);
 const good=mergeBookSupplement(primary,backup,now);
 assert.equal(good.games[0].books.draftkings.total.point,46.5);
 assert.equal(good.games[0].books.fanduel.total.point,47.5);
 assert.equal(good.games[0].books.draftkings.supplemental,true);
 assert.equal(primary.games[0].books.draftkings.total.point,73.5,'does not mutate cached input');
 for(const bad of [null,{...backup,fetched_at:'2026-09-07T13:00Z'},{...backup,games:[{...game,kickoff:'2026-09-20T17:00Z'}]},{...backup,games:[game]}]) {
  const withheld=mergeBookSupplement(primary,bad,now);
  assert.equal(withheld.games[0].books.draftkings.total,null);
  assert.equal(withheld.games[0].books.fanduel.total,null);
  assert.ok(withheld.games[0].books.draftkings.spread);
 }
 assert.equal(quarantineConflictingTotals(primary).games[0].books.draftkings.total,null);
 assert.equal(needsBookSupplement(good),false);
 const oneBook={...primary,games:[{...game,books:{draftkings:book(73.5)}}]};
 assert.equal(mergeBookSupplement(oneBook,backup,now).games[0].books.draftkings.total.point,46.5);
});
test('an out-of-band derivative line reaches neither the board nor a card',async()=>{
 const {sanitizeBoard}=await import('../functions/api/odds.js');
 // Total touchdowns sit around 5.5, so an over-9.5 rung at +4000 is a genuine
 // quote for a market that has no business on this board -- and "total_tds"
 // carries none of the words the market-name filter looks for.
 const base={away_team:'Miami Dolphins',home_team:'San Francisco 49ers',event_start_time:'2026-09-13T20:25Z',sportsbook:'draftkings',is_main_line:true};
 const real=[{...base,market_type:'total_points',line:45.5,selection_type:'over',odds_american:-110},
             {...base,market_type:'total_points',line:45.5,selection_type:'under',odds_american:-110}];
 const derivative={...base,market_type:'total_tds',line:9.5,selection_type:'over',odds_american:4000};
 assert.equal(normalizeSharp([...real,derivative])[0].books.draftkings.total.point,45.5);
 // With no full-game total in the feed the book shows none, never the 9.5.
 assert.deepEqual(normalizeSharp([derivative]),[]);
 assert.deepEqual(normalizeSharp([{...base,market_type:'alternate_handicap',line:-44,selection_type:'home',odds_american:-110}]),[]);
 // Same guard on the way out, so a payload cached or snapshotted before this
 // shipped is cleaned on read instead of serving 9.5 until it expires.
 const upd='2026-09-13T14:45:00Z';
 const spread={fav:'San Francisco 49ers',line:-13.5,favPrice:-110,dogPrice:-110};
 const poisoned={source:'sharpapi',games:[{away:'Miami Dolphins',home:'San Francisco 49ers',kickoff:'2026-09-13T20:25Z',books:{
  fanduel:{total:{point:45.5,overPrice:-110,underPrice:-110},spread,updated:upd},
  draftkings:{total:{point:9.5,overPrice:4000,underPrice:null},spread,updated:upd}}}]};
 const clean=sanitizeBoard(poisoned);
 assert.equal(clean.games[0].books.draftkings.total,null);
 assert.equal(clean.games[0].books.draftkings.total_unavailable_reason,'implausible-line');
 assert.equal(clean.games[0].books.fanduel.total.point,45.5,'the book with a sane number keeps it');
 assert.ok(clean.games[0].books.draftkings.spread,'only the offending market is withheld');
 assert.equal(poisoned.games[0].books.draftkings.total.point,9.5,'does not mutate cached input');
 const wideSpread={source:'sharpapi',games:[{away:'a',home:'b',books:{draftkings:{spread:{fav:'b',line:-44,favPrice:-110,dogPrice:-110}}}}]};
 assert.equal(sanitizeBoard(wideSpread).games[0].books.draftkings.spread,null);
});
test('Sharp main board ignores alternate, inactive and flagged-invalid selections',()=>{
 const base={away_team:'Chicago Bears',home_team:'Carolina Panthers',event_start_time:'2026-09-13T17:00Z',sportsbook:'draftkings',market_type:'total_points',is_main_line:true,odds_american:-110};
 const rows=[{...base,line:46.5,selection_type:'over'},{...base,line:46.5,selection_type:'under'}];
 for(const flag of [{is_alternate_line:true},{is_active:false},{is_impossible_scoreline:true},{is_stale_pregame_price:true}]) rows.push({...base,...flag,line:73.5,selection_type:'over'},{...base,...flag,line:73.5,selection_type:'under'});
 assert.equal(normalizeSharp(rows)[0].books.draftkings.total.point,46.5);
});

const recoveryBase = { home_team:'Seattle Seahawks', away_team:'New England Patriots',
  event_id:'opener', event_start_time:'2026-09-10T00:20Z', is_active:true, timestamp:'2026-09-09T19:36Z' };
function recoveryPair(book, type, line, alternate=true, id='main') {
  return [0,1].map(i => ({...recoveryBase,sportsbook:book,market_id:id,
    market_type:type==='spread'?'point_spread':'total_points',
    selection_type:type==='spread'?(i?'away':'home'):(i?'under':'over'),
    line:type==='spread'?(i?line:-line):line,odds_american:i?-120:-102,
    is_alternate_line:alternate,is_main_line:!alternate}));
}
test('board pulls main lines only, and recovers a mislabeled market from that one event',async t=>{
  // Alternates were ~98% of the unfiltered rows and starved the prop menus of
  // SharpAPI requests. The recovery path for a main line SharpAPI labels as
  // alternate must still work: one event request, not the whole slate.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-09-09T12:00:00Z')});
  const {fetchSharpApi}=await import('../functions/_shared/odds-providers.js');
  const requests=[];
  const main=[...recoveryPair('fanduel','total',47.5,false),...recoveryPair('fanduel','spread',3,false),...recoveryPair('draftkings','spread',3,false)];
  const eventRows=[...recoveryPair('draftkings','total',47.5,true),{...recoveryBase,sportsbook:'draftkings',market_type:'player_receptions',is_player_prop:true,line:4.5,selection_type:'over',odds_american:-110}];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);requests.push(u);
    if(u.hostname==='api.sharpapi.io'&&u.pathname==='/api/v1/odds')return json({data:main,pagination:{has_more:false}});
    if(u.pathname==='/api/v1/events/opener/odds')return json({data:eventRows});
    return new Response('',{status:404});
  });
  const board=await fetchSharpApi({SHARPAPI_KEY:'test'});
  const pulls=requests.filter(u=>u.pathname==='/api/v1/odds');
  assert.ok(pulls.length>=1&&pulls.every(u=>u.searchParams.get('is_main_line')==='true'),'every board pull asks for main lines only');
  assert.equal(requests.filter(u=>u.pathname==='/api/v1/events/opener/odds').length,1);
  assert.equal(board.games[0].books.draftkings.total.point,47.5,'mislabeled DK total recovered');
  assert.equal(board.games[0].books.fanduel.total.point,47.5);
  assert.deepEqual(board.sharp.recovery,{events:1,rows:2},'only the full-game rows of that event are kept');
});
test('board keeps its lines when SharpAPI rows arrive without a start time',async t=>{
  // December 2026: SharpAPI dropped event_start_time from odds rows, so every
  // row fell outside the pick week and the whole board went blank.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-09-09T12:00:00Z')});
  const {fetchSharpApi}=await import('../functions/_shared/odds-providers.js');
  const strip=r=>{const {event_start_time,...rest}=r;return {...rest,event_id:'nfl_patriots_seahawks_2026-09-09_b2'};};
  const main=[...recoveryPair('fanduel','total',47.5,false),...recoveryPair('fanduel','spread',3,false),
    ...recoveryPair('draftkings','spread',3,false),...recoveryPair('draftkings','total',47.5,false)].map(strip);
  // A later week's game in the same pull must stay off this week's board.
  const later=recoveryPair('fanduel','spread',6,false).map(r=>({...strip(r),home_team:'Denver Broncos',event_id:'nfl_patriots_broncos_2026-09-20_b2'}));
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    if(u.hostname==='api.sharpapi.io'&&u.pathname==='/api/v1/odds')return json({data:[...main,...later],pagination:{has_more:false}});
    return new Response('',{status:404});
  });
  const board=await fetchSharpApi({SHARPAPI_KEY:'test'});
  assert.equal(board.sharp.catalog.week_rows,main.length);
  const g=board.games.find(x=>x.home==='Seattle Seahawks');
  assert.equal(g.books.fanduel.spread.line,-3);
  assert.equal(g.books.draftkings.total.point,47.5);
  assert.ok(Number.isFinite(Date.parse(g.kickoff)));
  assert.ok(!board.games.some(x=>x.home==='Denver Broncos'));
});
test('a row without a start time takes the scheduled kickoff of its matchup on its event date',async()=>{
  const {sharpRowKickoff,withSharpKickoffs}=await import('../functions/_shared/odds-providers.js');
  const row={home_team:'Seattle Seahawks',away_team:'New England Patriots',event_id:'nfl_patriots_seahawks_2026-09-09_b2'};
  assert.equal(sharpRowKickoff(row),'2026-09-09T17:00:00.000Z','estimate from the event date');
  assert.equal(sharpRowKickoff(row,new Map([['New England Patriots@Seattle Seahawks','2026-09-10T00:20:00Z']])),'2026-09-10T00:20:00Z','night game on that date');
  assert.equal(sharpRowKickoff(row,new Map([['New England Patriots@Seattle Seahawks','2026-09-17T00:20:00Z']])),'2026-09-09T17:00:00.000Z','a meeting in another week is not borrowed');
  assert.equal(sharpRowKickoff({...row,event_start_time:'2026-09-10T00:15Z'}),'2026-09-10T00:15Z','an explicit time wins');
  assert.equal(sharpRowKickoff({...row,event_id:'opaque'}),null);
  const rows=[{...row}];
  withSharpKickoffs(rows,[event()]);
  assert.equal(rows[0].event_start_time,'2026-09-10T00:20:00Z');
});
test('mislabeled FD spread recovers from nearby main DK spread with its own prices',()=>{
  const g=normalizeSharp([...recoveryPair('fanduel','spread',3.5),...recoveryPair('draftkings','spread',3,false)])[0];
  assert.deepEqual(g.books.fanduel.spread,{fav:'Seattle Seahawks',line:-3.5,favPrice:-102,dogPrice:-120,updated:'2026-09-09T19:36Z'});
  assert.equal(g.books.draftkings.spread.line,-3);
});
test('both books mislabeled can corroborate a unique balanced market',()=>{
  const g=normalizeSharp([...recoveryPair('fanduel','spread',5.5),...recoveryPair('draftkings','spread',5.5)])[0];
  assert.equal(g.books.fanduel.spread.line,-5.5);
  assert.equal(g.books.draftkings.spread.line,-5.5);
});
test('total recovery accepts corroborated main-sized quote but rejects polluted 73.5',()=>{
  const g=normalizeSharp([...recoveryPair('fanduel','total',47.5,false),
    ...recoveryPair('draftkings','total',47.5),...recoveryPair('draftkings','total',73.5,true,'wrong')])[0];
  assert.equal(g.books.draftkings.total.point,47.5);
  const bad=normalizeSharp([...recoveryPair('fanduel','total',47.5,false),...recoveryPair('draftkings','total',73.5)])[0];
  assert.equal(bad.books.draftkings,undefined);
});
test('recovery fails closed for ambiguous, unpaired, invalid, extreme, and uncorroborated quotes',()=>{
  const base=recoveryPair('fanduel','spread',3.5);
  const variants=[base.slice(0,1),base.map(r=>({...r,is_active:false})),
    base.map(r=>({...r,is_stale_pregame_price:true})),base.map(r=>({...r,is_impossible_scoreline:true})),
    base.map(r=>({...r,odds_american:500})),base.map(r=>({...r,market_id:undefined})),
    [base[0],{...base[1],market_id:'different'}],
    [...base,...recoveryPair('fanduel','spread',2.5,true,'second')],
    recoveryPair('fanduel','spread',9.5)];
  for(const rows of variants){
    const g=normalizeSharp([...rows,...recoveryPair('draftkings','spread',3,false)])[0];
    assert.equal(g.books.fanduel,undefined);
  }
  assert.equal(normalizeSharp(base).length,0);
});
test('recovery never replaces an existing primary line',()=>{
  const g=normalizeSharp([...recoveryPair('fanduel','spread',3,false),
    ...recoveryPair('fanduel','spread',3.5),...recoveryPair('draftkings','spread',3.5,false)])[0];
  assert.equal(g.books.fanduel.spread.line,-3);
});


test('Sharp countdown uses verified schedule while rejecting unrelated or invalid dates', async()=>{
  const {alignSharpKickoffs}=await import('../functions/_shared/odds-providers.js');
  const g=game('2026-09-10T00:15Z');
  assert.equal(alignSharpKickoffs([g],[event()])[0].kickoff,'2026-09-10T00:20:00Z');
  for(const events of [[],[event('1','invalid')],[event('1','2026-09-17T00:20Z')]])
    assert.equal(alignSharpKickoffs([g],events)[0].kickoff,g.kickoff);
});

const espnQuotes = () => ({provider:{id:'100',name:'DraftKings'},
  pointSpread:{home:{close:{line:'-3',odds:'-108'}},away:{close:{line:'+3',odds:'-112'}}},
  total:{over:{close:{line:'o44.5',odds:'-105'}},under:{close:{line:'u44.5',odds:'-115'}}}});
function quotedEvent(odds=espnQuotes()) {
  const ev=event();ev.competitions[0].odds=[odds];return ev;
}
test('ESPN named DraftKings current quotes restore missing book and corroborate FD',async()=>{
  const {espnDraftKingsRows}=await import('../functions/_shared/odds-providers.js');
  const now=Date.parse('2026-09-09T20:00Z'),updated='2026-09-09T19:55Z';
  const rows=espnDraftKingsRows([quotedEvent()],[game('2026-09-10T00:15Z')],updated,now);
  assert.equal(rows.length,4);
  const g=normalizeSharp([...recoveryPair('fanduel','spread',3.5),...rows])[0];
  assert.equal(g.books.fanduel.spread.line,-3.5);
  assert.deepEqual(g.books.draftkings.spread,{fav:'Seattle Seahawks',line:-3,favPrice:-108,dogPrice:-112,updated});
  assert.equal(g.books.draftkings.total.point,44.5);
  assert.equal(g.books.draftkings.updated,updated);
  assert.equal(g.books.draftkings.provider,'DraftKings via ESPN');
});
test('ESPN fallback refuses stale/future/unidentified quotes and preserves primary markets',async()=>{
  const {espnDraftKingsRows}=await import('../functions/_shared/odds-providers.js');
  const now=Date.parse('2026-09-09T20:00Z'),g=game('2026-09-10T00:20Z');
  for(const stamp of ['2026-09-09T19:44Z','2026-09-09T20:01Z',null,'bad'])
    assert.deepEqual(espnDraftKingsRows([quotedEvent()],[g],stamp,now),[]);
  for(const provider of [{id:'58',name:'ESPN BET'},{id:'100',name:'Consensus'},{name:'DraftKings'}])
    assert.deepEqual(espnDraftKingsRows([quotedEvent({...espnQuotes(),provider})],[g],new Date(now).toISOString(),now),[]);
  g.books.draftkings={spread:{line:-2.5,favPrice:-110,dogPrice:-110},total:{point:45.5,overPrice:-110,underPrice:-110}};
  assert.deepEqual(espnDraftKingsRows([quotedEvent()],[g],new Date(now).toISOString(),now),[]);
});
test('ESPN fallback requires matching complete current sides and never takes opening prices',async()=>{
  const {espnDraftKingsRows}=await import('../functions/_shared/odds-providers.js');
  const now=Date.parse('2026-09-09T20:00Z');
  const variants=[q=>delete q.pointSpread.home.close,
    q=>q.pointSpread.home.close.odds=null,q=>q.pointSpread.away.close.line='+4',
    q=>q.pointSpread.home.close.odds='-99'];
  for(const mutate of variants){
    const q=espnQuotes();mutate(q);q.pointSpread.home.open={line:'-3',odds:'-110'};
    const rows=espnDraftKingsRows([quotedEvent(q)],[game('2026-09-10T00:20Z')],new Date(now).toISOString(),now);
    assert.equal(rows.length,2);assert.ok(rows.every(r=>r.market_type==='total_points'));
  }
  assert.deepEqual(espnDraftKingsRows([quotedEvent()],[game('2026-09-17T00:20Z')],new Date(now).toISOString(),now),[]);
});

test('ESPN can fill a game entirely omitted by Sharp, with no fake Sharp event ID',async()=>{
 const {retainSchedule}=await import('../functions/_shared/odds-schedule.js');
 const {espnDraftKingsRows}=await import('../functions/_shared/odds-providers.js');
 const events=[quotedEvent()],now=Date.parse('2026-09-09T20:00Z');
 const scheduled=retainSchedule({games:[]},events).games;
 const rows=espnDraftKingsRows(events,scheduled,'2026-09-09T19:59:30Z',now);
 const games=normalizeSharp(rows);
 assert.equal(games.length,1);assert.equal(games[0].books.draftkings.total.point,44.5);
 assert.deepEqual(games[0].sharp_event_ids,[]);
});


test('ESPN web host serves scoreboard and live player stats before CDN fallback', async t => {
  const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(String(url));
    assert.equal(new URL(url).hostname,'site.web.api.espn.com');
    return Response.json(String(url).includes('/scoreboard') ? {events:[event('web-live',undefined,'in')]} : {...summary,_seedFinal:false,header:{competitions:[{status:{type:{state:'in',completed:false}}}]}});
  });
  assert.equal((await espnScoreboardEvents(2026,2,1))[0].id,'web-live');
  assert.ok((await espnSummary('web-live')).boxscore);
  assert.equal(calls.length,2);
});

test('ESPN web malformed responses retain canonical and CDN fallbacks', async t => {
  const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(new URL(url).hostname);
    if(new URL(url).hostname==='site.web.api.espn.com')return Response.json({events:[]});
    if(new URL(url).hostname==='site.api.espn.com')return new Response('',{status:403});
    return Response.json({content:{sbData:{events:[event('fallback')]}}});
  });
  assert.equal((await espnScoreboardEvents(2026,2,1))[0].id,'fallback');
  assert.deepEqual(calls,['site.web.api.espn.com','site.api.espn.com','cdn.espn.com']);
});
