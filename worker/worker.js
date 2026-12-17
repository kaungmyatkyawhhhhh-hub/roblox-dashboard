// Cloudflare Worker that lets the hosted dashboard read live Roblox stats.
// Browsers can't call Roblox's APIs directly (CORS), so the page asks this
// worker instead. It only answers GET /live?ids=<universe ids> with public
// stats, and only for the dashboard's own site.
//
// It also answers GET /search?q=<words> with YouTube search results for the
// music player. That needs a YouTube Data API key saved on the worker as a
// secret named YOUTUBE_API_KEY (Settings → Variables and Secrets).
//
// It can also keep the dashboard updating every 5 minutes. GitHub delays its own
// scheduled runs by hours on quiet repositories, so a Cron Trigger on this worker
// (Settings → Triggers → Cron: */5 * * * *) starts the updater instead. That needs
// a GitHub token saved on the worker as a secret named GITHUB_TOKEN (fine-grained,
// only this repository, permission "Actions: Read and write").
//
// Deploy: Cloudflare dashboard → Workers & Pages → Create → Worker,
// paste this file, Deploy. Then put the worker's URL in config.json → "liveProxy".

const ALLOWED_ORIGIN = 'https://kaungmyatkyawhhhhh-hub.github.io';

const REPO = 'kaungmyatkyawhhhhh-hub/roblox-dashboard';

// ---- Private Studio / ARC COMMAND data (password login) ----
// The Studio tab's activity data lives in a PRIVATE repository. This worker is the only way to read it:
// the page signs in with the shared password, gets a short-lived signed session token (kept in page
// memory only), and sends it as a bearer header. Secrets (set in Cloudflare, never in code):
//   DASHBOARD_PASSWORD  the shared password
//   PRIVATE_REPO_TOKEN  fine-grained GitHub token: Contents read-only, only the private repository
// Sessions are signed with a key derived from both secrets: changing either one signs everyone out.
const PRIVATE_REPO = 'kaungmyatkyawhhhhh-hub/roblox-dashboard-private';
const PRIVATE_BRANCH = 'data';
const SESSION_MS = 4 * 3600 * 1000;
const PRIVATE_PATH = /^\/private\/(ai\.json|arc\.json|arc-messages\.json|shots\/[0-9a-f]{16}\.(?:jpg|png|webp))$/;
// CEO messages from the Development Company tab: written once (create-only, keyed by the page's random
// id) to the private repo's `ceo` branch, signed with CEO_RELAY_KEY. worker.py on the CEO's PC checks the
// signature and posts each one into ARC-COMMAND exactly once. Needs PRIVATE_REPO_TOKEN with Contents: write.
const STAFF = ['CL-001', 'CL-002', 'CL-003', 'CL-004', 'CL-005', 'CL-006'];
let sends = { n: 0, until: 0 };
const TYPES = { json: 'application/json', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const fails = new Map();          // ip -> { n, until }  (best effort: per worker instance)
let failsAll = { n: 0, until: 0 };
const revoked = new Set();        // logged-out session signatures (best effort: per worker instance)
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sameBytes = (a, b) => { a = new Uint8Array(a); b = new Uint8Array(b); if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };

function allowedOrigin(env) { return [ALLOWED_ORIGIN, env.TEST_ORIGIN].filter(Boolean); }
function privHeaders(request, env) {
  const o = request.headers.get('origin');
  const h = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; sandbox", vary: 'origin' };
  if (o && allowedOrigin(env).includes(o)) { h['access-control-allow-origin'] = o; h['access-control-expose-headers'] = 'etag'; }
  return h;
}
function privJson(body, status, request, env) {
  return new Response(JSON.stringify(body), { status, headers: { ...privHeaders(request, env), 'content-type': 'application/json' } });
}
async function sessionKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(`v1\u0000${env.DASHBOARD_PASSWORD}\u0000${env.PRIVATE_REPO_TOKEN}\u0000${env.CEO_CODE || ''}`));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function sign(env, payload) { return b64u(await crypto.subtle.sign('HMAC', await sessionKey(env), enc.encode(`session.${payload}`))); }
async function checkSession(request, env) {
  const m = /^Bearer ([A-Za-z0-9_-]{8,200})\.([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get('authorization') || '');
  if (!m || !env.DASHBOARD_PASSWORD || !env.PRIVATE_REPO_TOKEN) return false;
  if (revoked.has(m[2])) return false;
  const good = await sign(env, m[1]);
  if (!sameBytes(enc.encode(good), enc.encode(m[2]))) return false;
  try { const p = JSON.parse(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))); return typeof p.exp === 'number' && Date.now() < p.exp ? p : false; } catch { return false; }
}

async function privateRoute(request, env, url) {
  const origin = request.headers.get('origin');
  if (origin && !allowedOrigin(env).includes(origin)) return privJson({ error: 'Forbidden' }, 403, request, env);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...privHeaders(request, env), 'access-control-allow-methods': 'GET, POST',
      'access-control-allow-headers': 'authorization, content-type, if-none-match', 'access-control-max-age': '600' } });
  }
  if (!env.DASHBOARD_PASSWORD || !env.PRIVATE_REPO_TOKEN) return privJson({ error: 'Login is not set up yet on the worker.' }, 503, request, env);

  if (url.pathname === '/auth/login' && request.method === 'POST') {
    if (!origin) return privJson({ error: 'Forbidden' }, 403, request, env);
    const ip = request.headers.get('cf-connecting-ip') || 'unknown', t = Date.now();
    const f = fails.get(ip);
    if ((f && f.n >= 5 && t < f.until) || (failsAll.n >= 30 && t < failsAll.until)) {
      return privJson({ error: 'Too many wrong passwords. Wait 15 minutes.' }, 429, request, env);
    }
    let pw = '', code = '';
    try { const b = await request.json(); pw = typeof b.password === 'string' ? b.password.slice(0, 200) : ''; code = typeof b.ceo_code === 'string' ? b.ceo_code.trim().slice(0, 200) : ''; } catch {}
    const k = await crypto.subtle.importKey('raw', enc.encode('pw-compare'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const same = async (a, b) => sameBytes(await crypto.subtle.sign('HMAC', k, enc.encode(a)), await crypto.subtle.sign('HMAC', k, enc.encode(b)));
    // The site password is shared with viewers. Sending as the CEO needs a second, separate secret (CEO_CODE):
    // a session gets the "ceo" capability only when it was opened with that code too. A wrong code is a failed login.
    const ceoSet = String(env.CEO_CODE || '').trim().length >= 16;
    const ok = (await same(pw, env.DASHBOARD_PASSWORD)) && (!code || (ceoSet && await same(code, String(env.CEO_CODE).trim())));
    if (!ok) {
      const g = f && t < f.until ? f : { n: 0, until: t + 15 * 60000 };
      g.n++; fails.set(ip, g);
      if (t >= failsAll.until) failsAll = { n: 0, until: t + 15 * 60000 };
      failsAll.n++;
      await new Promise((r) => setTimeout(r, 600));
      return privJson({ error: code ? 'Wrong password or CEO code.' : 'Wrong password.' }, 401, request, env);
    }
    fails.delete(ip);
    const exp = t + SESSION_MS;
    const ceo = !!code;
    const payload = b64u(enc.encode(JSON.stringify({ exp, ceo, n: b64u(crypto.getRandomValues(new Uint8Array(9))) })));
    return privJson({ token: `${payload}.${await sign(env, payload)}`, exp, ceo }, 200, request, env);
  }
  if (url.pathname === '/auth/logout' && request.method === 'POST') {
    const m = /\.([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get('authorization') || '');
    if (m && await checkSession(request, env)) revoked.add(m[1]);
    return privJson({ ok: true }, 200, request, env);
  }
  if (url.pathname === '/ceo/send' && request.method === 'POST') return ceoSend(request, env);
  if (url.pathname === '/relay/head' && request.method === 'GET') return relayHead(request, env);
  const pm = PRIVATE_PATH.exec(url.pathname);
  if (!pm || request.method !== 'GET') return privJson({ error: 'Not found' }, 404, request, env);
  if (!(await checkSession(request, env))) return privJson({ error: 'Sign in required' }, 401, request, env);
  // Chat files come first from the small `live` branch the PC pushes right after each message event (seconds),
  // then from the minute feed on `data`. A conditional request (If-None-Match) answered 304 costs no GitHub quota.
  const gh = (ref) => {
    const h = { authorization: `Bearer ${String(env.PRIVATE_REPO_TOKEN).trim()}`, accept: 'application/vnd.github.raw+json',
      'x-github-api-version': '2022-11-28', 'user-agent': 'roblox-dashboard-private/1.0' };
    const inm = request.headers.get('if-none-match');
    if (inm && /^(W\/)?"[\w.-]{1,100}"$/.test(inm)) h['if-none-match'] = inm;
    return fetch(`https://api.github.com/repos/${PRIVATE_REPO}/contents/${pm[1]}?ref=${ref}`, { headers: h });
  };
  let res = /^arc/.test(pm[1]) ? await gh('live') : null;
  if (!res || res.status === 404) res = await gh(PRIVATE_BRANCH);
  if (res.status === 304) return new Response(null, { status: 304, headers: { ...privHeaders(request, env), etag: res.headers.get('etag') || request.headers.get('if-none-match') || '' } });
  if (res.status === 404) return privJson({ error: 'No data yet' }, 404, request, env);
  if (!res.ok) return privJson({ error: `Private storage returned ${res.status}` }, 502, request, env);
  const ext = pm[1].split('.').pop();
  return new Response(res.body, { status: 200, headers: { ...privHeaders(request, env), 'content-type': TYPES[ext], etag: res.headers.get('etag') || '' } });
}

// The CEO's PC asks every few seconds whether a new website message exists: one tiny request, signed with
// CEO_RELAY_KEY (only the PC and this worker hold it). It returns just the `ceo` branch head; the PC fetches
// the records itself only when that changes. Unchanged answers are conditional (304) and cost no GitHub quota.
async function relayHead(request, env) {
  const key = String(env.CEO_RELAY_KEY || '').trim();
  if (key.length < 32) return privJson({ error: 'Relay not set up.' }, 503, request, env);
  const ts = String(request.headers.get('x-relay-ts') || ''), sig = String(request.headers.get('x-relay-sig') || '');
  if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > 120000) return privJson({ error: 'Forbidden' }, 403, request, env);
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = b64u(await crypto.subtle.sign('HMAC', k, enc.encode(`relay-head\n${ts}`)));
  if (want.length !== sig.length || !sameBytes(enc.encode(want), enc.encode(sig))) return privJson({ error: 'Forbidden' }, 403, request, env);
  const h = { authorization: `Bearer ${String(env.PRIVATE_REPO_TOKEN).trim()}`, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28', 'user-agent': 'roblox-dashboard-private/1.0' };
  const inm = request.headers.get('if-none-match');
  if (inm && /^(W\/)?"[\w.-]{1,100}"$/.test(inm)) h['if-none-match'] = inm;
  const res = await fetch(`https://api.github.com/repos/${PRIVATE_REPO}/git/ref/heads/ceo`, { headers: h });
  const out = { 'cache-control': 'no-store', 'content-type': 'application/json', etag: res.headers.get('etag') || inm || '' };
  if (res.status === 304) return new Response(null, { status: 304, headers: out });
  if (!res.ok) return privJson({ error: `Private storage returned ${res.status}` }, 502, request, env);
  const j = await res.json().catch(() => ({}));
  return new Response(JSON.stringify({ sha: (j.object && j.object.sha) || null }), { status: 200, headers: out });
}

export default {
  // Cron Trigger: start the dashboard updater on GitHub.
  async scheduled(event, env = {}, ctx) {
    if (!env.GITHUB_TOKEN) return;
    const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO || REPO}/actions/workflows/dashboard.yml/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${String(env.GITHUB_TOKEN).trim()}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'roblox-live-worker',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
    if (!res.ok) console.log(`GitHub said ${res.status}: ${(await res.text()).slice(0, 200)}`);
  },

  async fetch(request, env = {}, ctx) {
    const url0 = new URL(request.url);
    if (/^\/(auth|private|ceo|relay)\//.test(url0.pathname)) return privateRoute(request, env, url0);
    const cors = { 'access-control-allow-origin': ALLOWED_ORIGIN, vary: 'origin' };
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { ...cors, 'access-control-allow-methods': 'GET' } });
    }
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/search') return search(url, env, ctx, cors);
    if (request.method !== 'GET' || url.pathname !== '/live') return json({ error: 'Not found' }, 404, cors);

    const ids = (url.searchParams.get('ids') || '').split(',').filter((s) => /^\d+$/.test(s)).slice(0, 50);
    if (!ids.length) return json({ error: 'Pass ?ids= with one or more universe IDs' }, 400, cors);

    try {
      const q = ids.join(',');
      const [details, votes] = await Promise.all([
        getJson(`https://games.roblox.com/v1/games?universeIds=${q}`),
        getJson(`https://games.roblox.com/v1/games/votes?universeIds=${q}`),
      ]);
      const voteById = new Map(votes.data.map((v) => [v.id, v]));
      const games = details.data.map((d) => ({
        universeId: d.id,
        playing: d.playing || 0,
        visits: d.visits || 0,
        favorites: d.favoritedCount || 0,
        upVotes: (voteById.get(d.id) || {}).upVotes || 0,
        downVotes: (voteById.get(d.id) || {}).downVotes || 0,
      }));
      return json({ fetchedAt: Date.now(), games }, 200, cors);
    } catch (e) {
      return json({ error: e.message }, 502, cors);
    }
  },
};

// YouTube search for the music player. Results are cached for a day so repeated
// searches don't use up the API key's daily quota (about 100 searches).
async function search(url, env, ctx, cors) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (!q) return json({ error: 'Pass ?q= with something to search for' }, 400, cors);
  // Accept small slips in the secret's name (case, spaces, dashes) and stray spaces in the key.
  const name = Object.keys(env).find((k) => k.replace(/[\s_-]/g, '').toUpperCase() === 'YOUTUBEAPIKEY');
  const apiKey = name && typeof env[name] === 'string' ? env[name].trim() : '';
  if (!apiKey) {
    // List only the names this worker can see (never values) so a misnamed secret is easy to spot.
    const seen = Object.keys(env).filter((k) => typeof env[k] === 'string');
    return json({ error: `Search is not set up yet: this worker has no YOUTUBE_API_KEY secret. ${seen.length ? `It only sees: ${seen.join(', ')}.` : 'It sees no variables or secrets at all. Add the secret, then click Deploy.'}` }, 501, cors);
  }
  const cache = caches.default;
  const key = new Request(`https://cache.local/search-v2?q=${encodeURIComponent(q.toLowerCase())}`);
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' } });
  const api = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=25&safeSearch=moderate&q=${encodeURIComponent(q)}&key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(api);
  const data = await res.json();
  if (!res.ok) {
    const reason = data.error && data.error.errors && data.error.errors[0] && data.error.errors[0].reason;
    const why = {
      quotaExceeded: 'Daily search limit reached. Try again tomorrow, or paste a link.',
      keyInvalid: 'Google rejected the YOUTUBE_API_KEY. Copy the key again from Google Cloud → Credentials.',
      badRequest: 'Google rejected the YOUTUBE_API_KEY. Copy the key again from Google Cloud → Credentials.',
      accessNotConfigured: 'YouTube Data API v3 is not enabled in your Google Cloud project yet (APIs & Services → Library).',
      forbidden: 'The API key is not allowed to use YouTube Data API v3. Check its restrictions in Google Cloud → Credentials.',
    }[reason];
    return json({ error: why || `YouTube search failed (${reason || res.status}).` }, 502, cors);
  }
  const found = (data.items || []).map((it) => ({
    id: it.id.videoId,
    title: it.snippet.title,
    channel: it.snippet.channelTitle,
    thumb: (it.snippet.thumbnails.medium || it.snippet.thumbnails.default || {}).url,
  })).filter((r) => r.id);
  const results = (await withoutShorts(found, apiKey)).slice(0, 12);
  const body = JSON.stringify({ results });
  if (ctx) ctx.waitUntil(cache.put(key, new Response(body, { headers: { 'cache-control': 'max-age=86400' } })));
  return new Response(body, { headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'roblox-dashboard-live/1.0' } });
  if (!res.ok) throw new Error(`Roblox returned ${res.status}`);
  return res.json();
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// YouTube Shorts are vertical videos: drop anything taller than it is wide,
// anything a minute or shorter, and anything tagged #shorts. Costs 1 quota
// unit per search (the search itself costs 100).
async function withoutShorts(items, apiKey) {
  const tagged = (r) => /#shorts?\b/i.test(r.title);
  if (!items.length) return items;
  try {
    const ids = items.map((r) => r.id).join(',');
    const res = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails,player&maxWidth=320&id=${ids}&key=${encodeURIComponent(apiKey)}`);
    if (!res.ok) return items.filter((r) => !tagged(r));
    const info = new Map(((await res.json()).items || []).map((v) => [v.id, v]));
    return items.filter((r) => {
      const v = info.get(r.id);
      if (tagged(r)) return false;
      if (!v) return true;
      const w = Number(v.player && v.player.embedWidth), h = Number(v.player && v.player.embedHeight);
      if (w && h && h > w) return false;
      return seconds(v.contentDetails && v.contentDetails.duration) > 60;
    });
  } catch {
    return items.filter((r) => !tagged(r));
  }
}

// ISO 8601 duration (PT3M25S) to seconds; unknown or live counts as long.
function seconds(d) {
  if (!d || d === 'P0D') return Infinity;   // live streams report P0D
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d || '');
  if (!m) return Infinity;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}

async function ceoSend(request, env) {
  const sess = await checkSession(request, env);
  if (!sess) return privJson({ error: 'Sign in required' }, 401, request, env);
  if (sess.ceo !== true) return privJson({ error: 'Read-only session. Sending needs the CEO code at sign-in.' }, 403, request, env);
  if (!env.CEO_RELAY_KEY || String(env.CEO_RELAY_KEY).length < 32) return privJson({ error: 'Sending is not set up yet (CEO_RELAY_KEY missing on the worker).' }, 503, request, env);
  const t = Date.now();
  if (t >= sends.until) sends = { n: 0, until: t + 3600e3 };
  if (++sends.n > 30) return privJson({ error: 'Too many messages this hour.' }, 429, request, env);
  let b;
  try { b = await request.json(); } catch { return privJson({ error: 'Bad request' }, 400, request, env); }
  const id = String(b.client_id || ''), to = String(b.to || ''), kind = b.kind === 'task' ? 'task' : 'message';
  const subject = String(b.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
  const body = String(b.body || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return privJson({ error: 'Bad message id' }, 400, request, env);
  if (!STAFF.includes(to) && to !== 'GPT-001' && !(to === 'ALL' && kind === 'message')) return privJson({ error: 'Pick one employee (tasks need exactly one owner).' }, 400, request, env);
  if (to === 'GPT-001' && kind !== 'message') return privJson({ error: 'GPT-001 takes messages, not tasks.' }, 400, request, env);
  if (!body || body.length > 8000) return privJson({ error: 'Write a message (up to 8000 characters).' }, 400, request, env);
  const at = new Date(t).toISOString();
  const day = at.slice(0, 10).replace(/-/g, '');
  const msg_id = `CEO-${day}-${id.slice(0, 8)}`;
  const rec = { v: 1, client_id: id, msg_id, to, kind, subject, body, at };
  const canon = [rec.v, id, msg_id, to, kind, subject, at, b64u(await crypto.subtle.digest('SHA-256', enc.encode(body)))].join('\n');
  const key = await crypto.subtle.importKey('raw', enc.encode(String(env.CEO_RELAY_KEY).trim()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  rec.sig = b64u(await crypto.subtle.sign('HMAC', key, enc.encode(canon)));
  const content = btoa(String.fromCharCode(...enc.encode(JSON.stringify(rec))));
  const res = await fetch(`https://api.github.com/repos/${PRIVATE_REPO}/contents/ceo/${id}.json`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${String(env.PRIVATE_REPO_TOKEN).trim()}`, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'user-agent': 'roblox-dashboard-private/1.0', 'content-type': 'application/json' },
    body: JSON.stringify({ message: `CEO ${kind} ${msg_id} -> ${to}`, content, branch: 'ceo' }),   // no sha: create only, never overwrite
  });
  if (res.status === 201) return privJson({ ok: true, msg_id, status: 'queued' }, 200, request, env);
  if (res.status === 422) return privJson({ ok: true, msg_id, status: 'duplicate' }, 200, request, env);   // same id already queued
  if (res.status === 403 || res.status === 404) return privJson({ error: 'The worker’s GitHub token can’t write yet (needs Contents: Read and write on the private repo).' }, 503, request, env);
  return privJson({ error: `Private storage returned ${res.status}` }, 502, request, env);
}
