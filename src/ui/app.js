'use strict';
/* Roost UI. Talks to the local daemon over HTTP (actions) and one WebSocket
   (terminal streams + state). No framework: small DOM helpers below. */

// In the desktop app the preload bridge provides `roostHost`. Opened in a plain
// browser (for development) the daemon port and token come from the URL.
const host = window.roostHost || browserHost();

function browserHost() {
  const p = new URLSearchParams(location.search);
  const info = { port: +p.get('port'), token: p.get('token') };
  return {
    daemon: async () => info,
    restartDaemon: async () => info,
    pickFolder: async () => prompt('Folder path to add as a project:'),
    reveal: async () => {},
    openPath: async () => {},
    openIn: async () => 'Only available in the desktop app',
    openExternal: async (u) => window.open(u, '_blank', 'noopener'),
    installCli: async () => ({ ok: false, message: 'Only available in the desktop app' }),
    focusWindow: async () => window.focus(),
    setBadge: () => {},
    attention: () => {},
    on: () => () => {},
  };
}

// ------------------------------------------------------------------ state

const S = {
  daemon: null,
  ws: null,
  wsReady: false,
  state: { projects: [], sessions: [], settings: {}, agents: [] },
  view: 'home', // home | session | grid | map | project
  activeId: null,
  projectId: null, // project page
  homeProjectId: localStorage.getItem('roost.homeProject') || '',
  panelOpen: localStorage.getItem('roost.panel') !== '0',
  panelTab: localStorage.getItem('roost.panelTab') || 'git',
  panelFile: null,
  filter: '',
  collapsed: new Set(JSON.parse(localStorage.getItem('roost.collapsed') || '["__archived"]')),
  gridFilter: 'all',
  focused: true,
  order: [], // sidebar order, for ⌘1–9
};
const terms = new Map(); // session id -> { term, fit, el, opened, attached }

const STATUS_TEXT = { starting: 'Starting', working: 'Working', idle: 'Ready', waiting: 'Needs input', stopped: 'Stopped', exited: 'Exited' };
const LIVE = new Set(['starting', 'working', 'idle', 'waiting']);

// ------------------------------------------------------------------ helpers

const $ = (sel) => document.querySelector(sel);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) el.value = value;
  return el;
}

/** Replace an element's children; accepts nested arrays, null and strings. */
function put(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false).map((k) => (k instanceof Node ? k : document.createTextNode(String(k)))));
  return el;
}

// Line icons, 16×16 grid, drawn with the current text colour.
const ICONS = {
  map: '<circle cx="3.75" cy="8" r="1.75"/><circle cx="12.25" cy="3.75" r="1.75"/><circle cx="12.25" cy="12.25" r="1.75"/><path d="M5.5 8h1.75c1.5 0 1.5-4.25 3.25-4.25M7.25 8c1.5 0 1.5 4.25 3.25 4.25"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  search: '<circle cx="7.25" cy="7.25" r="4.25"/><path d="m10.5 10.5 3 3"/>',
  filter: '<path d="M3 4.5h10M5 8h6M7 11.5h2"/>',
  grid: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>',
  folder: '<path d="M2.5 4.75c0-.69.56-1.25 1.25-1.25h2.4l1.35 1.5h4.75c.69 0 1.25.56 1.25 1.25v5.5c0 .69-.56 1.25-1.25 1.25h-8.5c-.69 0-1.25-.56-1.25-1.25z"/>',
  settings: '<path d="M2.5 5h6.5M12 5h1.5M2.5 11h1.5M7 11h6.5"/><circle cx="10.5" cy="5" r="1.5"/><circle cx="5.5" cy="11" r="1.5"/>',
  terminal: '<rect x="2" y="3" width="12" height="10" rx="1.75"/><path d="m5 6.5 1.75 1.5L5 9.5M8.5 10H11"/>',
  code: '<path d="m6 4.5-3.5 3.5L6 11.5M10 4.5l3.5 3.5-3.5 3.5"/>',
  branch: '<circle cx="5" cy="3.75" r="1.25"/><circle cx="5" cy="12.25" r="1.25"/><circle cx="11" cy="5.75" r="1.25"/><path d="M5 5v6M11 7c0 2.25-2 3-6 3.75"/>',
  stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1.25"/>',
  handoff: '<path d="M2.5 5.5h9M9 3l2.5 2.5L9 8M13.5 10.5h-9M7 8l-2.5 2.5L7 13"/>',
  play: '<path d="M5.5 3.9v8.2c0 .4.43.64.76.43l6.3-4.1a.5.5 0 0 0 0-.84l-6.3-4.1a.5.5 0 0 0-.76.42z" fill="currentColor" stroke="none"/>',
  panel: '<rect x="2" y="3" width="12" height="10" rx="1.75"/><path d="M10 3v10"/>',
  more: '<circle cx="3.75" cy="8" r=".6" fill="currentColor"/><circle cx="8" cy="8" r=".6" fill="currentColor"/><circle cx="12.25" cy="8" r=".6" fill="currentColor"/>',
  chevron: '<path d="m5 6.5 3 3 3-3"/>',
  chevronRight: '<path d="m6.5 5 3 3-3 3"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.47-3.54M13 3v2.75h-2.75"/>',
  x: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
  minus: '<path d="M3.5 8h9"/>',
  reveal: '<path d="M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3"/>',
  file: '<path d="M4.5 2.5h4.25L11.5 5.25v7.75a.5.5 0 0 1-.5.5H4.5a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z"/><path d="M8.5 2.5v3h3"/>',
  agent: '<rect x="3" y="4.5" width="10" height="8" rx="2"/><path d="M8 2.5v2M6 8.25v.5M10 8.25v.5"/>',
  download: '<path d="M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10"/>',
};
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(name, cls = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('class', ('i ' + cls).trim());
  svg.innerHTML = ICONS[name] || '';
  return svg;
}
document.querySelectorAll('[data-icon]').forEach((el) => el.replaceWith(icon(el.dataset.icon)));

const iconBtn = (name, title, onclick, extra = {}) => h('button', { class: 'icon-btn' + (extra.on ? ' on' : ''), title, onclick, disabled: extra.disabled }, icon(name));

async function api(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${S.daemon.port}${path}`, {
    method,
    headers: { 'X-Roost-Token': S.daemon.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const q = (params) => new URLSearchParams(params).toString();

function toast(msg, kind = 'info', ms = 4200) {
  const el = h('div', { class: 'toast ' + kind }, msg);
  $('#toast-root').append(el);
  setTimeout(() => el.remove(), ms);
}
const fail = (e) => toast(e.message || String(e), 'error', 7000);

function timeAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  if (s < 86400 * 7) return Math.round(s / 86400) + 'd ago';
  return new Date(ts).toLocaleDateString();
}

function shortAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 86400 * 7) return Math.floor(s / 86400) + 'd';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const session = (id) => S.state.sessions.find((s) => s.id === id) || null;
const project = (id) => S.state.projects.find((p) => p.id === id) || null;
const agentLabel = (id) => (S.state.agents.find((a) => a.id === id) || { label: id }).label;
const isMac = navigator.platform.includes('Mac');

function save(key, value) {
  localStorage.setItem('roost.' + key, value);
}

function shortPath(p) {
  if (!p) return '';
  const home = (S.state.home || '').replace(/\/\.roost$/, '');
  if (home && !home.startsWith('/private/') && p.startsWith(home + '/')) return '~' + p.slice(home.length);
  return p.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');
}

// ------------------------------------------------------------------ connection

async function boot() {
  try {
    S.daemon = await host.daemon();
  } catch (e) {
    $('#connecting').textContent = 'Could not start the Roost daemon: ' + e.message;
    return;
  }
  connect();
}

let reconnectDelay = 500;
function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${S.daemon.port}/ws?token=${S.daemon.token}`);
  S.ws = ws;
  ws.onopen = () => {
    S.wsReady = true;
    reconnectDelay = 500;
    $('#connecting').classList.add('hidden');
    // Re-attach terminals after a reconnect.
    for (const [id, t] of terms) if (t.attached) wsSend({ t: 'attach', id, cols: t.term.cols, rows: t.term.rows });
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'state') applyState(m.state);
    else if (m.t === 'data') {
      const t = terms.get(m.id);
      if (t) t.term.write(m.data);
    } else if (m.t === 'replay') {
      const t = terms.get(m.id);
      if (t) {
        t.term.reset();
        if (m.data) t.term.write(m.data);
      }
    } else if (m.t === 'attention') onAttention(m);
  };
  ws.onclose = async () => {
    S.wsReady = false;
    $('#connecting').textContent = 'Reconnecting to the Roost daemon…';
    if (reconnectDelay > 4000) $('#connecting').classList.remove('hidden');
    setTimeout(async () => {
      try {
        S.daemon = await host.daemon(); // restarts the daemon if it went away
      } catch {
        /* retry */
      }
      connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 8000);
  };
}

function wsSend(msg) {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(msg));
}

let firstState = true;
function applyState(state) {
  S.state = state;
  if (firstState) {
    firstState = false;
    renderHome();
    showView('home');
  }
  if (S.activeId && !session(S.activeId)) {
    S.activeId = null;
    if (S.view === 'session') showView('home');
  }
  renderSidebar();
  if (S.view === 'session') {
    renderToolbar();
    renderOverlay();
  } else if (S.view === 'home') renderHomeLists();
  else if (S.view === 'grid') renderGrid();
  else if (S.view === 'map') renderMap();
  else if (S.view === 'project') renderProjectPage(false);
  applyTermSettings();
  updateBadge();
}

// ------------------------------------------------------------------ attention / notifications

function onAttention(m) {
  const s = session(m.id);
  // A subtask of the open task finished a turn: its row in the Task tab changes.
  if (s && s.subtask && s.parentId === S.activeId && S.panelOpen && S.panelTab === 'task') renderPanel();
  const visible = S.focused && S.view === 'session' && S.activeId === m.id && !document.hidden;
  if (visible) {
    if (s && s.unread) api('PATCH', `/api/sessions/${m.id}`, { unread: false }).catch(() => {});
    if (S.panelOpen && (S.panelTab === 'git' || S.panelTab === 'task')) renderPanel();
    return;
  }
  if (!S.state.settings.notifications || m.status === 'idle' && s && s.kind === 'shell') return;
  const body = m.status === 'waiting' ? 'Needs your input' : m.status === 'exited' ? `Exited (code ${m.exitCode})` : 'Finished — ready for your next message';
  try {
    const n = new Notification(m.title || 'Roost session', { body, silent: !S.state.settings.notificationSound });
    n.onclick = () => {
      host.focusWindow();
      openSession(m.id);
    };
  } catch {
    /* notifications unavailable */
  }
  host.attention();
}

function updateBadge() {
  const n = S.state.sessions.filter((s) => !s.archived && (s.status === 'waiting' || s.unread)).length;
  host.setBadge(n);
}

// ------------------------------------------------------------------ views

function showView(v) {
  S.view = v;
  for (const id of ['home', 'session', 'grid', 'map', 'project']) $('#view-' + id).classList.toggle('hidden', id !== v);
  $('#panel').classList.toggle('hidden', !(S.panelOpen && (v === 'session' || v === 'project')));
  renderSidebar();
}

function goHome(projectId) {
  if (projectId !== undefined) {
    S.homeProjectId = projectId || '';
    save('homeProject', S.homeProjectId);
  }
  S.activeId = null;
  renderHome();
  showView('home');
  setTimeout(() => $('#goal') && $('#goal').focus(), 30);
}

// ------------------------------------------------------------------ sidebar

function renderSidebar() {
  const list = $('#session-list');
  const f = S.filter.trim().toLowerCase();
  const match = (s) => !f || (s.title + ' ' + (s.lastPrompt || '') + ' ' + (s.worktree ? s.worktree.branch : '') + ' ' + agentLabel(s.agent)).toLowerCase().includes(f);
  const all = S.state.sessions.filter(match);
  const active = all.filter((s) => !s.archived);
  const byRecent = (a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
  const order = [];
  const groups = [];

  const pinned = active.filter((s) => s.pinned).sort(byRecent);
  if (pinned.length) groups.push({ key: '__pinned', label: 'Pinned', items: pinned });

  const projects = [...S.state.projects].sort((a, b) => (b.pinned - a.pinned) || a.name.localeCompare(b.name));
  for (const p of projects) {
    const items = active.filter((s) => s.projectId === p.id && !s.pinned).sort(byRecent);
    if (f && !items.length) continue;
    groups.push({ key: p.id, label: p.name, project: p, items });
  }
  const general = active.filter((s) => !s.projectId && !s.pinned).sort(byRecent);
  if (general.length) groups.push({ key: '__general', label: 'General', items: general, general: true });
  const archived = all.filter((s) => s.archived).sort(byRecent);
  if (archived.length) groups.push({ key: '__archived', label: 'Archived', items: archived });

  put(list, );
  if (!S.state.sessions.length && !S.state.projects.length) {
    list.append(h('div', { class: 'empty-list' }, 'No sessions yet.'));
  }
  for (const g of groups) {
    const collapsed = S.collapsed.has(g.key);
    const head = h(
      'div',
      {
        class: 'group-head',
        onclick: () => {
          collapsed ? S.collapsed.delete(g.key) : S.collapsed.add(g.key);
          save('collapsed', JSON.stringify([...S.collapsed]));
          renderSidebar();
        },
        ondblclick: () => g.project && openProject(g.project.id),
        oncontextmenu: (e) => g.project && projectMenu(e, g.project),
        title: g.project ? g.project.path : '',
      },
      h('span', { class: 'chev' }, icon('chevron', 'sm')),
      h('span', { class: 'label' }, g.label),
      g.project || g.general
        ? h('button', { class: 'add', title: 'New session', onclick: (e) => (e.stopPropagation(), goHome(g.project ? g.project.id : '')) }, icon('plus', 'sm'))
        : null,
    );
    const box = h('div', { class: 'group-items' });
    // Linked shells and child sessions nest under their parent.
    const ids = new Set(g.items.map((s) => s.id));
    const roots = g.items.filter((s) => !s.parentId || !ids.has(s.parentId));
    for (const s of roots) {
      box.append(row(s, false));
      if (!collapsed) order.push(s.id);
      for (const c of g.items.filter((x) => x.parentId === s.id)) {
        box.append(row(c, true));
        if (!collapsed) order.push(c.id);
      }
    }
    if (g.project && !g.items.length) box.append(h('div', { class: 'row empty' }, 'No sessions'));
    list.append(h('div', { class: 'group' + (collapsed ? ' collapsed' : '') }, head, box));
  }
  S.order = order.filter((id) => !session(id).archived);
}

function row(s, child) {
  const p = project(s.projectId);
  const sub = [STATUS_TEXT[s.status], agentLabel(s.agent), s.worktree ? s.worktree.branch : p ? null : shortPath(s.cwd)].filter(Boolean).join(' · ');
  return h(
    'div',
    {
      class: ['row', child && 'child', s.id === S.activeId && S.view === 'session' && 'active', s.unread && 'unread'].filter(Boolean).join(' '),
      dataset: { id: s.id },
      title: s.title + '\n' + sub,
      onclick: () => openSession(s.id),
      oncontextmenu: (e) => sessionMenu(e, s),
    },
    h('span', { class: 'dot ' + s.status }),
    h('span', { class: 'title' }, s.title),
    h('span', { class: 'meta' }, shortAgo(s.lastActivityAt)),
  );
}

// ------------------------------------------------------------------ context menus

function showMenu(e, items) {
  e.preventDefault();
  e.stopPropagation();
  const root = $('#menu-root');
  put(root, );
  const menu = h(
    'div',
    { class: 'ctx-menu' },
    items.filter(Boolean).map((it) =>
      it === '-'
        ? h('hr')
        : h('button', { class: it.danger ? 'danger' : '', onclick: () => (put(root, ), it.action()) }, it.label),
    ),
  );
  root.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(e.clientX, innerWidth - r.width - 8) + 'px';
  menu.style.top = Math.min(e.clientY, innerHeight - r.height - 8) + 'px';
}
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.ctx-menu')) put($('#menu-root'), );
});

function sessionMenu(e, s) {
  const running = LIVE.has(s.status);
  showMenu(e, [
    { label: 'Open', action: () => openSession(s.id) },
    { label: 'Rename…', action: () => renameSession(s) },
    { label: s.pinned ? 'Unpin' : 'Pin to top', action: () => patchSession(s.id, { pinned: !s.pinned }) },
    '-',
    running ? { label: 'Stop', action: () => stopSession(s.id) } : !s.archived && { label: 'Resume', action: () => resumeSession(s.id) },
    running && { label: 'New linked shell', action: () => linkedShell(s.id) },
    s.kind === 'agent' && !s.worktreeRemoved && { label: 'Continue with…', action: () => handoffMenu(e, s) },
    s.kind === 'agent' && !s.worktreeRemoved && !s.subtask && { label: 'New subtask…', action: () => subtaskDialog(s) },
    { label: 'Reveal folder in Finder', action: () => host.reveal(s.cwd) },
    { label: 'Copy session ID', action: () => navigator.clipboard.writeText(s.id) },
    '-',
    s.archived ? { label: 'Unarchive', action: () => patchSession(s.id, { archived: false }) } : { label: 'Archive', action: () => patchSession(s.id, { archived: true }) },
    { label: 'Delete…', danger: true, action: () => deleteSession(s) },
  ]);
}

function projectMenu(e, p) {
  showMenu(e, [
    { label: 'New session', action: () => goHome(p.id) },
    { label: 'Open project page', action: () => openProject(p.id) },
    { label: p.pinned ? 'Unpin project' : 'Pin project', action: () => api('PATCH', `/api/projects/${p.id}`, { pinned: !p.pinned }).catch(fail) },
    { label: 'Reveal in Finder', action: () => host.reveal(p.path) },
    '-',
    { label: 'Remove from Roost…', danger: true, action: () => removeProject(p) },
  ]);
}

// ------------------------------------------------------------------ session actions

const patchSession = (id, patch) => api('PATCH', `/api/sessions/${id}`, patch).catch(fail);

async function stopSession(id) {
  await api('POST', `/api/sessions/${id}/stop`).catch(fail);
}

async function resumeSession(id) {
  const t = terms.get(id);
  const size = t && t.opened ? { cols: t.term.cols, rows: t.term.rows } : {};
  try {
    await api('POST', `/api/sessions/${id}/resume`, size);
    if (t) wsSend({ t: 'attach', id, cols: t.term.cols, rows: t.term.rows });
    if (S.activeId === id) setTimeout(() => focusTerm(id), 50);
  } catch (e) {
    fail(e);
  }
}

async function linkedShell(id) {
  try {
    const s = await api('POST', `/api/sessions/${id}/terminal`, {});
    ensureInState(s);
    openSession(s.id);
  } catch (e) {
    fail(e);
  }
}

async function shellHere(s) {
  try {
    const n = await api('POST', '/api/sessions', { agent: 'shell', cwd: s.cwd, projectId: s.projectId, title: 'Shell · ' + s.title });
    ensureInState(n);
    openSession(n.id);
  } catch (e) {
    fail(e);
  }
}

function ensureInState(s) {
  if (!session(s.id)) S.state.sessions.push(s);
}

function renameSession(s) {
  const input = h('input', { class: 'input', value: s.title, style: { width: '100%' } });
  const m = openModal({
    title: 'Rename session',
    body: input,
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: done }, 'Rename')],
  });
  input.addEventListener('keydown', (e) => e.key === 'Enter' && done());
  setTimeout(() => input.select(), 20);
  function done() {
    if (input.value.trim()) patchSession(s.id, { title: input.value.trim() });
    m.close();
  }
}

// Continue a task with another agent: same folder, branch and shared notes.
function handoffMenu(e, s) {
  const agents = S.state.agents.filter((a) => a.id !== 'shell' && a.installed);
  showMenu(e, [
    ...agents.map((a) => ({ label: a.id === s.agent ? `${a.label} (fresh run)` : a.label, action: () => handoffDialog(s, a) })),
    S.state.agents.some((a) => a.id !== 'shell' && !a.installed) && '-',
    S.state.agents.some((a) => a.id !== 'shell' && !a.installed) && { label: 'More agents in Settings…', action: () => openSettings() },
  ]);
}

function handoffDialog(s, a) {
  const from = agentLabel(s.agent);
  const busy = s.status === 'working';
  const note = h('textarea', { class: 'input', rows: 3, style: { width: '100%' }, placeholder: 'Optional: what should it do next? Leave empty to continue where it left off.' });
  const m = openModal({
    title: `Continue with ${a.label}`,
    body: h(
      'div',
      {},
      h('p', {}, `${a.id === s.agent ? 'A fresh ' + a.label + ' run' : a.label} takes over in the same folder${s.worktree ? ' and branch' : ''}. It starts by reading the shared task notes and journal, plus a summary of the last turn and the current changes.`),
      note,
      h('p', { class: 'hint' }, busy ? `${from} is still working. It will be stopped and this session archived; you can resume it from the archive.` : `${from} will be stopped and this session archived; you can resume it from the archive.`),
    ),
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: go }, busy ? 'Stop and continue' : 'Continue')],
  });
  note.addEventListener('keydown', (ev) => ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && go());
  setTimeout(() => note.focus(), 20);
  let sent = false;
  async function go() {
    if (sent) return;
    sent = true;
    const t = terms.get(s.id);
    const size = t && t.opened ? { cols: t.term.cols, rows: t.term.rows } : {};
    try {
      const n = await api('POST', `/api/sessions/${s.id}/handoff`, { agent: a.id, note: note.value, force: true, ...size });
      m.close();
      ensureInState(n);
      openSession(n.id);
    } catch (err) {
      sent = false;
      fail(err);
    }
  }
}

async function deleteSession(s) {
  const subs = S.state.sessions.filter((c) => c.parentId === s.id && c.subtask && !c.mergedAt).length;
  const ok = await confirmModal({
    title: 'Delete session?',
    message: `“${s.title}” and its saved terminal output will be removed.`,
    detail: [
      s.worktree ? 'The git worktree stays on disk. Remove it from the project page.' : 'Files in its folder aren’t touched.',
      s.previousId && s.continuedIn ? 'The chats before and after it stay connected.' : '',
      subs ? `Its ${subs} unmerged subtask${subs === 1 ? '' : 's'} will no longer belong to a main task and can’t be merged from here.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    confirm: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/sessions/${s.id}`);
    disposeTerm(s.id);
    if (S.activeId === s.id) goHome();
  } catch (e) {
    fail(e);
  }
}

// ------------------------------------------------------------------ terminals

function termTheme() {
  // Neutral palette matched to the panel background.
  return {
    background: '#0e0e0f',
    foreground: '#e4e4e7',
    cursor: '#e4e4e7',
    cursorAccent: '#0e0e0f',
    selectionBackground: '#ffffff30',
    black: '#1c1c1f',
    red: '#e5676a',
    green: '#4fbf86',
    yellow: '#e2b45a',
    blue: '#6aa5f5',
    magenta: '#b294e8',
    cyan: '#5bbfcc',
    white: '#d4d4d8',
    brightBlack: '#6c6c72',
    brightRed: '#f08a8c',
    brightGreen: '#74d6a3',
    brightYellow: '#eccb85',
    brightBlue: '#93bff8',
    brightMagenta: '#cbb5f1',
    brightCyan: '#87d3dd',
    brightWhite: '#fafafa',
  };
}

function ensureTerm(id) {
  let t = terms.get(id);
  if (t) return t;
  const term = new Terminal({
    fontFamily: "'SF Mono', Menlo, Monaco, monospace",
    fontSize: S.state.settings.fontSize || 13,
    lineHeight: 1.2,
    fontWeight: '400',
    fontWeightBold: '600',
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true,
    macOptionClickForcesSelection: true,
    theme: termTheme(),
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, uri) => host.openExternal(uri)));
  term.onData((data) => wsSend({ t: 'input', id, data }));
  term.onResize(({ cols, rows }) => wsSend({ t: 'resize', id, cols, rows }));
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    if (isAppShortcut(ev)) return false;
    // Shift+Enter inserts a newline in agent prompts (sent as Esc+Enter).
    if (ev.key === 'Enter' && ev.shiftKey && !ev.metaKey && !ev.ctrlKey) {
      wsSend({ t: 'input', id, data: '\x1b\r' });
      return false;
    }
    return true;
  });
  const el = h('div', { class: 'term-wrap' });
  t = { term, fit, el, opened: false, attached: false };
  terms.set(id, t);
  return t;
}

function mountTerm(id, container) {
  const t = ensureTerm(id);
  if (t.el.parentNode !== container) {
    put(container, t.el);
  }
  if (!t.opened) {
    t.term.open(t.el);
    t.opened = true;
  }
  requestAnimationFrame(() => {
    safeFit(t);
    if (!t.attached) {
      t.attached = true;
      wsSend({ t: 'attach', id, cols: t.term.cols, rows: t.term.rows });
    }
  });
  return t;
}

function safeFit(t) {
  if (!t || !t.opened || !t.el.isConnected || !t.el.clientWidth) return;
  try {
    t.fit.fit();
  } catch {
    /* not measurable yet */
  }
}

function focusTerm(id) {
  const t = terms.get(id);
  if (t && t.opened) t.term.focus();
}

function disposeTerm(id) {
  const t = terms.get(id);
  if (!t) return;
  wsSend({ t: 'detach', id });
  t.term.dispose();
  t.el.remove();
  terms.delete(id);
}

function applyTermSettings() {
  const size = S.state.settings.fontSize || 13;
  for (const t of terms.values()) {
    if (t.term.options.fontSize !== size) {
      t.term.options.fontSize = size;
      safeFit(t);
    }
  }
}

let fitTimer = null;
const resizeObserver = new ResizeObserver(() => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    for (const t of terms.values()) if (t.el.isConnected) safeFit(t);
  }, 40);
});
resizeObserver.observe($('#terminal-host'));
resizeObserver.observe($('#grid'));

// ------------------------------------------------------------------ session view

function openSession(id) {
  const s = session(id);
  if (!s) return;
  S.activeId = id;
  S.panelFile = null;
  showView('session');
  renderToolbar();
  renderOverlay();
  mountTerm(id, $('#terminal-host'));
  setTimeout(() => focusTerm(id), 30);
  if (s.unread) patchSession(id, { unread: false });
  if (S.panelOpen) renderPanel();
}

function renderToolbar() {
  const s = session(S.activeId);
  const tb = $('#session-toolbar');
  if (!s) return put(tb);
  if (tb.querySelector('.tb-title[contenteditable="true"]')) return; // don't clobber an edit
  const p = project(s.projectId);
  const running = LIVE.has(s.status);
  const title = h('div', { class: 'tb-title', title: 'Double-click to rename', ondblclick: () => editTitle(title, s) }, s.title);
  const seg = (ic, text, tip) => h('span', { class: 'seg', title: tip || text }, ic ? icon(ic, 'sm') : null, text);
  put(
    tb,
    h(
      'div',
      { class: 'title-wrap' },
      h('span', { class: 'dot ' + s.status }),
      title,
      h(
        'div',
        { class: 'tb-meta' },
        h('span', { class: 'status-text ' + s.status }, STATUS_TEXT[s.status] || s.status),
        p ? seg('folder', p.name, p.path) : null,
        s.worktree ? seg('branch', s.worktree.branch, s.worktree.path) : null,
        seg(null, agentLabel(s.agent)),
      ),
    ),
    h(
      'div',
      { class: 'tb-actions' },
      running ? iconBtn('stop', 'Stop', () => stopSession(s.id)) : iconBtn('play', 'Resume', () => resumeSession(s.id), { disabled: s.worktreeRemoved }),
      running && s.kind !== 'shell' ? iconBtn('terminal', 'New shell in this folder  ⌃⇧T', () => linkedShell(s.id)) : null,
      s.kind === 'agent' && !s.worktreeRemoved ? iconBtn('handoff', 'Continue with another agent', (e) => handoffMenu(e, s)) : null,
      iconBtn('code', 'Open in ' + (S.state.settings.editor || 'editor'), () => openIn(S.state.settings.editor, s.cwd)),
      iconBtn('reveal', 'Open in ' + (S.state.settings.terminalApp || 'Terminal'), () => openIn(S.state.settings.terminalApp, s.cwd)),
      iconBtn('folder', 'Reveal in Finder', () => host.reveal(s.cwd)),
      h('span', { class: 'tb-divider' }),
      iconBtn('more', 'More', (e) => sessionMenu(e, s)),
      iconBtn('panel', 'Side panel  ⌘B', togglePanel, { on: S.panelOpen }),
    ),
  );
}

async function openIn(app, dir) {
  const err = await host.openIn(app, dir);
  if (err) toast(err, 'error');
}

function editTitle(el, s) {
  el.contentEditable = 'true';
  el.focus();
  document.getSelection().selectAllChildren(el);
  const finish = (commit) => {
    el.contentEditable = 'false';
    el.removeEventListener('blur', onBlur);
    if (commit && el.textContent.trim() && el.textContent.trim() !== s.title) patchSession(s.id, { title: el.textContent.trim() });
    else el.textContent = s.title;
    focusTerm(s.id);
  };
  const onBlur = () => finish(true);
  el.addEventListener('blur', onBlur);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') (e.preventDefault(), finish(true));
    if (e.key === 'Escape') (e.preventDefault(), finish(false));
  });
}

function renderOverlay() {
  const s = session(S.activeId);
  const ov = $('#session-overlay');
  if (!s || LIVE.has(s.status)) return ov.classList.add('hidden');
  ov.classList.remove('hidden');
  const what = s.worktreeRemoved
    ? 'Worktree removed — this session can’t be resumed'
    : s.status === 'exited'
      ? `Exited${s.exitCode != null ? ` with code ${s.exitCode}` : ''}`
      : s.imported
        ? 'Imported from Claude Code'
        : 'Stopped';
  put(
    ov,
    h('span', { class: 'msg' }, what),
    !s.archived ? h('button', { class: 'btn small ghost', onclick: () => patchSession(s.id, { archived: true }) }, 'Archive') : null,
    !s.worktreeRemoved && s.kind !== 'shell' ? h('button', { class: 'btn small', onclick: () => shellHere(s) }, 'Open shell') : null,
    !s.worktreeRemoved ? h('button', { class: 'btn primary small', onclick: () => resumeSession(s.id) }, s.kind === 'shell' ? 'Restart' : 'Resume') : null,
  );
}

// ------------------------------------------------------------------ home

function renderHome() {
  const root = $('#view-home');
  const settings = S.state.settings;
  const goal = h('textarea', { id: 'goal', placeholder: 'Describe a task', spellcheck: 'false', rows: 4 });
  const projSel = h('select', { id: 'home-project', title: 'Project' });
  const agentSel = h('select', { id: 'home-agent', title: 'Agent' });
  const wt = h('input', { type: 'checkbox', id: 'home-wt' });
  const bg = h('input', { type: 'checkbox', id: 'home-bg' });
  const start = h('button', { class: 'btn primary', id: 'home-start' }, 'Start');

  put(
    root,
    h(
      'div',
      { class: 'home' },
      h('h1', {}, 'New session'),
      h('p', { class: 'lede' }, 'Run a coding agent in its own terminal.'),
      h(
        'div',
        { class: 'composer' },
        goal,
        h(
          'div',
          { class: 'composer-bar' },
          projSel,
          agentSel,
          h('span', { class: 'sep' }),
          h('label', { class: 'check', title: 'Create a branch and worktree for this session' }, wt, 'Worktree'),
          h('label', { class: 'check', title: 'Start without switching to it' }, bg, 'Background'),
          h('span', { class: 'spacer' }),
          start,
        ),
      ),
      h('div', { class: 'composer-foot' }, h('span', { class: 'hint' }, '↵ to start  ·  ⇧↵ for a new line'), h('span', { class: 'spacer' }), h('span', { id: 'home-import' })),
      h('section', { class: 'section' }, h('div', { class: 'section-head' }, h('h3', {}, 'Recent')), h('div', { class: 'list', id: 'home-recent' })),
      h(
        'section',
        { class: 'section' },
        h('div', { class: 'section-head' }, h('h3', {}, 'Projects'), h('span', { class: 'spacer' }), h('button', { class: 'btn small ghost', onclick: addProject }, icon('plus', 'sm'), 'Add project')),
        h('div', { class: 'list', id: 'home-projects' }),
      ),
    ),
  );

  fillProjectSelect(projSel);
  projSel.value = project(S.homeProjectId) ? S.homeProjectId : '';
  const syncAgentAndWt = () => {
    const p = project(projSel.value);
    fillAgentSelect(agentSel, (p && p.defaultAgent) || settings.defaultAgent);
    wt.disabled = !(p && p.isGit);
    wt.checked = !!(p && p.isGit && settings.useWorktreeByDefault);
    wt.parentElement.classList.toggle('hidden', wt.disabled);
  };
  syncAgentAndWt();
  projSel.addEventListener('change', async () => {
    if (projSel.value === '__add') {
      const p = await addProject();
      projSel.value = p ? p.id : '';
    }
    S.homeProjectId = projSel.value;
    save('homeProject', S.homeProjectId);
    syncAgentAndWt();
  });

  const submit = async () => {
    const agent = agentSel.value;
    const a = S.state.agents.find((x) => x.id === agent);
    if (a && !a.installed) return toast(`${a.label} isn’t installed.${a.install ? ' Install it with: ' + a.install : ''}`, 'error', 8000);
    start.disabled = true;
    start.textContent = wt.checked ? 'Creating worktree…' : 'Starting…';
    try {
      const termHost = $('#terminal-host');
      const s = await api('POST', '/api/sessions', {
        projectId: projSel.value || null,
        agent,
        goal: goal.value,
        worktree: wt.checked,
        cols: Math.max(80, Math.floor((termHost.clientWidth || 1000) / 7.8)),
        rows: Math.max(24, Math.floor((termHost.clientHeight || 700) / 17)),
      });
      goal.value = '';
      ensureInState(s);
      if (bg.checked) {
        toast(`Started “${s.title}”`);
        renderSidebar();
      } else openSession(s.id);
    } catch (e) {
      fail(e);
    } finally {
      start.disabled = false;
      start.textContent = 'Start';
    }
  };
  start.addEventListener('click', submit);
  goal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  renderHomeLists();
}

function fillProjectSelect(sel) {
  const cur = sel.value;
  put(sel, 
    h('option', { value: '' }, 'No project'),
    S.state.projects.map((p) => h('option', { value: p.id }, p.name)),
    h('option', { value: '__add' }, 'Add project…'),
  );
  if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function fillAgentSelect(sel, preferred) {
  put(sel, S.state.agents.map((a) => h('option', { value: a.id }, a.label + (a.installed ? '' : ' (not installed)'))));
  const pick = S.state.agents.find((a) => a.id === preferred && a.installed) || S.state.agents.find((a) => a.installed && a.id !== 'shell') || S.state.agents[0];
  if (pick) sel.value = pick.id;
}

function renderHomeLists() {
  const recent = $('#home-recent');
  if (!recent) return;
  const projSel = $('#home-project');
  if (projSel && document.activeElement !== projSel) fillProjectSelect(projSel);
  const list = S.state.sessions
    .filter((s) => !s.archived)
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
    .slice(0, 6);
  put(
    recent,
    list.length
      ? list.map((s) =>
          h(
            'div',
            { class: 'list-row', onclick: () => openSession(s.id), oncontextmenu: (e) => sessionMenu(e, s) },
            h('span', { class: 'lead' }, h('span', { class: 'dot ' + s.status })),
            h('span', { class: 'name' }, h('span', {}, s.title), h('span', { class: 'sub' }, project(s.projectId) ? project(s.projectId).name : agentLabel(s.agent))),
            h('span', { class: 'end' }, timeAgo(s.lastActivityAt)),
          ),
        )
      : h('div', { class: 'list-empty' }, 'No sessions yet.'),
  );
  put(
    $('#home-projects'),
    S.state.projects.length
      ? S.state.projects.map((p) => {
          const n = S.state.sessions.filter((s) => s.projectId === p.id && LIVE.has(s.status)).length;
          return h(
            'div',
            { class: 'list-row', onclick: () => openProject(p.id), oncontextmenu: (e) => projectMenu(e, p) },
            h('span', { class: 'lead' }, icon('folder')),
            h('span', { class: 'name', title: p.path }, h('span', {}, p.name), h('span', { class: 'sub' }, shortPath(p.path))),
            h('span', { class: 'end' }, n ? `${n} running` : ''),
          );
        })
      : h('div', { class: 'list-empty' }, 'Add a git repository or any folder to start sessions in it.'),
  );
  const imp = $('#home-import');
  const hasImported = S.state.sessions.some((s) => s.imported);
  put(imp, !hasImported && S.state.agents.some((a) => a.id === 'claude' && a.installed) ? h('button', { class: 'link', onclick: openImport }, 'Import from Claude Code') : null);
}

async function addProject() {
  const dir = await host.pickFolder();
  if (!dir) return null;
  try {
    const p = await api('POST', '/api/projects', { path: dir });
    if (!project(p.id)) S.state.projects.push(p);
    toast(`Added project “${p.name}”${p.isGit ? '' : ' (not a git repository: worktrees are unavailable)'}.`);
    renderSidebar();
    renderHomeLists();
    return p;
  } catch (e) {
    fail(e);
    return null;
  }
}

async function removeProject(p) {
  const ok = await confirmModal({
    title: 'Remove project?',
    message: `“${p.name}” is removed from Roost. Its folder and git worktrees on disk are not touched.`,
    detail: 'Its sessions move to General.',
    confirm: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${p.id}`);
    if (S.view === 'project' && S.projectId === p.id) goHome('');
  } catch (e) {
    fail(e);
  }
}

// ------------------------------------------------------------------ grid

function openGrid() {
  if (S.view === 'grid') return closeGrid();
  showView('grid');
  renderGrid();
}

function closeGrid() {
  if (S.activeId && session(S.activeId)) openSession(S.activeId);
  else goHome();
}

let gridKey = '';
function renderGrid() {
  const filterSel = $('#grid-filter');
  const cur = S.gridFilter;
  put(filterSel, h('option', { value: 'all' }, 'All projects'), h('option', { value: '__general' }, 'No project'), S.state.projects.map((p) => h('option', { value: p.id }, p.name)));
  filterSel.value = cur;
  const list = S.state.sessions
    .filter((s) => !s.archived && LIVE.has(s.status))
    .filter((s) => cur === 'all' || (cur === '__general' ? !s.projectId : s.projectId === cur))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const key = cur + ':' + list.map((s) => s.id).join(',');
  const grid = $('#grid');
  if (key === gridKey && grid.children.length) {
    // Same sessions: only refresh headers.
    for (const s of list) {
      const cell = grid.querySelector(`[data-id="${s.id}"]`);
      if (cell) {
        cell.querySelector('.dot').className = 'dot ' + s.status;
        cell.querySelector('.title').textContent = s.title;
      }
    }
    return;
  }
  gridKey = key;
  if (!list.length) {
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';
    return put(grid, h('div', { class: 'grid-empty' }, 'Nothing is running.'));
  }
  const cols = Math.ceil(Math.sqrt(list.length));
  const rows = Math.ceil(list.length / cols);
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  put(grid, );
  for (const s of list) {
    const body = h('div', { class: 'grid-cell-body' });
    const cell = h(
      'div',
      { class: 'grid-cell', dataset: { id: s.id }, onmousedown: () => (S.activeId = s.id, grid.querySelectorAll('.grid-cell').forEach((c) => c.classList.toggle('focused', c === cell))) },
      h(
        'div',
        { class: 'grid-cell-head' },
        h('span', { class: 'dot ' + s.status }),
        h('span', { class: 'title' }, s.title),
        h('span', { class: 'hint' }, project(s.projectId) ? project(s.projectId).name : ''),
        h('span', { class: 'spacer' }),
        iconBtn('reveal', 'Open session', () => openSession(s.id)),
      ),
      body,
    );
    grid.append(cell);
    mountTerm(s.id, body);
  }
}

// ------------------------------------------------------------------ project page

function openProject(id) {
  S.projectId = id;
  S.activeId = null;
  showView('project');
  renderProjectPage(true);
  if (S.panelOpen) renderPanel();
}

async function renderProjectPage(full) {
  const p = project(S.projectId);
  const root = $('#view-project');
  if (!p) return goHome('');
  if (!full && root.querySelector('textarea:focus, input:focus, select:focus')) return;
  const sessions = S.state.sessions.filter((s) => s.projectId === p.id).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  const agentSel = h('select', {}, h('option', { value: '' }, 'Default'), S.state.agents.map((a) => h('option', { value: a.id }, a.label)));
  agentSel.value = p.defaultAgent || '';
  agentSel.addEventListener('change', () => api('PATCH', `/api/projects/${p.id}`, { defaultAgent: agentSel.value || null }).catch(fail));
  const setup = h('textarea', { class: 'input', style: { width: '100%', minHeight: '60px', fontFamily: 'var(--mono)', fontSize: '12px' }, placeholder: 'e.g. npm install' }, p.setupScript || '');
  const wtBox = h('div', {}, h('div', { class: 'list-empty' }, p.isGit ? 'Loading…' : 'Not a git repository. Sessions run in the folder itself.'));

  const section = (title, action, ...body) => h('section', { class: 'section' }, h('div', { class: 'section-head' }, h('h3', {}, title), h('span', { class: 'spacer' }), action), ...body);
  put(
    root,
    h(
      'div',
      { class: 'page' },
      h(
        'div',
        { class: 'page-head' },
        h('div', { style: { flex: 1, minWidth: 0 } }, h('h1', {}, p.name), h('div', { class: 'path' }, shortPath(p.path))),
        iconBtn('reveal', 'Open in ' + (S.state.settings.terminalApp || 'Terminal'), () => openIn(S.state.settings.terminalApp, p.path)),
        iconBtn('folder', 'Reveal in Finder', () => host.reveal(p.path)),
        iconBtn('more', 'More', (e) => projectMenu(e, p)),
        h('button', { class: 'btn primary', style: { marginLeft: '6px' }, onclick: () => goHome(p.id) }, 'New session'),
      ),
      section(
        'Sessions',
        null,
        sessions.length
          ? h(
              'table',
              { class: 'table' },
              h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Status'), h('th', {}, 'Agent'), h('th', {}, 'Branch'), h('th', { style: { textAlign: 'right' } }, 'Updated')),
              sessions.map((s) =>
                h(
                  'tr',
                  { class: 'clickable', onclick: () => openSession(s.id), oncontextmenu: (e) => sessionMenu(e, s) },
                  h('td', {}, h('div', { class: 'cell-title' }, h('span', { class: 'dot ' + s.status }), s.title, s.archived ? h('span', { class: 'tag' }, 'Archived') : null)),
                  h('td', { class: 'status-text ' + s.status }, STATUS_TEXT[s.status]),
                  h('td', { style: { color: 'var(--text-2)' } }, agentLabel(s.agent)),
                  h('td', { class: 'mono', style: { color: 'var(--text-2)' } }, s.worktree ? s.worktree.branch : '—'),
                  h('td', { style: { color: 'var(--text-3)', textAlign: 'right' } }, timeAgo(s.lastActivityAt)),
                ),
              ),
            )
          : h('div', { class: 'list-empty' }, 'No sessions yet.'),
      ),
      section('Worktrees', p.isGit ? h('button', { class: 'btn small ghost', onclick: () => cleanupWorktrees(p) }, 'Clean up merged') : null, wtBox),
      section(
        'Settings',
        null,
        h(
          'div',
          {},
          h('div', { class: 'form-row' }, h('label', {}, 'Default agent'), agentSel),
          h(
            'div',
            { class: 'form-row', style: { alignItems: 'start', paddingTop: '10px' } },
            h('label', {}, 'Setup script', h('span', { class: 'desc' }, 'Runs in each new worktree before the agent starts')),
            h('div', {}, setup, h('button', { class: 'btn small', style: { marginTop: '8px' }, onclick: () => api('PATCH', `/api/projects/${p.id}`, { setupScript: setup.value }).then(() => toast('Saved'), fail) }, 'Save')),
          ),
        ),
      ),
    ),
  );
  if (p.isGit) loadWorktrees(p, wtBox);
}

async function loadWorktrees(p, box) {
  try {
    const list = await api('GET', `/api/projects/${p.id}/worktrees`);
    put(box, 
      h(
        'table',
        { class: 'table' },
        h('tr', {}, h('th', {}, 'Folder'), h('th', {}, 'Branch'), h('th', {}, 'State'), h('th', {}, 'Used by'), h('th', {})),
        list.map((w) =>
          h(
            'tr',
            {},
            w.isMain ? h('td', { title: w.path }, 'Main checkout') : h('td', { class: 'mono', title: w.path }, shortPath(w.path)),
            h('td', { class: 'mono' }, w.branch || (w.detached ? 'detached' : '—')),
            h(
              'td',
              {},
              w.merged ? h('span', { class: 'tag ok' }, 'Merged') : null,
              w.dirty ? h('span', { class: 'tag warn' }, `${w.dirty} uncommitted`) : null,
              w.prunable ? h('span', { class: 'tag warn' }, 'Missing') : null,
              !w.merged && !w.dirty && !w.prunable ? h('span', { class: 'hint' }, w.modified ? timeAgo(w.modified) : '') : null,
            ),
            h('td', {}, w.sessions.map((s) => h('button', { class: 'link', style: { marginRight: '10px' }, onclick: () => openSession(s.id) }, s.title))),
            h('td', { style: { textAlign: 'right' } }, w.isMain ? null : h('button', { class: 'btn small ghost', onclick: () => removeWorktree(p, w) }, 'Remove')),
          ),
        ),
      ),
    );
  } catch (e) {
    put(box, h('div', { class: 'hint' }, 'Could not list worktrees: ' + e.message));
  }
}

async function removeWorktree(p, w) {
  const delBranch = h('input', { type: 'checkbox', checked: w.merged });
  const force = h('input', { type: 'checkbox', checked: false });
  const ok = await confirmModal({
    title: 'Remove worktree?',
    message: `Deletes the folder ${shortPath(w.path)}.`,
    detail: w.dirty ? `It has ${w.dirty} uncommitted change(s), which will be lost if you force removal.` : 'It has no uncommitted changes.',
    extra: [h('label', { class: 'check' }, delBranch, `Also delete branch ${w.branch || ''}`), w.dirty ? h('label', { class: 'check' }, force, 'Force (discard uncommitted changes)') : null],
    confirm: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('POST', `/api/projects/${p.id}/worktrees/remove`, { path: w.path, deleteBranch: delBranch.checked, force: force.checked });
    toast('Worktree removed');
    renderProjectPage(true);
  } catch (e) {
    fail(e);
  }
}

async function cleanupWorktrees(p) {
  let list;
  try {
    list = await api('GET', `/api/projects/${p.id}/worktrees`);
  } catch (e) {
    return fail(e);
  }
  const stale = list.filter((w) => !w.isMain && (w.merged || w.prunable) && !w.dirty && !w.sessions.some((s) => s.running));
  if (!stale.length) return toast('No merged, clean worktrees to remove.');
  const ok = await confirmModal({
    title: `Remove ${stale.length} worktree(s)?`,
    message: 'These worktrees are merged (or missing), have no uncommitted changes and no running session:',
    extra: [h('ul', { class: 'mono', style: { margin: '6px 0', paddingLeft: '18px' } }, stale.map((w) => h('li', {}, `${w.branch || '?'} — ${shortPath(w.path)}`))), h('div', { class: 'hint' }, 'Their branches are deleted too.')],
    confirm: 'Remove all',
    danger: true,
  });
  if (!ok) return;
  let n = 0;
  for (const w of stale) {
    try {
      await api('POST', `/api/projects/${p.id}/worktrees/remove`, { path: w.path, deleteBranch: true });
      n++;
    } catch (e) {
      fail(e);
    }
  }
  toast(`Removed ${n} worktree(s).`);
  renderProjectPage(true);
}

// ------------------------------------------------------------------ side panel

function togglePanel() {
  S.panelOpen = !S.panelOpen;
  save('panel', S.panelOpen ? '1' : '0');
  showView(S.view);
  if (S.view === 'session') renderToolbar();
  if (S.panelOpen) renderPanel();
  setTimeout(() => terms.forEach((t) => safeFit(t)), 50);
}

function panelCwd() {
  if (S.view === 'session') {
    const s = session(S.activeId);
    return s ? s.cwd : null;
  }
  if (S.view === 'project') {
    const p = project(S.projectId);
    return p ? p.path : null;
  }
  return null;
}

let panelSeq = 0;
async function renderPanel() {
  if (!S.panelOpen) return;
  document.querySelectorAll('.panel-tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.panelTab));
  const body = $('#panel-body');
  const cwd = panelCwd();
  const seq = ++panelSeq;
  if (!cwd) return put(body, h('div', { class: 'panel-empty' }, 'Open a session to see its changes and files.'));
  try {
    let content;
    if (S.panelTab === 'git') content = await gitPane(cwd);
    else if (S.panelTab === 'files') content = filesPane(cwd);
    else if (S.panelTab === 'task') content = await taskPane(cwd);
    else content = infoPane();
    if (seq === panelSeq && content) put(body, content); // null: nothing changed
  } catch (e) {
    if (seq === panelSeq) put(body, h('div', { class: 'panel-empty' }, e.message));
  }
}

// ---------------------------------------------------------------- task pane
// The notes and journal every agent in this folder shares (.roost/).

async function taskPane(cwd) {
  const read = (rel) => api('GET', '/api/files/read?' + q({ cwd, rel })).then((r) => r.content || '').catch(() => null);
  const [task, journal] = await Promise.all([read('.roost/task.md'), read('.roost/journal.md')]);
  const s = session(S.activeId);
  const subs = s ? S.state.sessions.filter((c) => c.parentId === s.id && c.subtask) : [];
  const parent = s && s.subtask && s.parentId ? session(s.parentId) : null;
  const sig = [cwd, task, journal, JSON.stringify(subs.map((c) => [c.id, c.status, c.title, c.mergedAt])), parent && parent.title, s && s.status].join('\u0000');
  if (sig === S.taskSig && $('#panel-body .task-pane')) return null; // unchanged: keep the scroll position
  S.taskSig = sig;
  if (task === null) {
    return h('div', { class: 'panel-empty' }, 'No shared task notes in this folder yet. Agent sessions create them in .roost/ when they start.');
  }
  // Newest turn first.
  const entries = (journal || '').split(/\n(?=## )/).slice(1).reverse();
  return h(
    'div',
    { class: 'task-pane' },
    h(
      'div',
      { class: 'pane-section' },
      h('div', { class: 'section-row' }, h('h4', {}, 'Shared notes'), h('button', { class: 'link', title: 'Reveal .roost in Finder', onclick: () => host.reveal(cwd + '/.roost/task.md') }, 'Reveal')),
      h('div', { class: 'md' }, mdLite(task)),
    ),
    s && s.kind === 'agent' ? subtasksSection(s, subs, parent) : null,
    h(
      'div',
      { class: 'pane-section' },
      h('h4', {}, entries.length ? `Journal · ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}` : 'Journal'),
      entries.length ? entries.map((e) => h('div', { class: 'md journal-entry' }, mdLite(e))) : h('div', { class: 'hint' }, 'Each finished agent turn is added here.'),
    ),
  );
}

/** Subtasks of this task (or, in a subtask, the task it belongs to). */
function subtasksSection(s, subs, parent) {
  if (parent) {
    return h(
      'div',
      { class: 'pane-section' },
      h('h4', {}, 'Part of'),
      h('div', { class: 'file-row', onclick: () => openSession(parent.id) }, h('span', { class: 'dot ' + parent.status }), h('span', { class: 'grow' }, parent.title), h('span', { class: 'hint' }, agentLabel(parent.agent))),
      s.mergedAt
        ? h('div', { class: 'hint' }, 'Merged into the main task.')
        : h('div', { class: 'sub-actions' }, h('button', { class: 'btn small', disabled: s.status === 'working' || !s.worktree, onclick: () => mergeSubtask(s) }, 'Merge into main task')),
    );
  }
  return h(
    'div',
    { class: 'pane-section' },
    h('div', { class: 'section-row' }, h('h4', {}, subs.length ? `Subtasks · ${subs.length}` : 'Subtasks'), s.worktreeRemoved ? null : h('button', { class: 'link', onclick: () => subtaskDialog(s) }, 'New subtask')),
    subs.length
      ? subs.map((c) =>
          h(
            'div',
            { class: 'sub-row' },
            h('span', { class: 'dot ' + c.status }),
            h('div', { class: 'grow', onclick: () => openSession(c.id) }, h('div', { class: 'sub-title' }, c.title), h('div', { class: 'hint' }, `${agentLabel(c.agent)} · ${c.mergedAt ? 'Merged' : STATUS_TEXT[c.status] || c.status}${c.worktree ? ' · ' + c.worktree.branch : ''}`)),
            c.mergedAt || !c.worktree ? null : h('button', { class: 'btn small', disabled: c.status === 'working', title: c.status === 'working' ? 'Still working' : 'Commit its changes and merge them into this task', onclick: () => mergeSubtask(c) }, 'Merge'),
          ),
        )
      : h('div', { class: 'hint' }, 'Hand part of this task to another agent. It works in its own branch at the same time, and you merge its work back when it’s done.'),
  );
}

function subtaskDialog(s) {
  const agents = S.state.agents.filter((a) => a.id !== 'shell' && a.installed);
  const sel = h('select', { class: 'input' }, agents.map((a) => h('option', { value: a.id, selected: a.id === s.agent }, a.label)));
  const goal = h('textarea', { class: 'input', rows: 4, style: { width: '100%' }, placeholder: 'What should this subtask do?' });
  const commit = h('input', { type: 'checkbox', checked: true });
  const commitRow = h('label', { class: 'check-row', style: { display: 'none' } }, commit, h('span', {}, ''));
  const p = project(s.projectId);
  const isolated = !!(p && p.isGit);
  const m = openModal({
    title: 'New subtask',
    body: h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h('p', {}, isolated ? `Runs alongside “${s.title}” in its own worktree and branch, started from ${s.worktree ? s.worktree.branch : 'the current branch'}. It can read this task’s notes; you merge its work back when it’s done.` : `Runs alongside “${s.title}”. This project isn’t a git repository, so the subtask can’t get its own branch and works in a separate folder.`),
      h('label', { class: 'field-row' }, h('span', {}, 'Agent'), sel),
      goal,
      commitRow,
    ),
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: go }, 'Start subtask')],
  });
  // A new branch only has what is committed: offer to commit this task's current changes first.
  if (isolated) {
    api('GET', '/api/git/status?' + q({ cwd: s.cwd }))
      .then((st) => {
        const n = (st.files || []).length;
        if (!n) return;
        commitRow.lastChild.textContent = `Commit this task’s ${n} uncommitted change${n === 1 ? '' : 's'} first, so the subtask starts from them`;
        commitRow.style.display = '';
      })
      .catch(() => {});
  }
  goal.addEventListener('keydown', (ev) => ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && go());
  setTimeout(() => goal.focus(), 20);
  let sent = false;
  async function go() {
    if (sent) return;
    if (!goal.value.trim()) return goal.focus();
    sent = true;
    try {
      const n = await api('POST', '/api/sessions', { agent: sel.value, goal: goal.value, parentId: s.id, commitParent: commitRow.style.display !== 'none' && commit.checked });
      m.close();
      ensureInState(n);
      toast(`Started subtask “${n.title}” with ${agentLabel(n.agent)}`);
      S.taskSig = null;
      renderPanel();
    } catch (err) {
      sent = false;
      fail(err);
    }
  }
}

async function mergeSubtask(c) {
  const parent = session(c.parentId);
  const ok = await confirmModal({
    title: 'Merge subtask?',
    message: `“${c.title}” will be merged into ${parent ? '“' + parent.title + '”' : 'the main task'}.`,
    detail: `Any uncommitted changes in the subtask are committed on ${c.worktree.branch} first, then that branch is merged into ${parent && parent.worktree ? parent.worktree.branch : 'the main task’s branch'}. If the changes conflict, nothing is merged.`,
    confirm: 'Merge',
  });
  if (!ok) return;
  try {
    const r = await api('POST', `/api/sessions/${c.id}/merge`, {});
    toast(`Merged ${r.commits} commit${r.commits === 1 ? '' : 's'} from ${r.branch}`);
    const cur = session(c.id);
    if (cur) cur.mergedAt = Date.now(); // the state update may arrive after this redraw
    S.taskSig = null;
    renderPanel();
  } catch (err) {
    fail(err);
  }
}

/** Minimal Markdown to DOM (no HTML is interpreted): headings, quotes, lists, checkboxes, code, bold. */
function mdLite(text) {
  const out = [];
  const inline = (line) => line.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((part) => (/^\*\*.+\*\*$/.test(part) ? h('strong', {}, part.slice(2, -2)) : /^`.+`$/.test(part) ? h('code', {}, part.slice(1, -1)) : part));
  let code = null;
  let quote = null;
  let para = null; // consecutive plain lines form one paragraph
  let comment = false;
  for (const line of String(text).split('\n')) {
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    if (line.trim().startsWith('<!--')) {
      comment = !line.includes('-->');
      continue;
    }
    if (line.startsWith('```') || line.startsWith('>')) para = null;
    if (line.startsWith('```')) {
      if (code) {
        out.push(h('pre', { class: 'md-code' }, code.join('\n')));
        code = null;
      } else code = [];
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    if (line.startsWith('>')) {
      if (!quote) out.push((quote = h('div', { class: 'md-quote' })));
      quote.append(...inline(line.replace(/^> ?/, '')), document.createElement('br'));
      continue;
    }
    quote = null;
    if (para && line.trim() && !/^(#{1,3} |\s*[-*] )/.test(line)) {
      para.append(' ', ...inline(line.trim()));
      continue;
    }
    para = null;
    let m;
    if ((m = /^(#{1,3}) (.*)/.exec(line))) out.push(h('div', { class: 'md-h' + m[1].length }, ...inline(m[2])));
    else if ((m = /^\s*- \[( |x)\] ?(.*)/i.exec(line))) out.push(h('div', { class: 'md-li md-check' + (m[1].trim() ? ' done' : '') }, h('span', { class: 'box' }, m[1].trim() ? '✓' : ''), ...inline(m[2])));
    else if ((m = /^\s*[-*] (.*)/.exec(line))) out.push(h('div', { class: 'md-li' }, ...inline(m[1])));
    else if (line.trim()) out.push((para = h('div', { class: 'md-p' }, ...inline(line))));
  }
  if (code) out.push(h('pre', { class: 'md-code' }, code.join('\n')));
  return out;
}

async function gitPane(cwd) {
  const st = await api('GET', '/api/git/status?' + q({ cwd }));
  if (!st.repo) return h('div', { class: 'panel-empty' }, 'Not a git repository.');
  const log = await api('GET', '/api/git/log?' + q({ cwd }));
  const diffBox = h('div');
  const msg = h('textarea', { class: 'input', placeholder: 'Commit message', rows: 2 });
  const files = st.files.map((f) => {
    const el = h(
      'div',
      { class: 'file-row' + (S.panelFile === f.path ? ' active' : ''), title: f.label + ': ' + f.path, onclick: () => showDiff(f, el) },
      h('span', { class: 'code ' + f.code }, f.code === '?' ? 'U' : f.code),
      h('span', { class: 'name' }, f.path),
    );
    if (S.panelFile === f.path) setTimeout(() => showDiff(f, el), 0);
    return el;
  });
  async function showDiff(f, el) {
    S.panelFile = f.path;
    files.forEach((x) => x.classList.toggle('active', x === el));
    put(diffBox, h('div', { class: 'hint', style: { marginTop: '8px' } }, 'Loading diff…'));
    try {
      const d = await api('GET', '/api/git/diff?' + q({ cwd, file: f.path, untracked: f.untracked ? '1' : '0' }));
      put(diffBox, d.tooLarge ? h('div', { class: 'hint' }, 'File too large to show.') : renderDiff(d.diff, f.path));
    } catch (e) {
      put(diffBox, h('div', { class: 'hint' }, e.message));
    }
  }
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'pane-section' },
      h(
        'div',
        { class: 'branch-line' },
        h('span', { class: 'branch' }, icon('branch', 'sm'), st.branch || 'HEAD'),
        st.ahead ? h('span', { class: 'hint', title: 'Commits ahead of upstream' }, `↑${st.ahead}`) : null,
        st.behind ? h('span', { class: 'hint', title: 'Commits behind upstream' }, `↓${st.behind}`) : null,
        h('span', { class: 'spacer' }),
        st.insertions ? h('span', { class: 'stat-add' }, '+' + st.insertions) : null,
        st.deletions ? h('span', { class: 'stat-del' }, '−' + st.deletions) : null,
      ),
    ),
    h('div', { class: 'pane-section' }, h('h4', {}, st.files.length ? `${st.files.length} changed file${st.files.length === 1 ? '' : 's'}` : 'Changes'), st.files.length ? files : h('div', { class: 'hint' }, 'No changes'), diffBox),
    st.files.length
      ? h(
          'div',
          { class: 'pane-section commit-box' },
          msg,
          h(
            'button',
            {
              class: 'btn primary small',
              onclick: async () => {
                try {
                  await api('POST', '/api/git/commit', { cwd, message: msg.value });
                  S.panelFile = null;
                  toast('Committed');
                  renderPanel();
                } catch (e) {
                  fail(e);
                }
              },
            },
            'Commit',
          ),
        )
      : null,
    h('div', { class: 'pane-section' }, h('h4', {}, 'History'), log.length ? log.map((c) => h('div', { class: 'log-row', title: `${c.author} · ${new Date(c.time).toLocaleString()}` }, h('span', { class: 'h' }, c.hash), h('span', { class: 's' }, c.subject), h('span', {}, shortAgo(c.time)))) : h('div', { class: 'hint' }, 'No commits yet')),
  );
}

function renderDiff(text, file) {
  if (!text.trim()) return h('div', { class: 'hint', style: { marginTop: '8px' } }, 'No text changes (binary or mode change)');
  const lines = text.split('\n');
  return h(
    'div',
    { class: 'diff' },
    lines.map((l) => {
      let cls = '';
      if (l.startsWith('@@')) cls = 'hunk';
      else if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ') || l.startsWith('new file') || l.startsWith('deleted file')) cls = 'meta';
      else if (l.startsWith('+')) cls = 'add';
      else if (l.startsWith('-')) cls = 'del';
      return h('div', { class: cls }, l || ' ');
    }),
  );
}

function filesPane(cwd) {
  const root = h('div', { class: 'tree' });
  const load = async (rel, container, depth) => {
    try {
      const entries = await api('GET', '/api/files/list?' + q({ cwd, rel }));
      put(container, 
        entries.map((e) => {
          const kids = h('div');
          let open = false;
          const item = h(
            'div',
            {
              class: 'tree-item',
              style: { paddingLeft: 6 + depth * 14 + 'px' },
              onclick: () => {
                if (!e.dir) return openFile(cwd, e.rel);
                open = !open;
                item.querySelector('.ico').replaceWith(icon(open ? 'chevron' : 'chevronRight', 'sm ico'));
                if (open) load(e.rel, kids, depth + 1);
                else put(kids, );
              },
            },
            e.dir ? icon('chevronRight', 'sm ico') : h('span', { class: 'ico', style: { width: '14px' } }),
            e.dir ? icon('folder', 'sm') : icon('file', 'sm'),
            h('span', {}, e.name),
          );
          return [item, kids];
        }),
      );
    } catch (err) {
      put(container, h('div', { class: 'hint' }, err.message));
    }
  };
  load('.', root, 0);
  return h('div', {}, h('div', { class: 'pane-section', style: { paddingBottom: '6px', borderBottom: 0 } }, h('h4', { title: cwd, style: { margin: 0 } }, shortPath(cwd))), root);
}

async function openFile(cwd, rel) {
  try {
    const f = await api('GET', '/api/files/read?' + q({ cwd, rel }));
    let body;
    if (f.tooLarge) body = h('div', { class: 'hint' }, `File is too large to preview (${Math.round(f.size / 1024)} KB).`);
    else if (f.binary) body = h('div', { class: 'hint' }, 'Binary file.');
    else {
      const lines = f.content.split('\n');
      body = h('div', { class: 'viewer' }, lines.map((l, i) => [h('span', { class: 'ln' }, i + 1), l, '\n']));
    }
    const m = openModal({
      title: rel,
      body,
      wide: true,
      footer: [h('button', { class: 'btn ghost', onclick: () => host.openPath(cwd + '/' + rel) }, 'Open in default app'), h('button', { class: 'btn', onclick: () => m.close() }, 'Close')],
    });
  } catch (e) {
    fail(e);
  }
}

function infoPane() {
  if (S.view === 'project') {
    const p = project(S.projectId);
    return h('div', { class: 'pane-section' }, h('div', { class: 'kv' }, kv('Project', p.name), kv('Folder', shortPath(p.path)), kv('Git', p.isGit ? 'Yes' : 'No'), kv('Added', new Date(p.addedAt).toLocaleString())));
  }
  const s = session(S.activeId);
  if (!s) return h('div');
  const parent = s.parentId ? session(s.parentId) : null;
  const children = S.state.sessions.filter((x) => x.parentId === s.id);
  // A hand-off's first message: Roost's summary of where things stood, then the instruction.
  const handoff = /^\[Roost (hand-off|subtask)\]\n([\s\S]*?)\n\[End of \1\]\s*([\s\S]*)$/.exec(s.goal || '');
  const goal = handoff ? handoff[3].trim() : s.goal;
  const brief = handoff ? handoff[2].trim() : null;
  const briefTitle = handoff && handoff[1] === 'subtask' ? 'Subtask briefing' : 'Hand-off summary';
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'pane-section' },
      h(
        'div',
        { class: 'kv' },
        kv('Status', STATUS_TEXT[s.status]),
        kv('Agent', agentLabel(s.agent)),
        kv('Folder', shortPath(s.cwd)),
        s.worktree ? kv('Branch', s.worktree.branch) : null,
        s.worktree ? kv('Based on', s.worktree.base || '—') : null,
        kv('Created', new Date(s.createdAt).toLocaleString()),
        kv('Updated', new Date(s.lastActivityAt).toLocaleString()),
        kv('Session ID', s.id),
        s.agentSessionId ? kv('Conversation', s.agentSessionId) : null,
        parent ? kv('Parent', parent.title) : null,
        s.previousId && session(s.previousId) ? kv('Continued from', h('button', { class: 'link', onclick: () => openSession(s.previousId) }, `${agentLabel(session(s.previousId).agent)} session`)) : null,
        s.continuedIn && session(s.continuedIn) ? kv('Continued in', h('button', { class: 'link', onclick: () => openSession(s.continuedIn) }, `${agentLabel(session(s.continuedIn).agent)} session`)) : null,
      ),
    ),
    goal ? h('div', { class: 'pane-section' }, h('h4', {}, 'Goal'), h('div', { style: { whiteSpace: 'pre-wrap', userSelect: 'text' } }, goal)) : null,
    brief ? h('div', { class: 'pane-section' }, h('h4', {}, briefTitle), h('div', { class: 'hint', style: { whiteSpace: 'pre-wrap', userSelect: 'text' } }, brief)) : null,
    s.lastPrompt && s.lastPrompt !== s.goal && s.lastPrompt !== goal ? h('div', { class: 'pane-section' }, h('h4', {}, 'Last prompt'), h('div', { style: { whiteSpace: 'pre-wrap', userSelect: 'text' } }, s.lastPrompt)) : null,
    children.length ? h('div', { class: 'pane-section' }, h('h4', {}, 'Linked'), children.map((c) => h('div', { class: 'file-row', onclick: () => openSession(c.id) }, h('span', { class: 'dot ' + c.status }), h('span', {}, c.title)))) : null,
    h(
      'div',
      { class: 'pane-section' },
      h('h4', {}, 'Command line'),
      h('div', { class: 'code-line' }, `roost session message ${s.id} "…"`),
      h('div', { class: 'code-line' }, `roost session output ${s.id}`),
    ),
  );
}

const kv = (k, v) => [h('div', { class: 'k' }, k), h('div', { class: 'v' }, v)];

document.querySelectorAll('.panel-tabs .tab').forEach((b) =>
  b.addEventListener('click', () => {
    S.panelTab = b.dataset.tab;
    save('panelTab', S.panelTab);
    S.taskSig = null;
    renderPanel();
  }),
);
$('#panel-refresh').addEventListener('click', renderPanel);
// The periodic refresh skips a hidden window; catch up when it is seen again.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.panelOpen && S.view === 'session' && (S.panelTab === 'git' || S.panelTab === 'task')) renderPanel();
});
setInterval(() => {
  if (S.panelOpen && (S.panelTab === 'git' || S.panelTab === 'task') && S.view === 'session' && !document.hidden && !$('#panel-body textarea:focus')) renderPanel();
}, 8000);

// ------------------------------------------------------------------ modals

function openModal({ title, body, footer, wide, onClose }) {
  const root = $('#modal-root');
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    if (onClose) onClose();
    if (S.view === 'session' && !$('#modal-root').children.length) focusTerm(S.activeId);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  const backdrop = h(
    'div',
    { class: 'modal-backdrop', onmousedown: (e) => e.target === backdrop && close() },
    h('div', { class: 'modal' + (wide ? ' wide' : '') }, title ? h('div', { class: 'modal-head' }, h('h3', {}, title)) : null, h('div', { class: 'modal-body' }, body), footer ? h('div', { class: 'modal-foot' }, footer) : null),
  );
  root.append(backdrop);
  document.addEventListener('keydown', onKey, true);
  return { close, el: backdrop };
}

function confirmModal({ title, message, detail, extra, confirm = 'OK', danger }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      m.close();
      resolve(v);
    };
    const m = openModal({
      title,
      body: h('div', {}, h('p', {}, message), detail ? h('p', { class: 'hint' }, detail) : null, extra ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' } }, extra) : null),
      footer: [h('button', { class: 'btn', onclick: () => finish(false) }, 'Cancel'), h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => finish(true) }, confirm)],
      onClose: () => !done && ((done = true), resolve(false)),
    });
  });
}

// ------------------------------------------------------------------ command palette

function openPalette() {
  if ($('.palette')) return;
  const input = h('input', { placeholder: 'Search sessions, projects, actions', spellcheck: 'false' });
  const listEl = h('div', { class: 'palette-list' });
  const actions = [
    { group: 'Actions', icon: 'plus', label: 'New session', hint: '⌘N', run: () => goHome() },
    { group: 'Actions', icon: 'folder', label: 'Add project', hint: '⌘O', run: addProject },
    { group: 'Actions', icon: 'grid', label: 'All terminals', hint: '⌘G', run: openGrid },
    { group: 'Actions', icon: 'map', label: 'Chat map', hint: '⌘J', run: openMap },
    { group: 'Actions', icon: 'panel', label: 'Toggle side panel', hint: '⌘B', run: togglePanel },
    { group: 'Actions', icon: 'download', label: 'Import from Claude Code', run: openImport },
    { group: 'Actions', icon: 'settings', label: 'Settings', hint: '⌘,', run: openSettings },
  ];
  const items = () => [
    ...S.state.sessions
      .filter((s) => !s.archived)
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
      .map((s) => ({ group: 'Sessions', label: s.title, hint: project(s.projectId) ? project(s.projectId).name : STATUS_TEXT[s.status], status: s.status, run: () => openSession(s.id), hay: s.id + ' ' + (s.lastPrompt || '') + ' ' + agentLabel(s.agent) })),
    ...S.state.projects.map((p) => ({ group: 'Projects', icon: 'folder', label: p.name, hint: shortPath(p.path), run: () => openProject(p.id) })),
    ...actions,
    ...S.state.sessions.filter((s) => s.archived).map((s) => ({ group: 'Archived', status: s.status, label: s.title, hint: s.id, run: () => openSession(s.id) })),
  ];
  let sel = 0;
  let shown = [];
  const render = () => {
    const f = input.value.trim().toLowerCase();
    shown = items()
      .filter((it) => !f || fuzzy(f, (it.label + ' ' + (it.hint || '') + ' ' + (it.hay || '')).toLowerCase()))
      .slice(0, 60);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    const out = [];
    let lastGroup = null;
    shown.forEach((it, i) => {
      if (it.group !== lastGroup) out.push(h('div', { class: 'palette-group' }, (lastGroup = it.group)));
      out.push(
        h(
          'div',
          { class: 'palette-item' + (i === sel ? ' sel' : ''), onmousemove: () => sel !== i && ((sel = i), render()), onclick: () => pick(i) },
          it.status ? h('span', { style: { width: '16px', display: 'grid', placeItems: 'center' } }, h('span', { class: 'dot ' + it.status })) : icon(it.icon || 'file'),
          h('span', { class: 'pi-label' }, it.label),
          it.hint ? h('span', { class: 'pi-sub' }, it.hint) : null,
        ),
      );
    });
    put(listEl, out.length ? out : h('div', { class: 'list-empty' }, 'No results'));
    const el = listEl.querySelector('.palette-item.sel');
    if (el) el.scrollIntoView({ block: 'nearest' });
  };
  const pick = (i) => {
    const it = shown[i];
    m.close();
    if (it) it.run();
  };
  const m = openModal({ body: h('div', { class: 'palette' }, h('div', { class: 'palette-input' }, icon('search'), input), listEl) });
  m.el.querySelector('.modal-body').style.padding = '0';
  input.addEventListener('input', () => ((sel = 0), render()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') (e.preventDefault(), (sel = Math.min(sel + 1, shown.length - 1)), render());
    else if (e.key === 'ArrowUp') (e.preventDefault(), (sel = Math.max(sel - 1, 0)), render());
    else if (e.key === 'Enter') (e.preventDefault(), pick(sel));
  });
  render();
  setTimeout(() => input.focus(), 10);
}

function fuzzy(needle, hay) {
  let i = 0;
  for (const ch of hay) if (ch === needle[i]) i++;
  return i === needle.length || hay.includes(needle);
}

// ------------------------------------------------------------------ settings

function openSettings() {
  const st = { ...S.state.settings };
  const agentSel = h('select', {});
  fillAgentSelect(agentSel, st.defaultAgent);
  const useWt = h('input', { type: 'checkbox', checked: st.useWorktreeByDefault });
  const wtRoot = h('input', { class: 'input', value: st.worktreeRoot, style: { width: '100%' } });
  const notif = h('input', { type: 'checkbox', checked: st.notifications });
  const sound = h('input', { type: 'checkbox', checked: st.notificationSound });
  const editor = h('input', { class: 'input', value: st.editor, placeholder: 'Visual Studio Code', style: { width: '100%' } });
  const termApp = h('input', { class: 'input', value: st.terminalApp, placeholder: 'Terminal', style: { width: '100%' } });
  const font = h('input', { class: 'input', type: 'number', min: 9, max: 24, value: st.fontSize, style: { width: '80px' } });

  const agents = h(
    'div',
    {},
    S.state.agents
      .filter((a) => a.id !== 'shell')
      .map((a) =>
        h(
          'div',
          { class: 'agent-row' },
          h('span', { class: 'dot ' + (a.installed ? 'idle' : 'stopped') }),
          h('strong', {}, a.label),
          a.installed ? h('code', { title: a.path }, shortPath(a.path)) : a.install ? h('code', { title: a.install }, a.install) : h('span', { class: 'hint' }, 'Not installed'),
          !a.installed && a.install ? h('button', { class: 'btn small ghost', onclick: () => (navigator.clipboard.writeText(a.install), toast('Copied install command')) }, 'Copy') : h('span'),
        ),
      ),
  );
  const group = (title, ...rows) => h('div', { class: 'form-group' }, h('div', { class: 'form-group-title' }, title), ...rows);
  const row = (label, desc, control) => h('div', { class: 'form-row' }, h('label', {}, label, desc ? h('span', { class: 'desc' }, desc) : null), control);

  const m = openModal({
    title: 'Settings',
    wide: false,
    body: h(
      'div',
      {},
      group(
        'Sessions',
        row('Default agent', null, agentSel),
        row('Use worktrees', 'New project sessions get their own branch', h('label', { class: 'check' }, useWt, 'On by default')),
        row('Worktree folder', null, h('div', { style: { display: 'flex', gap: '6px' } }, wtRoot, h('button', { class: 'btn', onclick: async () => { const d = await host.pickFolder(); if (d) wtRoot.value = d; } }, 'Choose'))),
      ),
      group('Notifications', row('Desktop notifications', 'When a session finishes or needs input', h('label', { class: 'check' }, notif, 'Enabled')), row('Sound', null, h('label', { class: 'check' }, sound, 'Play sound'))),
      group('Apps', row('Editor', null, editor), row('Terminal', null, termApp), row('Terminal font size', null, font)),
      h('div', { class: 'form-group' }, h('div', { class: 'form-group-title', style: { display: 'flex', alignItems: 'center' } }, 'Coding agents', h('span', { class: 'spacer' }), h('button', { class: 'btn small ghost', onclick: () => api('GET', '/api/agents').then(() => { m.close(); openSettings(); }, fail) }, 'Refresh')), agents),
      group(
        'Advanced',
        row('Command line tool', 'Installs `roost` to ~/.local/bin', h('div', {}, h('button', { class: 'btn small', onclick: async () => { const r = await host.installCli(); toast(r.message, r.ok ? 'info' : 'error', 9000); } }, 'Install'))),
        row('Claude Code history', null, h('div', {}, h('button', { class: 'btn small', onclick: openImport }, 'Import…'))),
        row('Background service', 'Restarting stops running sessions', h('div', {}, h('button', { class: 'btn small danger', onclick: restartDaemon }, 'Restart…'))),
      ),
      h('p', { class: 'hint', style: { margin: 0 } }, `Roost ${S.state.version} · ${shortPath(S.state.home)}`),
    ),
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'btn primary',
          onclick: async () => {
            try {
              await api('PATCH', '/api/settings', {
                defaultAgent: agentSel.value,
                useWorktreeByDefault: useWt.checked,
                worktreeRoot: wtRoot.value.trim() || st.worktreeRoot,
                notifications: notif.checked,
                notificationSound: sound.checked,
                editor: editor.value.trim() || 'Visual Studio Code',
                terminalApp: termApp.value.trim() || 'Terminal',
                fontSize: Math.min(24, Math.max(9, +font.value || 13)),
              });
              m.close();
              toast('Settings saved');
            } catch (e) {
              fail(e);
            }
          },
        },
        'Save',
      ),
    ],
  });
}

async function restartDaemon() {
  const running = S.state.sessions.filter((s) => LIVE.has(s.status)).length;
  const ok = await confirmModal({
    title: 'Restart the background service?',
    message: running ? `${running} running session(s) will be stopped. You can resume them afterwards.` : 'No sessions are running.',
    confirm: 'Restart',
    danger: running > 0,
  });
  if (!ok) return;
  for (const id of [...terms.keys()]) disposeTerm(id);
  S.daemon = await host.restartDaemon();
  if (S.ws) S.ws.close();
}

// ------------------------------------------------------------------ import

async function openImport() {
  let list;
  const loading = openModal({ title: 'Import from Claude Code', body: h('div', { class: 'hint' }, 'Loading…') });
  try {
    list = await api('GET', '/api/import/claude?days=30');
  } catch (e) {
    loading.close();
    return fail(e);
  }
  loading.close();
  const checks = new Map();
  const addProjects = h('input', { type: 'checkbox', checked: true });
  const body = list.length
    ? h(
        'div',
        {},
        h('p', { class: 'hint' }, 'Conversations from the last 30 days. Each one resumes in Roost; nothing in Claude Code changes.'),
        list.map((c) => {
          const cb = h('input', { type: 'checkbox', checked: !c.imported, disabled: c.imported });
          checks.set(c.sessionId, cb);
          return h(
            'label',
            { class: 'import-row' },
            cb,
            h('div', { style: { minWidth: 0 } }, h('div', { class: 't' }, c.title), h('div', { class: 's' }, shortPath(c.cwd) + (c.branch ? ` · ${c.branch}` : ''))),
            h('div', { class: 'hint', style: { textAlign: 'right' } }, c.imported ? 'Imported' : timeAgo(c.updatedAt)),
          );
        }),
      )
    : h('div', { class: 'hint' }, 'No conversations from the last 30 days.');
  const m = openModal({
    title: 'Import from Claude Code',
    body,
    wide: true,
    footer: [
      list.length ? h('label', { class: 'check', style: { marginRight: 'auto' } }, addProjects, 'Add folders as projects') : null,
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      list.length
        ? h(
            'button',
            {
              class: 'btn primary',
              onclick: async () => {
                const ids = [...checks].filter(([, cb]) => cb.checked && !cb.disabled).map(([id]) => id);
                if (!ids.length) return m.close();
                try {
                  const r = await api('POST', '/api/import/claude', { sessionIds: ids, addProjects: addProjects.checked });
                  toast(`Imported ${r.imported} conversation(s).`);
                  m.close();
                } catch (e) {
                  fail(e);
                }
              },
            },
            'Import',
          )
        : null,
    ],
  });
}

// ------------------------------------------------------------------ keyboard

function isAppShortcut(e) {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) return true;
  if (mod && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) return true;
  if (e.ctrlKey && e.shiftKey && (e.key === 'T' || e.key === 't')) return true;
  return false;
}

document.addEventListener(
  'keydown',
  (e) => {
    if (!isAppShortcut(e) || $('#modal-root').children.length) return;
    e.preventDefault();
    e.stopPropagation();
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod && /^[1-9]$/.test(e.key)) {
      const id = S.order[+e.key - 1];
      if (id) openSession(id);
    } else if (mod && e.altKey) {
      if (!S.order.length) return;
      const i = S.order.indexOf(S.activeId);
      const next = e.key === 'ArrowDown' ? (i + 1) % S.order.length : (i - 1 + S.order.length) % S.order.length;
      openSession(S.order[i < 0 ? 0 : next]);
    } else if (e.ctrlKey && e.shiftKey && S.activeId) {
      const s = session(S.activeId);
      if (s && LIVE.has(s.status)) linkedShell(s.parentId && s.linked ? s.parentId : s.id);
    }
  },
  true,
);

// ------------------------------------------------------------------ wiring

$('#btn-new').addEventListener('click', () => goHome());
$('#btn-palette').addEventListener('click', openPalette);
$('#btn-grid').addEventListener('click', openGrid);
$('#btn-settings').addEventListener('click', openSettings);
$('#btn-projects').addEventListener('click', (e) =>
  showMenu(e, [
    ...S.state.projects.map((p) => ({ label: p.name, action: () => openProject(p.id) })),
    S.state.projects.length ? '-' : null,
    { label: 'Add project…', action: addProject },
    { label: 'Import from Claude Code…', action: openImport },
  ]),
);
$('#sidebar-search').addEventListener('input', (e) => {
  S.filter = e.target.value;
  renderSidebar();
});
$('#grid-close').addEventListener('click', closeGrid);
$('#grid-filter').addEventListener('change', (e) => {
  S.gridFilter = e.target.value;
  renderGrid();
});

host.on('new-session', () => goHome());
host.on('add-project', addProject);
host.on('import', openImport);
host.on('palette', openPalette);
host.on('grid', openGrid);
host.on('toggle-panel', togglePanel);
host.on('open-settings', openSettings);
host.on('focus', (f) => {
  S.focused = f;
  if (f && S.view === 'session') {
    const s = session(S.activeId);
    if (s && s.unread) patchSession(s.id, { unread: false });
  }
});
host.on('deep-link', (url) => {
  const m = String(url).match(/^roost:\/\/session\/([0-9a-f]+)/i);
  if (m && session(m[1])) openSession(m[1]);
});

// keep relative times fresh
setInterval(() => {
  if (S.view === 'home') renderHomeLists();
  renderSidebar();
}, 30000);

boot();
