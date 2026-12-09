'use strict';
// Chat map: every chat as a node, with the links Roost knows about drawn as
// edges. Hand-offs (one agent continuing another's task) run left to right
// in a straight line; subtasks and linked shells branch off the chat they
// came from. Chats are grouped by project. Uses the globals of app.js.

const MAP = {
  W: 232, // node width
  H: 80, // node height
  COL: 300, // distance between columns
  ROW: 98, // distance between rows
  PAD: 28,
  HEAD: 44, // project header height
  BAND_GAP: 28,
};

const M = {
  zoom: +localStorage.getItem('roost.mapZoom') || 1,
  project: localStorage.getItem('roost.mapProject') || 'all',
  archived: localStorage.getItem('roost.mapArchived') === '1',
  selected: null,
  dragging: false,
  key: '',
  size: { w: 0, h: 0 },
};

function openMap() {
  if (S.view === 'map') return closeMap();
  showView('map');
  M.key = '';
  renderMap();
  setTimeout(() => $('#map-canvas').focus(), 20);
}

function closeMap() {
  if (S.activeId && session(S.activeId)) openSession(S.activeId);
  else goHome();
}

// ---------------------------------------------------------------- model

/** Which chats to show, how they link, and where each one goes. */
function mapModel() {
  const all = S.state.sessions;
  const byId = new Map(all.map((s) => [s.id, s]));
  const inProject = (s) => M.project === 'all' || (M.project === '__general' ? !s.projectId : s.projectId === M.project);
  const shown = new Set(all.filter((s) => inProject(s) && (M.archived || !s.archived)).map((s) => s.id));

  // Archived chats that are part of a visible chat's history stay on the map,
  // so a hand-off chain is never cut in half.
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of [...shown]) {
      const s = byId.get(id);
      for (const other of [s.previousId, s.continuedIn, s.subtask || s.linked ? s.parentId : null]) {
        const o = other && byId.get(other);
        if (o && !shown.has(o.id) && inProject(o) && !(o.linked && o.archived)) {
          shown.add(o.id);
          changed = true;
        }
      }
    }
  }

  const nodes = new Map();
  for (const id of shown) nodes.set(id, { s: byId.get(id), kids: [], via: null, from: null, x: 0, y: 0 });

  // Each chat hangs off one other: the chat it continues, else the one it
  // was started from. Cycles cannot form, but guard anyway.
  for (const n of nodes.values()) {
    const s = n.s;
    let from = null;
    let via = null;
    if (s.previousId && nodes.has(s.previousId)) (from = s.previousId), (via = 'handoff');
    else if (s.parentId && nodes.has(s.parentId)) (from = s.parentId), (via = s.linked ? 'shell' : s.subtask ? (s.mergedAt ? 'merged' : 'subtask') : 'child');
    if (from && !leadsTo(nodes, from, s.id)) {
      n.from = from;
      n.via = via;
      nodes.get(from).kids.push(n);
    }
  }
  const rank = { handoff: 0, subtask: 1, merged: 1, child: 2, shell: 3 };
  for (const n of nodes.values()) n.kids.sort((a, b) => rank[a.via] - rank[b.via] || (a.s.createdAt || 0) - (b.s.createdAt || 0));

  // Group the trees by project.
  const groups = new Map();
  for (const n of nodes.values()) {
    if (n.from) continue;
    const key = n.s.projectId && project(n.s.projectId) ? n.s.projectId : '__general';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }
  const order = [...groups.keys()].sort((a, b) => (a === '__general') - (b === '__general') || projectName(a).localeCompare(projectName(b)));

  // Tidy tree, left to right: leaves take the next free row; a chat sits
  // level with the chat that continues it, else centred on its branches.
  const bands = [];
  let top = MAP.PAD;
  let maxDepth = 0;
  for (const key of order) {
    const roots = groups.get(key).sort((a, b) => (a.s.createdAt || 0) - (b.s.createdAt || 0));
    let row = 0;
    const place = (n, depth) => {
      maxDepth = Math.max(maxDepth, depth);
      n.x = MAP.PAD + depth * MAP.COL;
      if (!n.kids.length) n.row = row++;
      else {
        for (const k of n.kids) place(k, depth + 1);
        const first = n.kids[0];
        n.row = first.via === 'handoff' ? first.row : (first.row + n.kids[n.kids.length - 1].row) / 2;
      }
    };
    for (const r of roots) {
      place(r, 0);
      row += 0.35; // a little air between separate tasks
    }
    const rowsTop = top + MAP.HEAD;
    const stack = [...roots];
    while (stack.length) {
      const n = stack.pop();
      n.y = rowsTop + n.row * MAP.ROW;
      stack.push(...n.kids);
    }
    const height = MAP.HEAD + Math.max(1, Math.ceil(row - 0.35)) * MAP.ROW - (MAP.ROW - MAP.H);
    bands.push({ key, top, height, count: countTree(roots) });
    top += height + MAP.BAND_GAP;
  }
  const w = MAP.PAD * 2 + maxDepth * MAP.COL + MAP.W;
  const h = top - MAP.BAND_GAP + MAP.PAD;
  return { nodes, bands, w: Math.max(w, 400), h: Math.max(h, 200) };
}

function leadsTo(nodes, from, target) {
  // Would hanging `target` off `from` close a loop?
  const seen = new Set();
  for (let id = from; id && !seen.has(id); ) {
    if (id === target) return true;
    seen.add(id);
    const s = nodes.get(id) && nodes.get(id).s;
    id = s ? (s.previousId && nodes.has(s.previousId) ? s.previousId : s.parentId) : null;
  }
  return false;
}

function countTree(roots) {
  let n = 0;
  const stack = [...roots];
  while (stack.length) {
    const x = stack.pop();
    n++;
    stack.push(...x.kids);
  }
  return n;
}

function projectName(key) {
  if (key === '__general') return 'No project';
  const p = project(key);
  return p ? p.name : 'No project';
}

// ---------------------------------------------------------------- render

function renderMap() {
  if (S.view !== 'map' || M.dragging) return;
  renderMapTools();
  const model = mapModel();
  const key = JSON.stringify([
    M.zoom,
    M.project,
    M.archived,
    M.selected,
    S.activeId,
    [...model.nodes.values()].map((n) => [n.s.id, n.s.title, n.s.status, n.s.archived, n.s.unread, n.s.mergedAt, n.s.lastPrompt, n.x, n.y, n.via]),
    S.state.projects.map((p) => p.id + p.name),
  ]);
  if (key === M.key) return;
  M.key = key;
  if (M.selected && !model.nodes.has(M.selected)) M.selected = null;
  M.size = { w: model.w, h: model.h };

  const canvas = $('#map-canvas');
  if (!model.nodes.size) {
    return put(
      canvas,
      h(
        'div',
        { class: 'map-empty' },
        h('div', { class: 'map-empty-title' }, M.archived || M.project === 'all' ? 'No chats yet' : 'No chats in this view'),
        h('div', { class: 'hint' }, 'Hand-offs, subtasks and linked shells appear here as connections between chats.'),
        h('button', { class: 'btn', onclick: () => goHome(M.project !== 'all' && M.project !== '__general' ? M.project : undefined) }, icon('plus'), 'New chat'),
      ),
    );
  }

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'map-edges');
  svg.setAttribute('width', model.w);
  svg.setAttribute('height', model.h);
  svg.innerHTML =
    '<defs><marker id="map-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
    '<path d="M0.5 0.5 7.5 4 0.5 7.5z" fill="context-stroke"/></marker></defs>';
  const inner = h('div', { class: 'map-inner', style: { width: model.w + 'px', height: model.h + 'px', transform: `scale(${M.zoom})` } });

  for (const b of model.bands) {
    const p = b.key === '__general' ? null : project(b.key);
    inner.append(
      h('div', { class: 'map-band', style: { top: b.top + 'px', height: b.height + 'px' } }),
      h(
        'div',
        { class: 'map-band-head', style: { top: b.top + 'px', left: MAP.PAD + 'px' } },
        icon('folder'),
        h('span', { class: 'map-band-name', title: p ? p.path : '', ondblclick: () => p && openProject(p.id) }, projectName(b.key)),
        h('span', { class: 'hint' }, `${b.count} chat${b.count === 1 ? '' : 's'}`),
        h('button', { class: 'map-add', title: 'New chat in ' + projectName(b.key), onclick: () => goHome(p ? p.id : '') }, icon('plus'), 'New chat'),
      ),
    );
  }

  for (const n of model.nodes.values()) {
    if (!n.from) continue;
    const a = model.nodes.get(n.from);
    const x1 = a.x + MAP.W;
    const y1 = a.y + MAP.H / 2;
    const x2 = n.x;
    const y2 = n.y + MAP.H / 2;
    const dx = Math.max(40, (x2 - x1) / 2);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M${x1} ${y1} C${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2 - 2} ${y2}`);
    path.setAttribute('class', 'edge ' + n.via + (a.s.archived && n.s.archived ? ' old' : ''));
    path.setAttribute('marker-end', 'url(#map-arrow)');
    svg.append(path);
    const label = { handoff: 'hand-off', subtask: 'subtask', merged: 'merged', shell: 'shell', child: '' }[n.via];
    if (label) {
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.setAttribute('x', (x1 + x2) / 2);
      t.setAttribute('y', (y1 + y2) / 2 - 6);
      t.setAttribute('class', 'edge-label ' + n.via);
      t.setAttribute('text-anchor', 'middle');
      t.textContent = label;
      svg.append(t);
    }
  }
  inner.append(svg);

  for (const n of model.nodes.values()) inner.append(mapNode(n));

  const sizer = h('div', { class: 'map-sizer', style: { width: model.w * M.zoom + 'px', height: model.h * M.zoom + 'px' } }, inner);
  const { scrollLeft, scrollTop } = canvas;
  put(canvas, sizer, mapLegend());
  canvas.scrollLeft = scrollLeft;
  canvas.scrollTop = scrollTop;
}

function mapNode(n) {
  const s = n.s;
  const canBranch = s.kind === 'agent' && !s.archived && !s.worktreeRemoved;
  const meta = [h('span', { class: 'mn-agent ag-' + s.agent }, agentLabel(s.agent))];
  if (s.archived) meta.push(h('span', {}, s.continuedIn ? 'continued' : 'archived'));
  else meta.push(h('span', { class: 'status-text ' + s.status }, STATUS_TEXT[s.status] || s.status));
  if (s.worktree && s.worktree.branch) meta.push(h('span', { class: 'mn-branch', title: s.worktree.branch }, s.worktree.branch));
  meta.push(h('span', { class: 'mn-time' }, shortAgo(s.lastActivityAt || s.createdAt)));
  const el = h(
    'div',
    {
      class: ['map-node', 'ag-' + s.agent, s.kind === 'shell' && 'shell', s.archived && 'archived', s.unread && 'unread', s.id === M.selected && 'selected', s.id === S.activeId && 'current'].filter(Boolean).join(' '),
      style: { left: n.x + 'px', top: n.y + 'px', width: MAP.W + 'px', height: MAP.H + 'px' },
      title: [s.title, s.lastPrompt ? 'Last asked: ' + s.lastPrompt : '', 'Double-click to open · right-click for actions'].filter(Boolean).join('\n\n'),
      dataset: { id: s.id },
      onmousedown: (e) => {
        if (e.button !== 0) return;
        selectMapNode(s.id);
      },
      ondblclick: () => openSession(s.id),
      oncontextmenu: (e) => {
        selectMapNode(s.id);
        sessionMenu(e, s);
      },
    },
    h('div', { class: 'mn-top' }, h('span', { class: 'dot ' + (s.archived ? 'stopped' : s.status) }), h('span', { class: 'mn-title' }, s.title)),
    h('div', { class: 'mn-meta' }, meta),
    h('div', { class: 'mn-prompt' }, s.lastPrompt || (s.kind === 'shell' ? shortPath(s.cwd) : '')),
  );
  if (canBranch) {
    el.append(
      h('div', {
        class: 'mn-handle',
        title: 'Drag out to start a subtask or continue with another agent',
        onpointerdown: (e) => startBranchDrag(e, s),
      }),
    );
  }
  return el;
}

function mapLegend() {
  const items = [
    ['handoff', 'Hand-off'],
    ['subtask', 'Subtask'],
    ['merged', 'Merged subtask'],
    ['shell', 'Linked shell'],
  ].map(([cls, label]) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'legend-line');
    svg.setAttribute('width', '26');
    svg.setAttribute('height', '8');
    svg.innerHTML = `<path class="edge ${cls}" d="M1 4H25"/>`;
    return h('span', { class: 'legend-item' }, svg, label);
  });
  return h('div', { class: 'map-legend' }, items);
}

function renderMapTools() {
  const sel = $('#map-project');
  put(sel, h('option', { value: 'all' }, 'All projects'), h('option', { value: '__general' }, 'No project'), S.state.projects.map((p) => h('option', { value: p.id }, p.name)));
  if (![...sel.options].some((o) => o.value === M.project)) M.project = 'all';
  sel.value = M.project;
  $('#map-archived').checked = M.archived;
  $('#map-zoom-level').textContent = Math.round(M.zoom * 100) + '%';
}

function selectMapNode(id) {
  if (M.selected === id) return;
  M.selected = id;
  for (const el of document.querySelectorAll('.map-node')) el.classList.toggle('selected', el.dataset.id === id);
  M.key = '';
}

// ---------------------------------------------------------------- zoom and pan

function setMapZoom(z, anchor) {
  const canvas = $('#map-canvas');
  const old = M.zoom;
  M.zoom = Math.min(1.6, Math.max(0.3, Math.round(z * 100) / 100));
  if (M.zoom === old) return;
  localStorage.setItem('roost.mapZoom', M.zoom);
  const r = canvas.getBoundingClientRect();
  const ax = anchor ? anchor.x - r.left : r.width / 2;
  const ay = anchor ? anchor.y - r.top : r.height / 2;
  const cx = (canvas.scrollLeft + ax) / old;
  const cy = (canvas.scrollTop + ay) / old;
  M.key = '';
  renderMap();
  canvas.scrollLeft = cx * M.zoom - ax;
  canvas.scrollTop = cy * M.zoom - ay;
}

function fitMap() {
  const r = $('#map-canvas').getBoundingClientRect();
  if (!M.size.w) return;
  setMapZoom(Math.min(1, (r.width - 24) / M.size.w, (r.height - 24) / M.size.h));
  $('#map-canvas').scrollTo(0, 0);
}

/** Map coordinates (unscaled) of a pointer event. */
function mapPoint(e) {
  const inner = $('#map-canvas .map-inner');
  const r = inner.getBoundingClientRect();
  return { x: (e.clientX - r.left) / M.zoom, y: (e.clientY - r.top) / M.zoom };
}

function startPan(e) {
  if (e.button !== 0 || e.target.closest('.map-node, button, .map-band-head, .map-legend')) return;
  const canvas = $('#map-canvas');
  selectMapNode(null);
  const start = { x: e.clientX, y: e.clientY, l: canvas.scrollLeft, t: canvas.scrollTop };
  canvas.classList.add('panning');
  const move = (ev) => {
    canvas.scrollLeft = start.l - (ev.clientX - start.x);
    canvas.scrollTop = start.t - (ev.clientY - start.y);
  };
  const up = () => {
    canvas.classList.remove('panning');
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
}

// ---------------------------------------------------------------- drag a branch out of a chat

function startBranchDrag(e, s) {
  e.preventDefault();
  e.stopPropagation();
  const inner = $('#map-canvas .map-inner');
  if (!inner) return;
  // Drawn on a layer above the cards, so the line stays visible across them.
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'map-edges map-draft');
  svg.setAttribute('width', M.size.w);
  svg.setAttribute('height', M.size.h);
  svg.innerHTML = $('#map-canvas .map-edges defs').outerHTML;
  inner.append(svg);
  M.dragging = true;
  selectMapNode(s.id);
  const nodeEl = e.target.closest('.map-node');
  const x1 = parseFloat(nodeEl.style.left) + MAP.W;
  const y1 = parseFloat(nodeEl.style.top) + MAP.H / 2;
  const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  temp.setAttribute('class', 'edge drafting');
  temp.setAttribute('marker-end', 'url(#map-arrow)');
  svg.append(temp);
  let moved = false;
  const move = (ev) => {
    const p = mapPoint(ev);
    moved = moved || Math.hypot(p.x - x1, p.y - y1) > 12;
    const dx = Math.max(30, (p.x - x1) / 2);
    temp.setAttribute('d', `M${x1} ${y1} C${x1 + dx} ${y1}, ${p.x - dx} ${p.y}, ${p.x} ${p.y}`);
  };
  const up = (ev) => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    svg.remove();
    M.dragging = false;
    M.key = '';
    const onNode = ev.target.closest && ev.target.closest('.map-node');
    if (moved && !onNode) branchMenu(ev, s);
    else renderMap();
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
}

function branchMenu(e, s) {
  const agents = S.state.agents.filter((a) => a.id !== 'shell' && a.installed);
  showMenu(e, [
    !s.subtask && { label: 'New subtask…', action: () => subtaskDialog(s) },
    !s.subtask && '-',
    ...agents.map((a) => ({ label: a.id === s.agent ? `Continue with a fresh ${a.label}…` : `Continue with ${a.label}…`, action: () => handoffDialog(s, a) })),
  ]);
  renderMap();
}

// ---------------------------------------------------------------- wiring

$('#btn-map').addEventListener('click', openMap);
$('#map-close').addEventListener('click', closeMap);
$('#map-new').addEventListener('click', () => goHome(M.project !== 'all' && M.project !== '__general' ? M.project : undefined));
$('#map-project').addEventListener('change', (e) => {
  M.project = e.target.value;
  localStorage.setItem('roost.mapProject', M.project);
  renderMap();
});
$('#map-archived').addEventListener('change', (e) => {
  M.archived = e.target.checked;
  localStorage.setItem('roost.mapArchived', M.archived ? '1' : '0');
  renderMap();
});
$('#map-zoom-in').addEventListener('click', () => setMapZoom(M.zoom + 0.1));
$('#map-zoom-out').addEventListener('click', () => setMapZoom(M.zoom - 0.1));
$('#map-fit').addEventListener('click', fitMap);
$('#map-canvas').addEventListener('pointerdown', startPan);
$('#map-canvas').addEventListener(
  'wheel',
  (e) => {
    // Pinch on a trackpad (or ⌃/⌘ + scroll) zooms; plain scrolling pans.
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setMapZoom(M.zoom * Math.exp(-e.deltaY * 0.01), { x: e.clientX, y: e.clientY });
  },
  { passive: false },
);
$('#map-canvas').addEventListener('keydown', (e) => {
  if (S.view !== 'map' || $('#modal-root').children.length) return;
  const s = M.selected && session(M.selected);
  if (e.key === 'Escape') selectMapNode(null);
  else if (!s) return;
  else if (e.key === 'Enter') openSession(s.id);
  else if (e.key === 'Backspace' || e.key === 'Delete') deleteSession(s);
  else return;
  e.preventDefault();
});
host.on('map', openMap);
