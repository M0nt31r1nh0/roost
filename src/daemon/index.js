'use strict';
// Roost daemon: a long-lived local process that owns agent sessions, so they
// keep running when the desktop window closes. Serves a token-protected HTTP +
// WebSocket API on 127.0.0.1 used by the desktop UI, the `roost` CLI and the
// agent hook relay.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { paths, ensureDirs, resolveLoginEnv, writeFileAtomic } = require('./util');
const { Store } = require('./store');
const { SessionManager, httpError } = require('./sessions');
const { detectAgents, installHookFiles } = require('./agents');
const { daemonBuildHash } = require('./version');
const { listClaudeSessions } = require('./importer');
const git = require('./git');

const VERSION = require('../../package.json').version;
const BUILD = daemonBuildHash();
const PREFERRED_PORT = 47820;

process.title = 'roost-daemon';
ensureDirs();
const log = (...a) => console.log(new Date().toISOString(), ...a);

const store = new Store().load();
const token = crypto.randomBytes(24).toString('hex');
const env = resolveLoginEnv();
const ctx = { env, port: 0, token, hookToken: (id) => hookToken(id) };
const sessions = new SessionManager(store, ctx);
let agents = detectAgents(env.PATH);
installHookFiles();
sessions.recover();

// ------------------------------------------------------------------ helpers

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(httpError(413, 'Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function json(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(data);
}

function sameToken(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** A token that only lets one session's agent report its own hook events. */
function hookToken(id) {
  return crypto.createHmac('sha256', token).update('hook:' + id).digest('hex');
}

function authorized(req, url) {
  const t = req.headers['x-roost-token'] || url.searchParams.get('token') || '';
  if (sameToken(t, token)) return true;
  const m = url.pathname.match(/^\/api\/hooks\/([^/]+)\/[^/]+$/);
  return !!(m && req.method === 'POST' && sameToken(t, hookToken(decodeURIComponent(m[1]))));
}

/**
 * Refuse requests that a web page could have sent: a Host other than this
 * machine (DNS rebinding) or an Origin from a website. The UI loads from
 * file:// (Origin "file://" or "null"); the CLI and hooks send no Origin.
 */
function fromThisMachine(req) {
  const host = String(req.headers.host || '');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  const origin = req.headers.origin;
  return !origin || allowedOrigin(origin);
}

function allowedOrigin(origin) {
  return origin === 'null' || origin.startsWith('file://') || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}

/** Only allow git/file access inside known project folders or session folders. */
function allowedDir(dir) {
  if (!dir) throw httpError(400, 'cwd is required');
  const real = path.resolve(dir);
  const roots = [
    ...store.projects.map((p) => p.path),
    ...store.sessions.map((s) => s.cwd).filter(Boolean),
    store.settings.worktreeRoot,
  ].filter(Boolean);
  if (!roots.some((r) => real === r || real.startsWith(r.endsWith(path.sep) ? r : r + path.sep))) {
    throw httpError(403, 'Folder is not part of a Roost project or session');
  }
  return real;
}

function insideRoot(root, rel) {
  const abs = path.resolve(root, rel || '.');
  if (abs !== root && !abs.startsWith(root + path.sep)) throw httpError(403, 'Path escapes the folder');
  return abs;
}

function snapshot() {
  return {
    version: VERSION,
    build: BUILD,
    home: paths.home,
    projects: store.projects,
    sessions: sessions.list(),
    settings: store.settings,
    agents,
  };
}

async function addProject({ path: p, name }) {
  if (!p) throw httpError(400, 'path is required');
  const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw httpError(400, 'Not a folder: ' + abs);
  const existing = store.projects.find((x) => x.path === abs);
  if (existing) return existing;
  const isGit = await git.isRepo(abs);
  const project = store.addProject({ path: abs, name: name || path.basename(abs), isGit });
  sessions.changed();
  return project;
}

function resolveProjectRef(ref) {
  if (!ref) return null;
  const abs = path.resolve(String(ref).replace(/^~(?=$|\/)/, os.homedir()));
  return store.projects.find((p) => p.id === ref || p.path === abs || p.name === ref) || null;
}

// ------------------------------------------------------------------ routes

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/health', async () => ({ ok: true, version: VERSION, build: BUILD, pid: process.pid, running: [...sessions.live.keys()].length }));
route('GET', '/api/state', async () => snapshot());

route('GET', '/api/agents', async () => {
  agents = detectAgents(env.PATH);
  sessions.changed();
  return agents;
});

route('PATCH', '/api/settings', async (req) => {
  const s = store.updateSettings(await json(req));
  sessions.changed();
  return s;
});

route('POST', '/api/projects', async (req) => addProject(await json(req)));
route('PATCH', '/api/projects/:id', async (req, { id }) => {
  const p = store.project(id);
  if (!p) throw httpError(404, 'No such project');
  const body = await json(req);
  if (typeof body.name === 'string' && body.name.trim()) p.name = body.name.trim();
  if (typeof body.setupScript === 'string') p.setupScript = body.setupScript;
  if (body.defaultAgent === null || typeof body.defaultAgent === 'string') p.defaultAgent = body.defaultAgent || null;
  if (typeof body.pinned === 'boolean') p.pinned = body.pinned;
  store.save();
  sessions.changed();
  return p;
});
route('DELETE', '/api/projects/:id', async (req, { id }) => {
  const p = store.project(id);
  if (!p) throw httpError(404, 'No such project');
  const running = store.sessions.filter((s) => s.projectId === id && sessions.live.has(s.id));
  if (running.length) throw httpError(409, `Stop the project's ${running.length} running session(s) first`);
  store.data.projects = store.projects.filter((x) => x.id !== id);
  for (const s of store.sessions) if (s.projectId === id) s.projectId = null;
  store.save();
  sessions.changed();
  return { deleted: id };
});

route('GET', '/api/sessions', async () => sessions.list());
route('POST', '/api/sessions', async (req) => {
  const body = await json(req);
  if (body.project && !body.projectId) {
    const p = resolveProjectRef(body.project) || (await addProject({ path: body.project }));
    body.projectId = p.id;
  }
  if (body.projectId && !body.agent) {
    const p = store.project(body.projectId);
    body.agent = (p && p.defaultAgent) || store.settings.defaultAgent;
  }
  if (!body.agent) body.agent = store.settings.defaultAgent;
  return sessions.create(body);
});
route('GET', '/api/sessions/:id', async (req, { id }) => sessions.view(sessions.get(id)));
route('PATCH', '/api/sessions/:id', async (req, { id }) => sessions.update(id, await json(req)));
route('DELETE', '/api/sessions/:id', async (req, { id }) => sessions.remove(id));
route('POST', '/api/sessions/:id/stop', async (req, { id }) => sessions.stop(id));
route('POST', '/api/sessions/:id/resume', async (req, { id }) => sessions.resume(id, await json(req)));
route('POST', '/api/sessions/:id/merge', async (req, { id }) => {
  const b = await json(req);
  return sessions.mergeSubtask(id, { force: !!b.force });
});
route('POST', '/api/sessions/:id/handoff', async (req, { id }) => {
  const b = await json(req);
  return sessions.handoff(id, { agent: b.agent, note: b.note, force: !!b.force, cols: b.cols, rows: b.rows });
});
route('POST', '/api/sessions/:id/message', async (req, { id }) => {
  const { text, force, enter } = await json(req);
  if (!text) throw httpError(400, 'text is required');
  // A message typed into an open menu or approval prompt picks options at
  // random (Enter confirms, spaces toggle), so only send one when asked to.
  if (!force && sessions.get(id).status === 'waiting') {
    throw httpError(409, 'The session is waiting on a prompt. Answer it in the app, or pass --force to type into it.');
  }
  return sessions.message(id, text, { enter: enter !== false });
});
route('POST', '/api/sessions/:id/terminal', async (req, { id }) => {
  const parent = sessions.get(id);
  const body = await json(req);
  return sessions.create({ agent: 'shell', parentId: parent.id, linked: true, cols: body.cols, rows: body.rows });
});
route('GET', '/api/sessions/:id/output', async (req, { id }, url) => {
  sessions.get(id);
  return { output: sessions.output(id, Math.min(+url.searchParams.get('bytes') || 65536, 2 * 1024 * 1024)) };
});

route('POST', '/api/hooks/:id/:event', async (req, { id, event }) => {
  let payload = {};
  const raw = await readBody(req);
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = { raw };
  }
  return sessions.hook(id, event, payload);
});

route('GET', '/api/git/status', async (req, p, url) => {
  const dir = allowedDir(url.searchParams.get('cwd'));
  if (!(await git.isRepo(dir))) return { repo: false };
  const [st, stat] = await Promise.all([git.status(dir), git.diffStat(dir)]);
  return { repo: true, ...st, ...stat };
});
route('GET', '/api/git/diff', async (req, p, url) => {
  const dir = allowedDir(url.searchParams.get('cwd'));
  const file = url.searchParams.get('file');
  insideRoot(dir, file);
  return git.diffFile(dir, file, { untracked: url.searchParams.get('untracked') === '1' });
});
route('GET', '/api/git/log', async (req, p, url) => git.log(allowedDir(url.searchParams.get('cwd')), 20));
route('POST', '/api/git/commit', async (req) => {
  const body = await json(req);
  const out = await git.commitAll(allowedDir(body.cwd), body.message);
  sessions.changed();
  return { output: out };
});
route('GET', '/api/projects/:id/worktrees', async (req, { id }) => {
  const p = store.project(id);
  if (!p) throw httpError(404, 'No such project');
  if (!p.isGit) return [];
  const list = await git.worktreeDetails(p.path);
  return list.map((w) => ({ ...w, sessions: store.sessions.filter((s) => s.worktree && s.worktree.path === w.path).map((s) => ({ id: s.id, title: s.title, running: sessions.live.has(s.id) })) }));
});
route('POST', '/api/projects/:id/worktrees/remove', async (req, { id }) => {
  const p = store.project(id);
  if (!p) throw httpError(404, 'No such project');
  const body = await json(req);
  const users = store.sessions.filter((s) => s.worktree && s.worktree.path === body.path);
  if (users.some((s) => sessions.live.has(s.id))) throw httpError(409, 'A running session uses this worktree; stop it first');
  await git.removeWorktree(p.path, body.path, { force: !!body.force, deleteBranch: !!body.deleteBranch });
  for (const s of users) s.worktreeRemoved = true;
  store.save();
  sessions.changed();
  return { removed: body.path };
});

route('GET', '/api/files/list', async (req, p, url) => {
  const root = allowedDir(url.searchParams.get('cwd'));
  const dir = insideRoot(root, url.searchParams.get('rel') || '.');
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== '.git' && e.name !== '.DS_Store')
    .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(root, path.join(dir, e.name)) }))
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return entries.slice(0, 2000);
});
route('GET', '/api/files/read', async (req, p, url) => {
  const root = allowedDir(url.searchParams.get('cwd'));
  const file = insideRoot(root, url.searchParams.get('rel'));
  const st = fs.statSync(file);
  if (st.isDirectory()) throw httpError(400, 'Is a folder');
  if (st.size > 1024 * 1024) return { tooLarge: true, size: st.size };
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8000).includes(0)) return { binary: true, size: st.size };
  return { content: buf.toString('utf8'), size: st.size };
});

route('GET', '/api/import/claude', async (req, p, url) => {
  const days = Math.min(+url.searchParams.get('days') || 30, 365);
  const known = new Set(store.sessions.map((s) => s.agentSessionId).filter(Boolean));
  return listClaudeSessions({ days }).map((c) => ({ ...c, imported: known.has(c.sessionId) }));
});
route('POST', '/api/import/claude', async (req) => {
  const body = await json(req);
  const wanted = new Set(body.sessionIds || []);
  const known = new Set(store.sessions.map((s) => s.agentSessionId).filter(Boolean));
  const found = listClaudeSessions({ days: 365, limit: 2000 }).filter((c) => wanted.has(c.sessionId) && !known.has(c.sessionId));
  const created = [];
  for (const c of found) {
    let project = store.projects.find((p) => c.cwd === p.path || c.cwd.startsWith(p.path + path.sep));
    if (!project && body.addProjects && fs.existsSync(c.cwd)) project = await addProject({ path: c.cwd });
    const s = {
      id: crypto.randomBytes(4).toString('hex'),
      title: c.title.length > 60 ? c.title.slice(0, 57) + '…' : c.title,
      titleIsDefault: false,
      kind: 'agent',
      agent: 'claude',
      goal: '',
      projectId: project ? project.id : null,
      parentId: null,
      linked: false,
      cwd: c.cwd,
      worktree: null,
      agentSessionId: c.sessionId,
      status: 'stopped',
      exitCode: null,
      pinned: false,
      archived: false,
      unread: false,
      imported: true,
      lastPrompt: c.firstPrompt,
      createdAt: c.updatedAt,
      lastActivityAt: c.updatedAt,
    };
    store.sessions.push(s);
    created.push(s.id);
  }
  store.save();
  sessions.changed();
  return { imported: created.length, ids: created };
});

route('POST', '/api/shutdown', async () => {
  setTimeout(shutdown, 50);
  return { stopping: true };
});

// ------------------------------------------------------------------ server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!fromThisMachine(req)) return send(res, 403, { error: 'Refused: request did not come from this machine' });
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }
  for (const [k, v] of Object.entries(corsHeaders(req))) res.setHeader(k, v);
  if (!authorized(req, url)) return send(res, 401, { error: 'Unauthorized' });
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    try {
      const out = await r.handler(req, params, url);
      return send(res, 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log('error', req.method, url.pathname, e.stack || e.message);
      const detail = e.stderr ? String(e.stderr).trim().split('\n').slice(-3).join(' ') : '';
      return send(res, status, { error: detail || e.message });
    }
  }
  send(res, 404, { error: 'Not found' });
});

function corsHeaders(req) {
  const origin = req.headers.origin;
  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Headers': 'Content-Type, X-Roost-Token',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  };
}

// WebSocket: terminal streams + state broadcasts.
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const sockets = new Set();

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/ws' || !fromThisMachine(req) || !sameToken(url.searchParams.get('token') || req.headers['x-roost-token'], token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (ws) => {
  sockets.add(ws);
  const out = (msg) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };
  const client = {
    send: (id, data) => out({ t: 'data', id, data }),
    exited: (id, code) => out({ t: 'exit', id, code }),
  };
  out({ t: 'state', state: snapshot() });
  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    switch (m.t) {
      case 'attach': {
        if (m.cols && m.rows) sessions.resize(m.id, m.cols, m.rows);
        const r = sessions.attach(m.id, client);
        out({ t: 'replay', id: m.id, data: r.replay, running: r.running });
        if (r.running) sessions.repaint(m.id);
        break;
      }
      case 'detach':
        sessions.detach(m.id, client);
        break;
      case 'input':
        if (typeof m.data === 'string') sessions.write(m.id, m.data);
        break;
      case 'resize':
        sessions.resize(m.id, m.cols | 0, m.rows | 0);
        break;
      case 'ping':
        out({ t: 'pong' });
        break;
      default:
        break;
    }
  });
  ws.on('close', () => {
    sockets.delete(ws);
    sessions.detachAll(client);
  });
});

let broadcastTimer = null;
sessions.on('changed', () => {
  clearTimeout(broadcastTimer);
  broadcastTimer = setTimeout(() => {
    const msg = JSON.stringify({ t: 'state', state: snapshot() });
    for (const ws of sockets) if (ws.readyState === 1) ws.send(msg);
  }, 60);
});
sessions.on('attention', (a) => {
  const msg = JSON.stringify({ t: 'attention', ...a });
  for (const ws of sockets) if (ws.readyState === 1) ws.send(msg);
});

function listen(port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log('shutting down');
  sessions.shutdown();
  try {
    const cur = JSON.parse(fs.readFileSync(paths.daemon, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(paths.daemon);
  } catch {
    /* ignore */
  }
  setTimeout(() => process.exit(0), 300);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGHUP', () => {}); // keep running when the launching app goes away
process.on('uncaughtException', (e) => log('uncaught', e.stack || e));
process.on('unhandledRejection', (e) => log('unhandled', e && e.stack ? e.stack : e));

(async () => {
  let port;
  try {
    port = await listen(+process.env.ROOST_PORT || PREFERRED_PORT);
  } catch {
    port = await listen(0);
  }
  ctx.port = port;
  writeFileAtomic(paths.daemon, JSON.stringify({ port, token, pid: process.pid, version: VERSION, build: BUILD, startedAt: Date.now() }, null, 2), 0o600);
  log(`roost daemon ${VERSION} (${BUILD}) listening on 127.0.0.1:${port}, pid ${process.pid}`);
})().catch((e) => {
  log('failed to start', e.stack || e);
  process.exit(1);
});
