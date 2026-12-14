#!/usr/bin/env node
// Publishes what Claude Code and Codex are doing on this computer to the dashboard's
// Studio tab: token usage per day, Codex's rate-limit windows, and every recent session
// with its project, task and latest messages.
//
// It reads the logs both tools already keep on this computer
//   Claude Code: ~/.claude/projects/*/*.jsonl
//   Codex:       ~/.codex/sessions/**/rollout-*.jsonl
// and pushes one file, ai.json, to the `ai` branch of the dashboard's repository using
// this computer's own git login. The dashboard is public, so anything in ai.json can be
// read by anyone with the link. Messages are shortened and anything that looks like a
// key, token or password is blanked out first.
//
//   node ai-feed.js install   set up, publish once, then run every 5 minutes
//   node ai-feed.js           publish now (what the schedule runs)
//   node ai-feed.js preview   print what would be published, publish nothing
//   node ai-feed.js uninstall stop the schedule
//
// Needs Node 18+ and git (both come with Claude Code on Windows).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = os.homedir();
const DIR = path.join(HOME, '.roblox-dashboard-ai');
const CONFIG = path.join(DIR, 'config.json');
const SELF = path.join(DIR, 'ai-feed.js');
const DEFAULT_REPO = 'kaungmyatkyawhhhhh-hub/roblox-dashboard';
const DAY = 86400000;
const KEEP_DAYS = 30;            // usage history
const SESSION_DAYS = 7;          // sessions listed
const ACTIVE_MS = 10 * 60000;    // "working now" if anything happened in the last 10 minutes
const TASK_NAME = 'Roblox dashboard AI feed';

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
  return (cfg.projects && (cfg.projects[base] || cfg.projects[cwd])) || base;
};

function* lines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const l of text.split('\n')) { if (!l) continue; try { yield JSON.parse(l); } catch {} }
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
function bump(days, t, fields) {
  const k = dayKey(t);
  const d = (days[k] ||= { date: k, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 });
  for (const [f, v] of Object.entries(fields)) d[f] += v || 0;
}

// ---- Claude Code ----
function readClaude(cfg, now) {
  const root = path.join(HOME, '.claude', 'projects');
  const days = {}, models = {}, sessions = new Map(), seenMsg = new Set();
  for (const file of recentFiles(root, (n) => n.endsWith('.jsonl'), now - KEEP_DAYS * DAY)) {
    for (const e of lines(file)) {
      const t = Date.parse(e.timestamp);
      const sid = e.sessionId || path.basename(file, '.jsonl');
      if (e.type === 'summary' && e.summary) { const s = sessions.get(sid); if (s) s.title = clean(e.summary, 120); else sessions.set(sid, { title: clean(e.summary, 120) }); continue; }
      if (!t) continue;
      const s = sessions.get(sid) || {};
      if (!s.id) Object.assign(s, { id: sid, tool: 'claude', startedAt: t, messages: [], tokens: 0 });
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
        if (!e.isSidechain && Array.isArray(msg.content)) {
          const text = msg.content.filter((c) => c.type === 'text').map((c) => c.text).join(' ');
          if (text.trim()) s.messages.push({ role: 'assistant', t, text: clean(text) });
          const tool = msg.content.find((c) => c.type === 'tool_use');
          if (tool) s.doing = clean(`${tool.name}${tool.input && (tool.input.description || tool.input.file_path || tool.input.command) ? `: ${tool.input.description || tool.input.file_path || tool.input.command}` : ''}`, 120);
        }
      } else if (e.type === 'user' && !e.isSidechain && !e.isMeta) {
        const c = msg.content;
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join(' ') : '';
        if (text.trim() && !/^\s*</.test(text)) {   // skip tool results and slash-command wrappers
          s.messages.push({ role: 'user', t, text: clean(text) });
          if (!s.firstPrompt) s.firstPrompt = clean(text, 120);
        }
      }
    }
  }
  return { days, models, sessions: [...sessions.values()].filter((s) => s.id) };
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
        const rl = p.rate_limits;
        if (rl && t && (!limits || t >= limits.at)) {
          const win = (w) => w && { usedPercent: w.used_percent, windowMinutes: w.window_minutes, resetsAt: w.resets_at ? w.resets_at * (w.resets_at < 1e12 ? 1000 : 1) : w.resets_in_seconds != null ? t + w.resets_in_seconds * 1000 : null };
          limits = { at: t, primary: win(rl.primary), secondary: win(rl.secondary) };
        }
      } else if (type === 'user_message' && p.message) {
        s.messages.push({ role: 'user', t, text: clean(p.message) });
        if (!s.firstPrompt) s.firstPrompt = clean(p.message, 120);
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
  const claude = readClaude(cfg, now);
  const codex = readCodex(cfg, now);
  const sessions = [...claude.sessions, ...codex.sessions]
    .filter((s) => s.lastAt && now - s.lastAt <= SESSION_DAYS * DAY)
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, 40)
    .map((s) => {
      // Messages from both tools are interleaved per session; keep the last few.
      const msgs = s.messages.sort((a, b) => a.t - b.t);
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      return {
        tool: s.tool, project: s.project || 'Unknown', branch: s.branch || null, model: s.model || null,
        title: s.title || s.firstPrompt || 'Untitled session',
        task: lastUser ? lastUser.text.slice(0, 160) : null,
        doing: s.doing || null,
        startedAt: s.startedAt, busySince: s.busySince || s.startedAt, lastAt: s.lastAt, active: now - s.lastAt < ACTIVE_MS,
        tokens: s.tokens,
        messages: msgs.slice(-4),
      };
    });
  const days = (d) => Object.values(d).filter((x) => now - Date.parse(x.date) <= KEEP_DAYS * DAY).sort((a, b) => a.date.localeCompare(b.date));
  return {
    generatedAt: now,
    computer: cfg.computerName || os.hostname(),
    claude: { days: days(claude.days), models: claude.models },
    codex: { days: days(codex.days), models: codex.models, limits: codex.limits },
    sessions,
  };
}

// Push ai.json as the only file of the `ai` branch (replaced each time, so the branch
// never grows), with this computer's git login. Never prompts: a missing login fails.
function publish(cfg, data) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-feed-'));
  try {
    fs.writeFileSync(path.join(tmp, 'ai.json'), JSON.stringify(data));
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    const git = (...a) => execFileSync('git', a, { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'ai');
    git('add', 'ai.json');
    git('-c', 'user.name=ai-feed', '-c', 'user.email=ai-feed@users.noreply.github.com', 'commit', '-qm', 'Update AI activity');
    git('push', '-qf', cfg.remote || `https://github.com/${cfg.repo || DEFAULT_REPO}.git`, 'ai');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function schedule(on) {
  const node = process.execPath;
  if (process.platform === 'win32') {
    // A tiny .vbs launcher runs node without flashing a console window every 5 minutes.
    const vbs = path.join(DIR, 'run-hidden.vbs');
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run """${node}"" ""${SELF}""", 0, False\r\n`);
    try { execFileSync('schtasks', ['/Delete', '/F', '/TN', TASK_NAME], { stdio: 'ignore' }); } catch {}
    if (on) execFileSync('schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', '5', '/TN', TASK_NAME, '/TR', `wscript.exe "${vbs}"`], { stdio: 'inherit' });
  } else {
    const line = `*/5 * * * * "${node}" "${SELF}" >/dev/null 2>&1 # ${TASK_NAME}`;
    let tab = '';
    try { tab = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
    const kept = tab.split('\n').filter((l) => l && !l.includes(TASK_NAME));
    if (on) kept.push(line);
    execFileSync('crontab', ['-'], { input: `${kept.join('\n')}\n` });
  }
}

function main() {
  const cmd = process.argv[2];
  fs.mkdirSync(DIR, { recursive: true });
  const cfg = { repo: DEFAULT_REPO, projects: {}, ...readJson(CONFIG, {}) };
  if (cmd === 'preview') { console.log(JSON.stringify(build(cfg), null, 2)); return; }
  if (cmd === 'uninstall') { schedule(false); console.log('Stopped. Nothing more will be published.'); return; }
  if (cmd === 'install') {
    if (path.resolve(__filename) !== path.resolve(SELF)) fs.copyFileSync(__filename, SELF);
    if (!fs.existsSync(CONFIG)) fs.writeFileSync(CONFIG, JSON.stringify({ repo: DEFAULT_REPO, projects: {} }, null, 2) + '\n');
    const data = build(cfg);
    console.log(`Found ${data.sessions.length} recent sessions (${data.sessions.filter((s) => s.tool === 'claude').length} Claude Code, ${data.sessions.filter((s) => s.tool === 'codex').length} Codex).`);
    try { publish(cfg, data); } catch (e) {
      console.error(`\nCouldn't push to GitHub: ${String(e.stderr || e.message).trim()}`);
      console.error('Make sure git is logged in to GitHub on this computer (e.g. run: git ls-remote https://github.com/' + cfg.repo + '.git ai) and try again.');
      process.exitCode = 1;
      return;
    }
    schedule(true);
    console.log(`\nPublished, and set to update every 5 minutes. Settings: ${CONFIG}`);
    return;
  }
  publish(cfg, build(cfg));
}

try { main(); } catch (e) { console.error(`ai-feed: ${String(e.stderr || e.message).trim()}`); process.exitCode = 1; }
