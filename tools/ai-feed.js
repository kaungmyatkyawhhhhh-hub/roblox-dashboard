#!/usr/bin/env node
// Publishes what Claude Code and Codex are doing on this computer to the dashboard's
// Studio tab: token usage per day, Codex's rate-limit windows, and every recent session
// with its project, task and latest messages.
//
// It reads the logs both tools already keep on this computer
//   Claude Code: ~/.claude/projects/*/*.jsonl
//   Codex:       ~/.codex/sessions/**/rollout-*.jsonl
// and pushes ai.json (plus screenshots, plus arc.json for the ARC COMMAND panel) to the
// `data` branch of a PRIVATE repository with this computer's own git login. The dashboard
// reads it only through the Cloudflare worker after the password login (worker/worker.js).
// PRIVATE ONLY: before every push it checks, without logging in, that the target repository
// is NOT publicly visible, and refuses to publish otherwise. It never publishes to the public
// dashboard repository, and it does not update itself from the internet.
// Messages are shortened and anything that looks like a key, token or password is blanked out.
//
//   node ai-feed.js install   set up, publish once, then run every minute
//   node ai-feed.js           publish now (what the schedule runs)
//   node ai-feed.js preview   print what would be published, publish nothing
//   node ai-feed.js uninstall stop the schedule
//
// Needs Node 18+ and git (both come with Claude Code on Windows).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const HOME = os.homedir();
const DIR = path.join(HOME, '.roblox-dashboard-ai');
const CONFIG = path.join(DIR, 'config.json');
const SELF = path.join(DIR, 'ai-feed.js');
const PUBLIC_REPO = 'kaungmyatkyawhhhhh-hub/roblox-dashboard';            // never published to
const PRIVATE_REPO = 'kaungmyatkyawhhhhh-hub/roblox-dashboard-private';
const BRANCH = 'data';
const DAY = 86400000;
const KEEP_DAYS = 30;            // usage history
const SESSION_DAYS = 7;          // sessions listed
const ACTIVE_MS = 10 * 60000;    // "working now" if anything happened in the last 10 minutes
const TASK_NAME = 'Roblox dashboard AI feed';
const SHOTS_PER_SESSION = 4;     // latest screenshots/renders kept per session
const SHOTS_TOTAL = 16;
const SHOT_DAYS = 1;             // only from sessions active in the last day
const EVERY_MIN = 5;             // heavy activity/screenshot feed; the chat path is the PC worker's own (seconds)

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// Blank out anything that looks like a secret, then shorten.
const SECRET = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g, /_\|WARNING:-DO-NOT-SHARE-THIS[^\s"']*/g, /\.ROBLOSECURITY=?[^\s;"']*/gi,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, /\b[A-Za-z0-9+/_-]{40,}={0,2}/g,
];
function clean(text, max = 400) {
  let s = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\s+/g, ' ').trim();
  for (const re of SECRET) s = s.replace(re, '[hidden]');
  s = s.replace(new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '~');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
const projectName = (cwd, cfg) => {
  if (!cwd) return 'Unknown';
  const base = cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
  const named = cfg.projects && (cfg.projects[base] || cfg.projects[cwd]);
  if (named) return named;
  // The desktop app's throwaway folders (scratch-2026-11-23-6f7675) aren't projects.
  if (/^scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]+$/i.test(base)) return 'Quick tasks';
  return base;
};
// Prompts that aren't a real request: resumed-session summaries, wrappers, tiny replies.
// "mcp__Roblox_Studio__execute_luau: x" -> "Roblox Studio · execute luau: x"
const friendly = (d) => d && d.replace(/^mcp__([^_]+(?:_[^_]+)*?)__([\w-]+)/, (_, srv, fn) => `${srv.replace(/_/g, ' ')} · ${fn.replace(/_/g, ' ')}`);
const notATask = (t) => !t || t.length < 12 || /^(this session is being continued|caveat:|\[request interrupted|<)/i.test(t);

// Streams a .jsonl file in 1 MB chunks: memory stays small even for transcripts of hundreds of MB
// (reading whole files was what made each run take gigabytes of RAM).
function* lines(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  const buf = Buffer.alloc(1 << 20);
  let rest = [];
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let start = 0;
      for (let i = buf.indexOf(10, 0); i !== -1 && i < n; i = buf.indexOf(10, start)) {
        const piece = buf.subarray(start, i);
        const line = rest.length ? Buffer.concat([...rest, piece]).toString('utf8') : piece.toString('utf8');
        rest = []; start = i + 1;
        if (line) { try { yield JSON.parse(line); } catch {} }
      }
      if (start < n) rest.push(Buffer.from(buf.subarray(start, n)));
    }
    if (rest.length) { try { yield JSON.parse(Buffer.concat(rest).toString('utf8')); } catch {} }
  } finally { fs.closeSync(fd); }
}
function recentFiles(dir, test, since) {
  const out = [];
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (test(e.name)) { try { const st = fs.statSync(p); if (st.mtimeMs >= since) out.push(p); } catch {} }
    }
  };
  walk(dir);
  return out;
}
// Images the agents saw: tool results (Roblox Studio / Blender screenshots, renders,
// image files they opened) and images pasted into the chat. Kept per session, newest last.
function addShot(s, t, media, data, caption) {
  if (!data || data.length < 2000) return;
  (s.shots ||= []).push({ t, media: media || 'image/png', data, caption: caption || null });
  if (s.shots.length > SHOTS_PER_SESSION) s.shots.shift();
}
function imagesIn(content) {
  const out = [];
  const walk = (c) => {
    if (!c) return;
    if (Array.isArray(c)) { c.forEach(walk); return; }
    if (typeof c === 'object') {
      if (c.type === 'image' && c.source && c.source.data) out.push({ media: c.source.media_type, data: c.source.data });
      else if ((c.type === 'input_image' || c.type === 'image_url') && (c.image_url || c.url)) {
        const u = typeof c.image_url === 'string' ? c.image_url : (c.image_url && c.image_url.url) || c.url;
        const m = /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(u || '');
        if (m) out.push({ media: m[1], data: m[2] });
      } else if (c.content) walk(c.content);
    }
  };
  walk(content);
  return out;
}
function bump(days, t, fields) {
  const k = dayKey(t);
  const d = (days[k] ||= { date: k, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 });
  for (const [f, v] of Object.entries(fields)) d[f] += v || 0;
}

// ---- Claude Code ----
function readClaude(cfg, now) {
  const root = path.join(HOME, '.claude', 'projects');
  const days = {}, models = {}, sessions = new Map(), seenMsg = new Set();
  const uuidToSession = new Map(), summaries = [];
  for (const file of recentFiles(root, (n) => n.endsWith('.jsonl'), now - KEEP_DAYS * DAY)) {
    for (const e of lines(file)) {
      const t = Date.parse(e.timestamp);
      const sid = e.sessionId || path.basename(file, '.jsonl');
      if (e.type === 'summary' && e.summary) { summaries.push(e); continue; }
      if ((e.type === 'custom-title' || e.type === 'ai-title') && (e.customTitle || e.title || e.aiTitle)) {
        const s0 = sessions.get(sid) || {}; s0.title = clean(e.customTitle || e.title || e.aiTitle, 120); sessions.set(sid, s0); continue;
      }
      if (e.uuid) uuidToSession.set(e.uuid, sid);
      if (!t) continue;
      const s = sessions.get(sid) || {};
      if (!s.id) Object.assign(s, { id: sid, tool: 'claude', startedAt: t, messages: [], tokens: 0, tasks: [], subs: new Map(), calls: new Map() });
      if (!s.lastAt || t - s.lastAt > ACTIVE_MS) s.busySince = t;   // a new stretch of work
      s.lastAt = Math.max(s.lastAt || 0, t);
      if (e.cwd) s.project = projectName(e.cwd, cfg);
      if (e.gitBranch) s.branch = e.gitBranch;
      sessions.set(sid, s);
      const msg = e.message || {};
      if (e.type === 'assistant') {
        const u = msg.usage;
        const key = msg.id || e.requestId || e.uuid;
        if (u && key && !seenMsg.has(key)) {
          seenMsg.add(key);
          const f = { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, turns: 1 };
          bump(days, t, f);
          if (msg.model) models[msg.model] = (models[msg.model] || 0) + (u.input_tokens || 0) + (u.output_tokens || 0);
          s.tokens += (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
          if (msg.model) s.model = msg.model;
        }
        const tool = Array.isArray(msg.content) && msg.content.find((c) => c.type === 'tool_use');
        const doing = tool ? clean(`${tool.name}${tool.input && (tool.input.description || tool.input.file_path || tool.input.command) ? `: ${tool.input.description || tool.input.file_path || tool.input.command}` : ''}`, 120) : null;
        if (e.isSidechain) {
          const sub = subOf(s, e, file, t);
          if (doing) sub.doing = doing;
        } else if (Array.isArray(msg.content)) {
          const text = msg.content.filter((c) => c.type === 'text').map((c) => c.text).join(' ');
          if (text.trim()) s.messages.push({ role: 'assistant', t, text: clean(text) });
          if (doing) s.doing = doing;
          for (const c of msg.content) if (c.type === 'tool_use' && c.id) s.calls.set(c.id, c.name === 'Read' && c.input && c.input.file_path ? `Opened ${c.input.file_path.split(/[\\/]/).pop()}` : friendly(clean(`${c.name}${c.input && c.input.description ? `: ${c.input.description}` : ''}`, 90)));
          // Subagents this session started (the Task/Agent tool), to name their desks.
          for (const c of msg.content) if (c.type === 'tool_use' && /^(Task|Agent)$/.test(c.name) && c.input) s.tasks.push({ t, name: clean(c.input.description || c.input.subagent_type || 'Subagent', 60), type: c.input.subagent_type || null });
        }
      } else if (e.type === 'user' && e.isSidechain) {
        subOf(s, e, file, t);
      } else if (e.type === 'user' && !e.isMeta) {
        const c = msg.content;
        if (now - t <= SHOT_DAYS * DAY && Array.isArray(c)) {
          for (const block of c) {
            const imgs = imagesIn(block.type === 'tool_result' ? block.content : block.type === 'image' ? [block] : null);
            const caption = block.type === 'tool_result' ? s.calls.get(block.tool_use_id) : 'Image you shared';
            for (const im of imgs) addShot(s, t, im.media, im.data, caption);
          }
        }
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join(' ') : '';
        if (text.trim() && !/^\s*</.test(text)) {   // skip tool results and slash-command wrappers
          const tx = clean(text);
          if (!/^this session is being continued/i.test(tx)) s.messages.push({ role: 'user', t, text: tx });
          if (!s.firstPrompt && !notATask(tx)) s.firstPrompt = clean(text, 120);
        }
      }
    }
  }
  for (const e of summaries) { const s = sessions.get(uuidToSession.get(e.leafUuid)); if (s && !s.title) s.title = clean(e.summary, 120); }
  // Name each subagent after the Task call that started it (the nearest one before it).
  for (const s of sessions.values()) {
    if (!s.subs) continue;
    const free = [...s.tasks];
    s.subagents = [...s.subs.values()].sort((a, b) => a.startedAt - b.startedAt).map((x) => {
      let best = -1;
      free.forEach((tk, i) => { if (tk.t <= x.startedAt + 5000 && (best < 0 || tk.t > free[best].t)) best = i; });
      const tk = best >= 0 ? free.splice(best, 1)[0] : null;
      return { name: tk ? tk.name : x.name || 'Subagent', type: tk && tk.type, startedAt: x.startedAt, lastAt: x.lastAt, doing: friendly(x.doing) || null };
    });
    delete s.subs; delete s.tasks; delete s.calls;
  }
  return { days, models, sessions: [...sessions.values()].filter((s) => s.id) };
}
function subOf(s, e, file, t) {
  const key = e.agentId || (/[\\/]subagents[\\/]/.test(file) ? path.basename(file) : 'side');
  let x = s.subs.get(key);
  if (!x) {
    const c = e.message && e.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((y) => y.type === 'text').map((y) => y.text).join(' ') : '';
    x = { startedAt: t, lastAt: t, name: text ? clean(text, 50) : null };
    s.subs.set(key, x);
  }
  x.lastAt = Math.max(x.lastAt, t);
  return x;
}

// ---- Codex ----
function readCodex(cfg, now) {
  const root = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');
  const days = {}, models = {}, sessions = [];
  let limits = null;
  for (const file of recentFiles(root, (n) => /^rollout-.*\.jsonl$/.test(n), now - KEEP_DAYS * DAY)) {
    const s = { id: path.basename(file, '.jsonl'), tool: 'codex', messages: [], tokens: 0 };
    let lastTotal = null;
    for (const raw of lines(file)) {
      const t = Date.parse(raw.timestamp) || null;
      const p = raw.payload || raw;
      const type = raw.type === 'event_msg' || raw.type === 'response_item' ? p.type : raw.type;
      if (t) { s.startedAt = s.startedAt || t; if (!s.lastAt || t - s.lastAt > ACTIVE_MS) s.busySince = t; s.lastAt = Math.max(s.lastAt || 0, t); }
      if (raw.type === 'session_meta' || (raw.type === undefined && p.cwd && p.id)) {
        if (p.cwd) s.project = projectName(p.cwd, cfg);
        if (p.timestamp) s.startedAt = Date.parse(p.timestamp) || s.startedAt;
      } else if (raw.type === 'turn_context') {
        if (p.cwd) s.project = projectName(p.cwd, cfg);
        if (p.model) s.model = p.model;
      } else if (type === 'token_count') {
        const info = p.info || {};
        const last = info.last_token_usage;
        const total = info.total_token_usage;
        let use = last;
        if (!use && total && lastTotal) use = Object.fromEntries(Object.keys(total).map((k) => [k, (total[k] || 0) - (lastTotal[k] || 0)]));
        if (total) lastTotal = total;
        if (use && t) {
          const cached = use.cached_input_tokens || 0;
          bump(days, t, { input: (use.input_tokens || 0) - cached, output: (use.output_tokens || 0) + (use.reasoning_output_tokens || 0), cacheRead: cached, turns: 1 });
          s.tokens += (use.input_tokens || 0) + (use.output_tokens || 0);
          if (s.model) models[s.model] = (models[s.model] || 0) + (use.input_tokens || 0) + (use.output_tokens || 0);
        }
        const rl = p.rate_limits || info.rate_limits;
        if (rl && t && (!limits || t >= limits.at)) {
          const win = (w) => w && w.used_percent != null && { usedPercent: w.used_percent, windowMinutes: w.window_minutes || w.window_duration_mins || null, resetsAt: w.resets_at ? (typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : w.resets_at * (w.resets_at < 1e12 ? 1000 : 1)) : w.resets_in_seconds != null ? t + w.resets_in_seconds * 1000 : null };
          const pr = win(rl.primary), se = win(rl.secondary);
          if (pr || se) limits = { at: t, primary: pr, secondary: se };
        }
      } else if (t && now - t <= SHOT_DAYS * DAY && (p.content || p.output) && /input_image|image_url/.test(JSON.stringify(p.content || p.output).slice(0, 4000))) {
        for (const im of imagesIn(p.content || p.output)) addShot(s, t, im.media, im.data, p.role === 'user' ? 'Image you shared' : 'Screenshot');
      } else if (type === 'user_message' && p.message) {
        s.messages.push({ role: 'user', t, text: clean(p.message) });
        if (!s.firstPrompt && !notATask(clean(p.message))) s.firstPrompt = clean(p.message, 120);
      } else if (type === 'agent_message' && p.message) {
        s.messages.push({ role: 'assistant', t, text: clean(p.message) });
      } else if (type === 'function_call' || type === 'local_shell_call' || type === 'exec_command_begin') {
        const what = p.name || (p.action && p.action.command && [].concat(p.action.command).join(' ')) || (p.command && [].concat(p.command).join(' '));
        if (what) s.doing = clean(what, 120);
      }
    }
    if (s.lastAt) sessions.push(s);
  }
  return { days, models, sessions, limits };
}

function build(cfg) {
  const now = Date.now();
  const files = {};   // name -> Buffer, published next to ai.json
  const claude = readClaude(cfg, now);
  const codex = readCodex(cfg, now);
  const sessions = [...claude.sessions, ...codex.sessions]
    .filter((s) => s.lastAt && now - s.lastAt <= SESSION_DAYS * DAY)
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, 40)
    .map((s) => {
      // Messages from both tools are interleaved per session; keep the last few.
      const msgs = s.messages.sort((a, b) => a.t - b.t);
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && !notATask(m.text));
      return {
        tool: s.tool, project: s.project || 'Unknown', branch: s.branch || null, model: s.model || null,
        title: s.title || s.firstPrompt || (lastUser && lastUser.text.slice(0, 120)) || 'Untitled session',
        task: lastUser ? lastUser.text.slice(0, 160) : null,
        doing: friendly(s.doing) || null,
        startedAt: s.startedAt, busySince: s.busySince || s.startedAt, lastAt: s.lastAt, active: now - s.lastAt < ACTIVE_MS,
        tokens: s.tokens,
        messages: msgs.slice(-4),
        subagents: (s.subagents || []).filter((x) => now - x.lastAt <= DAY).slice(-12).map((x) => ({ ...x, active: now - x.lastAt < ACTIVE_MS })),
        shots: (s.shots || []).map((x) => ({ ...x })),
      };
    });
  // Newest screenshots first across sessions, capped; each becomes shots/<hash>.<ext>.
  const all = sessions.flatMap((x) => x.shots.map((sh) => ({ x, sh }))).sort((a, b) => b.sh.t - a.sh.t);
  const keep = new Set(all.slice(0, SHOTS_TOTAL).map((a) => a.sh));
  for (const x of sessions) {
    x.shots = x.shots.filter((sh) => keep.has(sh)).map((sh) => {
      const img = shrink(Buffer.from(sh.data, 'base64'), sh.media);
      if (!img) return null;
      const name = `shots/${crypto.createHash('sha1').update(img.buf).digest('hex').slice(0, 16)}.${img.ext}`;
      files[name] = img.buf;
      return { file: name, t: sh.t, caption: sh.caption };
    }).filter(Boolean);
  }
  const days = (d) => Object.values(d).filter((x) => now - Date.parse(x.date) <= KEEP_DAYS * DAY).sort((a, b) => a.date.localeCompare(b.date));
  return {
    generatedAt: now,
    computer: cfg.computerName || os.hostname(),
    claude: { days: days(claude.days), models: claude.models },
    codex: { days: days(codex.days), models: codex.models, limits: codex.limits },
    sessions,
    files,
  };
}

// Make a screenshot small enough to publish: on Windows, resize to at most 1280 px wide
// as JPEG with the built-in System.Drawing; elsewhere ImageMagick if it's there.
// Images that are still over 900 KB are skipped.
const SHOT_CACHE = path.join(DIR, 'shot-cache');
function shrink(buf, media) {
  const ext0 = /jpe?g/.test(media) ? 'jpg' : /webp/.test(media) ? 'webp' : 'png';
  if (buf.length <= 350 * 1024) return { buf, ext: ext0 };
  // Each screenshot is converted once and cached (2 days), instead of starting PowerShell for it every run.
  const key = path.join(SHOT_CACHE, `${crypto.createHash('sha1').update(buf).digest('hex')}.jpg`);
  try { const c = fs.readFileSync(key); fs.utimesSync(key, new Date(), new Date()); return c.length <= 900 * 1024 ? { buf: c, ext: 'jpg' } : null; } catch {}
  const r = shrinkNow(buf, ext0);
  if (r && r.ext === 'jpg') { try { fs.mkdirSync(SHOT_CACHE, { recursive: true }); fs.writeFileSync(key, r.buf); } catch {} }
  return r;
}
function pruneShotCache() {
  try { for (const f of fs.readdirSync(SHOT_CACHE)) { const p = path.join(SHOT_CACHE, f); if (Date.now() - fs.statSync(p).mtimeMs > 2 * DAY) fs.rmSync(p, { force: true }); } } catch {}
}
function shrinkNow(buf, ext0) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-shot-'));
  const src = path.join(tmp, `in.${ext0}`), dst = path.join(tmp, 'out.jpg');
  try {
    fs.writeFileSync(src, buf);
    if (process.platform === 'win32' && ext0 !== 'webp') {
      const ps = `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Image]::FromFile('${src}'); $w=[Math]::Min(1280,$i.Width); $h=[int]($i.Height*$w/$i.Width); $b=New-Object System.Drawing.Bitmap $w,$h; $g=[System.Drawing.Graphics]::FromImage($b); $g.InterpolationMode='HighQualityBicubic'; $g.DrawImage($i,0,0,$w,$h); $c=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()|?{$_.MimeType -eq 'image/jpeg'}; $p=New-Object System.Drawing.Imaging.EncoderParameters 1; $p.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality),[long]80; $b.Save('${dst}',$c,$p); $g.Dispose(); $b.Dispose(); $i.Dispose()`;
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 30000, windowsHide: true });
    } else {
      execFileSync('convert', [src, '-resize', '1280x1280>', '-quality', '80', dst], { stdio: 'ignore', timeout: 30000 });
    }
    const out = fs.readFileSync(dst);
    return out.length <= 900 * 1024 ? { buf: out, ext: 'jpg' } : null;
  } catch {
    return buf.length <= 900 * 1024 ? { buf, ext: ext0 } : null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Push ai.json as the only file of the `ai` branch (replaced each time, so the branch
// never grows), with this computer's git login. Never prompts: a missing login fails.
async function assertPrivate(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.toLowerCase() === PUBLIC_REPO.toLowerCase()) throw new Error(`refusing to publish to ${repo}`);
  const res = await fetch(`https://api.github.com/repos/${repo}`, { headers: { 'user-agent': 'ai-feed' }, signal: AbortSignal.timeout(15000) });
  // Anonymous lookup: a private repository answers 404. Anything else (public, or unknown) -> do not publish.
  if (res.status !== 404) throw new Error(`refusing to publish: ${repo} is ${res.ok ? 'PUBLIC' : `not verifiably private (HTTP ${res.status})`}`);
}

function arcSummary(cfg) {
  const a = cfg.arcSummary;   // local only: { "python": "...python.exe", "script": "C:/ARC-COMMAND-tools/arc_summary.py" }
  if (!a || !a.python || !a.script) return null;
  try {
    const d = JSON.parse(execFileSync(a.python, [a.script, '--split'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }));
    return d.summary ? { 'arc.json': Buffer.from(JSON.stringify(d.summary)), 'arc-messages.json': Buffer.from(JSON.stringify(d.messages)) } : { 'arc.json': Buffer.from(JSON.stringify(d)) };
  } catch { return null; }
}

function publish(cfg, data) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-feed-'));
  try {
    const { files = {}, ...json } = data;
    fs.writeFileSync(path.join(tmp, 'ai.json'), JSON.stringify(json));
    for (const [name, buf] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(tmp, name)), { recursive: true }); fs.writeFileSync(path.join(tmp, name), buf); }
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    // Every git step is bounded: a stalled transfer aborts after 30 s, and any step is killed after 90 s.
    const git = (...a) => execFileSync('git', ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=30', ...a], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000, windowsHide: true });
    git('init', '-q', '-b', BRANCH);
    git('add', '-A');
    git('-c', 'user.name=ai-feed', '-c', 'user.email=ai-feed@users.noreply.github.com', 'commit', '-qm', 'Update AI activity');
    git('push', '-qf', `https://github.com/${PRIVATE_REPO}.git`, BRANCH);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function schedule(on) {
  const node = process.execPath;
  if (process.platform === 'win32') {
    // A tiny .vbs launcher runs node without flashing a console window every 5 minutes.
    const vbs = path.join(DIR, 'run-hidden.vbs');
    // Wait for node to finish (True): the scheduler then sees a run as running, and its IgnoreNew rule stops overlaps.
    // A 512 MB heap cap makes node collect garbage as it goes (measured: 444 MB peak instead of 1.8 GB).
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run """${node}"" --max-old-space-size=512 ""${SELF}""", 0, True\r\n`);
    try { execFileSync('schtasks', ['/Delete', '/F', '/TN', TASK_NAME], { stdio: 'ignore' }); } catch {}
    if (on) execFileSync('schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(EVERY_MIN), '/TN', TASK_NAME, '/TR', `wscript.exe "${vbs}"`], { stdio: 'inherit' });
  } else {
    const line = `* * * * * "${node}" "${SELF}" >/dev/null 2>&1 # ${TASK_NAME}`;
    let tab = '';
    try { tab = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
    const kept = tab.split('\n').filter((l) => l && !l.includes(TASK_NAME));
    if (on) kept.push(line);
    execFileSync('crontab', ['-'], { input: `${kept.join('\n')}\n` });
  }
}

// No self-update: the installed copy changes only when someone installs a new version by hand,
// so a change in the public repository can never turn public publishing back on.

// One publisher at a time, for scheduled and manual runs alike. A named pipe (Windows) or a socket file can be
// owned by one live process only, and the OS releases it the moment that process exits or crashes.
function singleInstance() {
  const net = require('net');
  const addr = process.platform === 'win32' ? '\\\\.\\pipe\\roblox-dashboard-ai-feed' : path.join(DIR, 'feed.sock');
  return new Promise((resolve) => {
    const srv = net.createServer(() => {});
    srv.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && process.platform !== 'win32') {   // a socket file left by a crash: is anyone listening?
        const c = net.connect(addr); c.once('connect', () => { c.destroy(); resolve(false); });
        c.once('error', () => { fs.rmSync(addr, { force: true }); srv.listen(addr, () => resolve(true)); });
      } else resolve(false);
    });
    srv.listen(addr, () => resolve(true));
    srv.unref();
  });
}

async function main() {
  const cmd = process.argv[2];
  fs.mkdirSync(DIR, { recursive: true });
  if (cmd !== 'preview' && !(await singleInstance())) { console.error('ai-feed: another run is still publishing; this one exits'); return; }
  pruneShotCache();
  const cfg = { projects: {}, ...readJson(CONFIG, {}) };
  if (cmd === 'preview') { const { files, ...d } = build(cfg); console.log(JSON.stringify({ ...d, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, `${Math.round(v.length / 1024)} KB`])) }, null, 2)); return; }
  if (cmd === 'uninstall') { schedule(false); console.log('Stopped. Nothing more will be published.'); return; }
  if (cmd === 'install') {
    if (path.resolve(__filename) !== path.resolve(SELF)) fs.copyFileSync(__filename, SELF);
    if (!fs.existsSync(CONFIG)) fs.writeFileSync(CONFIG, JSON.stringify({ projects: {} }, null, 2) + '\n');
    const data = build(cfg);
    const arc = arcSummary(cfg); if (arc) Object.assign(data.files, arc);
    console.log(`Found ${data.sessions.length} recent sessions (${data.sessions.filter((s) => s.tool === 'claude').length} Claude Code, ${data.sessions.filter((s) => s.tool === 'codex').length} Codex).`);
    schedule(true);   // scheduled even if the first push fails: it starts working once the private repo exists
    try { await assertPrivate(PRIVATE_REPO); publish(cfg, data); console.log(`\nPublished privately to ${PRIVATE_REPO}.`); } catch (e) {
      console.error(`\nNot published yet: ${String(e.stderr || e.message).trim()}`);
    }
    console.log(`Set to update every ${EVERY_MIN} minutes. Settings: ${CONFIG}`);
    return;
  }
  await assertPrivate(PRIVATE_REPO);
  const data = build(cfg);
  const arc = arcSummary(cfg); if (arc) Object.assign(data.files, arc);
  publish(cfg, data);
}

main().catch((e) => { console.error(`ai-feed: ${String(e.stderr || e.message).trim()}`); process.exitCode = 1; });
