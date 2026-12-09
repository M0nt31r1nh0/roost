'use strict';
// Session manager: owns one pseudo-terminal per running session, keeps a
// scrollback buffer for re-attaching, tracks status from agent hooks and
// output activity, and persists the last output when a session ends.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const pty = require('node-pty');
const { Terminal: HeadlessTerminal } = require('@xterm/headless');
const { paths, newId, uuid, slugify, stripAnsi, run } = require('./util');
const { AGENTS, buildCommand } = require('./agents');
const git = require('./git');
const { ensureTaskFolder, appendJournal, withoutBriefing, handoffMessage, journalHandoff, subtaskMessage, writeSubtasks, journalNote } = require('./task');

const BUFFER_LIMIT = 2 * 1024 * 1024; // live scrollback kept in memory per session
const LOG_LIMIT = 512 * 1024; // scrollback persisted to disk when a session ends
const IDLE_AFTER_MS = 2500; // output-activity heuristic for agents without hooks
const CLAUDE_QUIET_MS = 8000; // Claude animates while busy, so long silence means it stopped
const PROMPT_LINES = 16; // agents draw menus and approval prompts at the bottom of the screen
const LIVE = new Set(['starting', 'working', 'idle', 'waiting']);
const WAITING_PATTERNS = [/Enter to confirm/i, /trust this folder/i, /Do you want to (proceed|make this edit|create|allow)/i, /\(y\/n\)\s*$/i, /Allow (once|always)/i, /Press enter to continue/i, /Press (?:space|enter) (?:or (?:space|enter) )?to (?:toggle|select|confirm)/i, /esc to (?:go back|cancel)/i, /Hooks need review/i, /Update available!/i, /enter (?:confirm|continue|select)\s*·\s*esc/i];

class SessionManager extends EventEmitter {
  constructor(store, ctx) {
    super();
    this.store = store;
    this.ctx = ctx; // { env, port, token }
    this.live = new Map(); // id -> { proc, chunks, size, clients, idleTimer, cols, rows }
  }

  /** Called at daemon start: nothing is running yet, so live states become "stopped". */
  recover() {
    for (const s of this.store.sessions) {
      if (LIVE.has(s.status)) s.status = 'stopped';
    }
    this.store.save();
  }

  list({ includeArchived = true } = {}) {
    return this.store.sessions.filter((s) => includeArchived || !s.archived).map((s) => this.view(s));
  }

  view(s) {
    return { ...s, running: this.live.has(s.id) };
  }

  get(id) {
    const s = this.store.session(id);
    if (!s) {
      const e = new Error('No such session: ' + id);
      e.status = 404;
      throw e;
    }
    return s;
  }

  // ---------------------------------------------------------------- create

  async create(opts) {
    const agent = opts.agent || 'claude';
    if (!AGENTS[agent]) throw httpError(400, 'Unknown agent: ' + agent);
    const parent = opts.parentId ? this.store.session(opts.parentId) : null;
    const previous = opts.previousId ? this.store.session(opts.previousId) : null; // a hand-off: same folder and branch
    // A session started from inside another one (an agent delegating work)
    // belongs to the same project unless told otherwise.
    const projectId = opts.projectId || (parent && !opts.linked ? parent.projectId : null);
    const project = projectId ? this.store.project(projectId) : null;
    if (opts.projectId && !project) throw httpError(404, 'No such project');

    const id = newId();
    const goal = (opts.goal || '').trim();
    const kind = agent === 'shell' ? 'shell' : 'agent';
    // An agent started from another agent's session is a subtask of its task:
    // it gets its own worktree (so both can work at once) and a briefing.
    const subtaskOf = parent && !opts.linked && !previous && kind === 'agent' && parent.kind === 'agent' ? parent : null;
    const session = {
      id,
      title: (opts.title || '').trim() || defaultTitle(goal, agent, parent),
      titleIsDefault: !(opts.title || '').trim(),
      kind,
      agent,
      goal,
      projectId: project ? project.id : parent ? parent.projectId : null, // linked shells keep the parent's
      parentId: parent ? parent.id : null,
      linked: !!opts.linked,
      cwd: null,
      worktree: null,
      agentSessionId: agent === 'claude' ? uuid() : opts.agentSessionId || null,
      status: 'starting',
      exitCode: null,
      pinned: false,
      archived: false,
      unread: false,
      lastPrompt: (opts.lastPrompt || goal || '').trim() || null,
      previousId: previous ? previous.id : null,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    // Working directory: a linked shell reuses its parent's; a project session can
    // get a fresh git worktree; otherwise the project folder or a scratch folder.
    if (previous) {
      session.cwd = previous.cwd;
      session.worktree = previous.worktree;
      session.subtask = !!previous.subtask;
    } else if (parent && opts.linked) {
      session.cwd = parent.cwd;
      session.worktree = parent.worktree;
    } else if (opts.cwd) {
      session.cwd = path.resolve(opts.cwd);
    } else if (project) {
      session.cwd = project.path;
      const wantWorktree = opts.worktree ?? (subtaskOf ? true : this.store.settings.useWorktreeByDefault);
      if (wantWorktree && kind === 'agent' && project.isGit) {
        // A new branch only holds commits; save the parent's current work first if asked.
        if (subtaskOf && opts.commitParent && fs.existsSync(subtaskOf.cwd)) {
          const dirty = (await git.status(subtaskOf.cwd).catch(() => ({ files: [] }))).files || [];
          if (dirty.length) await git.commitAll(subtaskOf.cwd, `Checkpoint before subtask: ${session.title}`);
        }
        const slug = slugify(goal || session.title) + '-' + id.slice(0, 4);
        const dir = path.join(this.store.settings.worktreeRoot || paths.defaultWorktrees, safeName(project.name), slug);
        // Delegated work starts from the parent's branch, so it builds on what the parent committed.
        const base = opts.baseRef || (parent && parent.worktree && parent.projectId === project.id ? parent.worktree.branch : undefined);
        session.worktree = await git.createWorktree(project.path, dir, 'roost/' + slug, base);
        session.cwd = dir;
      }
    } else {
      session.cwd = path.join(paths.home, 'general', id);
      fs.mkdirSync(session.cwd, { recursive: true });
    }
    if (!fs.existsSync(session.cwd)) throw httpError(400, 'Folder does not exist: ' + session.cwd);
    if (subtaskOf && goal) {
      session.subtask = true;
      session.goal = subtaskMessage(
        { parentTitle: subtaskOf.title, parentAgent: AGENTS[subtaskOf.agent].label, parentCwd: subtaskOf.cwd, branch: session.worktree && session.worktree.branch, baseBranch: session.worktree && session.worktree.base },
        goal,
      );
    }

    this.store.sessions.push(session);
    this.store.save();
    if (subtaskOf) {
      try {
        journalNote(subtaskOf.cwd, `Started subtask “${session.title}” with ${AGENTS[agent].label}`, goal + (session.worktree ? `\n\nBranch ${session.worktree.branch}, folder ${session.cwd}` : ''));
      } catch {
        /* no task folder */
      }
      this.refreshSubtasks(subtaskOf.id);
    }
    this.start(session, { setup: !previous, cols: opts.cols, rows: opts.rows });
    this.changed();
    return this.view(session);
  }

  /**
   * Continue a session's task with another agent (or a fresh run of the same one):
   * stop the current agent, note the switch in the journal, and start the new one
   * in the same folder and branch with a briefing on where things stand. The old
   * session is archived but stays resumable. Only one agent writes at a time.
   */
  async handoff(id, { agent, note, force = false, cols, rows } = {}) {
    const from = this.get(id);
    if (from.kind !== 'agent') throw httpError(400, 'Only agent sessions can be handed off');
    if (!AGENTS[agent] || agent === 'shell') throw httpError(400, 'Choose a coding agent to continue with');
    if (from.worktreeRemoved || !fs.existsSync(from.cwd)) throw httpError(409, 'The session’s folder no longer exists');
    if (from.status === 'working' && !force) throw httpError(409, `${AGENTS[from.agent].label} is still working. Wait for it to finish, or hand off anyway to stop it.`);
    if (this.live.has(id)) {
      this.stop(id);
      for (let i = 0; i < 40 && this.live.has(id); i++) await new Promise((r) => setTimeout(r, 100)); // let it save its conversation
    }
    const fromLabel = AGENTS[from.agent].label;
    const sameAgent = from.agent === agent;
    const label = (a) => AGENTS[a].label;
    const fromName = sameAgent ? `an earlier ${fromLabel} run` : fromLabel;
    try {
      journalHandoff(from.cwd, { from: `${fromLabel} (session ${from.id.slice(0, 8)})`, to: sameAgent ? `a fresh ${label(agent)} run` : label(agent), note });
    } catch {
      /* no task folder yet: start() creates one */
    }
    const next = await this.create({
      agent,
      projectId: from.projectId || undefined,
      previousId: from.id,
      parentId: from.subtask ? from.parentId || undefined : undefined,
      title: from.title,
      goal: handoffMessage(from.cwd, { from: fromName, note }),
      lastPrompt: (note || '').trim() || 'Continue the task from where it stands.',
      cols,
      rows,
    });
    from.archived = true;
    from.unread = false;
    from.continuedIn = next.id;
    // Subtasks now belong to the session that carries the task on.
    const moved = this.store.sessions.filter((c) => c.parentId === from.id && !c.linked);
    for (const c of moved) c.parentId = next.id;
    if (moved.length) this.refreshSubtasks(next.id);
    this.store.save();
    this.changed();
    return next;
  }

  /** Rewrite the parent's .roost/subtasks.md shortly after something changes. */
  refreshSubtasks(parentId) {
    this.subtaskTimers = this.subtaskTimers || new Map();
    clearTimeout(this.subtaskTimers.get(parentId));
    this.subtaskTimers.set(
      parentId,
      setTimeout(() => {
        this.subtaskTimers.delete(parentId);
        const parent = this.store.session(parentId);
        if (!parent || !parent.cwd || !fs.existsSync(parent.cwd)) return;
        const rows = this.store.sessions
          .filter((c) => c.parentId === parentId && c.subtask)
          .map((c) => ({
            id: c.id,
            title: c.title,
            agent: AGENTS[c.agent].label,
            state: c.mergedAt ? 'merged' : c.status,
            branch: c.worktree && c.worktree.branch,
            cwd: c.cwd,
            goal: withoutBriefing(c.goal),
          }));
        try {
          writeSubtasks(parent.cwd, rows);
        } catch {
          /* best effort */
        }
      }, 300),
    );
  }

  /**
   * Bring a finished subtask's work into its parent task: commit what the
   * subtask left uncommitted on its own branch, then merge that branch into the
   * parent's folder. A conflict is undone and reported, leaving both as they were.
   */
  async mergeSubtask(id, { force = false } = {}) {
    const child = this.get(id);
    const parent = child.parentId && this.store.session(child.parentId);
    if (!child.subtask || !parent) throw httpError(400, 'This session isn’t a subtask');
    if (!child.worktree || !child.worktree.branch) throw httpError(400, 'This subtask has no branch of its own to merge');
    if (child.worktreeRemoved || !fs.existsSync(child.cwd)) throw httpError(409, 'The subtask’s folder no longer exists');
    if (child.status === 'working' && !force) throw httpError(409, `“${child.title}” is still working. Wait for it to finish.`);
    if (parent.status === 'working' && !force) throw httpError(409, `${AGENTS[parent.agent].label} is working on the main task. Merge when it’s idle, so it doesn’t miss the change.`);
    const label = AGENTS[child.agent].label;
    const pending = ((await git.status(child.cwd)).files || []).length;
    if (pending) await git.commitAll(child.cwd, `${child.title} (subtask by ${label})`);
    const branch = child.worktree.branch;
    const count = +(await gitOut(parent.cwd, ['rev-list', '--count', `HEAD..${branch}`])).trim() || 0;
    if (!count) throw httpError(409, 'Nothing to merge: the subtask has no changes the main task doesn’t already have');
    try {
      await gitOut(parent.cwd, ['merge', '--no-ff', '--no-edit', '-m', `Merge subtask: ${child.title}`, branch]);
    } catch (e) {
      const conflicted = ((await git.status(parent.cwd).catch(() => ({ files: [] }))).files || []).filter((f) => f.x === 'U' || f.y === 'U' || (f.x === 'A' && f.y === 'A') || (f.x === 'D' && f.y === 'D'));
      const inMerge = await gitOut(parent.cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(() => true, () => false);
      if (inMerge) await gitOut(parent.cwd, ['merge', '--abort']).catch(() => {});
      const why = String(e.stderr || e.stdout || e.message).trim().split('\n').slice(0, 6).join('\n');
      throw httpError(409, inMerge ? `The subtask’s changes conflict with the main task${conflicted.length ? ' in ' + conflicted.map((f) => f.path).join(', ') : ''}. Nothing was merged.` : 'Couldn’t merge: ' + why);
    }
    child.mergedAt = Date.now();
    try {
      journalNote(parent.cwd, `Merged subtask “${child.title}” (${label})`, `${count} commit${count === 1 ? '' : 's'} from branch ${branch}.`);
    } catch {
      /* no task folder */
    }
    this.refreshSubtasks(parent.id);
    this.store.save();
    this.changed();
    return { merged: true, commits: count, branch, committedFirst: pending > 0 };
  }

  // ---------------------------------------------------------------- lifecycle

  start(session, { resume = false, setup = false, cols = 120, rows = 34 } = {}) {
    if (this.live.has(session.id)) return;
    // Agents share task notes, history and outputs through <folder>/.roost/.
    if (session.kind === 'agent' && session.cwd && fs.existsSync(session.cwd)) {
      try {
        ensureTaskFolder(session.cwd, { title: session.title, goal: session.goal });
      } catch {
        /* read-only folder: the agent still runs, without shared notes */
      }
    }
    const env = {
      ...this.ctx.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'Roost',
      ROOST_SESSION_ID: session.id,
      ROOST_PORT: String(this.ctx.port),
      // Only lets this session's hooks report to Roost; the roost CLI reads the
      // full token from ~/.roost/daemon.json, which only this user can read.
      ROOST_TOKEN: this.ctx.hookToken ? this.ctx.hookToken(session.id) : this.ctx.token,
      ROOST_HOME: paths.home,
    };
    // Agents can drive Roost themselves (start helper sessions, read output)
    // without the user installing the CLI first.
    if (paths.cliDir) env.PATH = paths.cliDir + ':' + (env.PATH || '');
    if (session.parentId) env.ROOST_PARENT_SESSION_ID = session.parentId;
    const shell = env.SHELL || '/bin/zsh';
    let cmd = buildCommand(session, { resume });
    const project = session.projectId ? this.store.project(session.projectId) : null;
    if (cmd && setup && session.worktree && project && project.setupScript && project.setupScript.trim()) {
      cmd = `{ ${project.setupScript.trim()}\n} ; ${cmd}`;
    }
    const args = cmd ? ['-lc', cmd] : ['-l'];

    let proc;
    try {
      proc = pty.spawn(shell, args, { name: 'xterm-256color', cols: cols || 120, rows: rows || 34, cwd: session.cwd, env });
    } catch (e) {
      session.status = 'exited';
      session.exitCode = -1;
      this.store.save();
      this.changed();
      throw httpError(500, 'Could not start session: ' + e.message);
    }

    const live = { proc, chunks: [], size: 0, clients: new Set(), idleTimer: null, cols: cols || 120, rows: rows || 34 };
    // A hidden copy of the terminal screen: prompt detection and `roost
    // session output` read what is actually displayed, not the raw stream
    // (TUIs redraw only the characters that change).
    live.screen = new HeadlessTerminal({ cols: live.cols, rows: live.rows, scrollback: 3000, allowProposedApi: true });
    // Keep the end of the previous run visible above the resumed one (in the
    // app only: old prompts must not count as open on the new screen).
    const previous = this.readLog(session.id);
    if (previous) this.pushChunk(live, previous + '\r\n\x1b[2m── resumed ' + new Date().toLocaleString() + ' ──\x1b[0m\r\n', { screen: false });
    this.live.set(session.id, live);
    session.status = session.agent === 'shell' ? 'idle' : 'starting';
    session.exitCode = null;
    session.lastActivityAt = Date.now();
    this.store.save();

    proc.onData((data) => {
      this.pushChunk(live, data);
      for (const c of live.clients) c.send(session.id, data);
      this.onActivity(session, live);
    });
    proc.onExit(({ exitCode }) => {
      clearTimeout(live.idleTimer);
      clearTimeout(live.promptCheck);
      this.writeLog(session.id, live);
      this.live.delete(session.id);
      if (live.screen) live.screen.dispose();
      for (const c of live.clients) c.exited(session.id, exitCode);
      if (session.status !== 'stopped') session.status = 'exited';
      session.exitCode = exitCode;
      session.lastActivityAt = Date.now();
      this.store.save();
      this.changed();
      this.emit('attention', { id: session.id, title: session.title, status: 'exited', exitCode });
    });
    this.changed();
  }

  stop(id) {
    const s = this.get(id);
    const live = this.live.get(id);
    s.status = 'stopped';
    this.store.save();
    if (live) {
      try {
        live.proc.kill('SIGHUP');
      } catch {
        /* already gone */
      }
      const pid = live.proc.pid;
      setTimeout(() => {
        if (this.live.get(id) && this.live.get(id).proc.pid === pid) {
          try {
            live.proc.kill('SIGKILL');
          } catch {
            /* gone */
          }
        }
      }, 3000);
    }
    this.changed();
    return this.view(s);
  }

  resume(id, size = {}) {
    const s = this.get(id);
    if (this.live.has(id)) return this.view(s);
    if (!fs.existsSync(s.cwd)) throw httpError(400, 'Folder no longer exists: ' + s.cwd);
    this.start(s, { resume: true, ...size });
    return this.view(s);
  }

  update(id, patch) {
    const s = this.get(id);
    if (typeof patch.title === 'string' && patch.title.trim()) {
      s.title = patch.title.trim().slice(0, 200);
      s.titleIsDefault = false;
    }
    for (const k of ['pinned', 'archived', 'unread']) if (typeof patch[k] === 'boolean') s[k] = patch[k];
    if (patch.archived === true && this.live.has(id)) this.stop(id);
    this.store.save();
    this.changed();
    return this.view(s);
  }

  remove(id) {
    const s = this.get(id);
    if (this.live.has(id)) {
      try {
        this.live.get(id).proc.kill('SIGKILL');
      } catch {
        /* gone */
      }
      this.live.delete(id);
    }
    this.store.data.sessions = this.store.sessions.filter((x) => x.id !== id);
    // Deleting a chat in the middle of a hand-off chain joins the chats before
    // and after it, so the task's history stays connected.
    const before = s.previousId && this.store.session(s.previousId);
    const after = s.continuedIn && this.store.session(s.continuedIn);
    if (after && after.previousId === s.id) after.previousId = before ? before.id : null;
    if (before && before.continuedIn === s.id) before.continuedIn = after ? after.id : null;
    if (s.subtask && s.parentId) this.refreshSubtasks(s.parentId);
    for (const c of this.store.sessions) if (c.parentId === id) c.parentId = null;
    try {
      fs.unlinkSync(path.join(paths.logs, id + '.log'));
    } catch {
      /* no log */
    }
    this.store.save();
    this.changed();
    return { deleted: s.id };
  }

  // ---------------------------------------------------------------- terminal I/O

  write(id, data) {
    const live = this.live.get(id);
    if (!live) return;
    live.proc.write(data);
    // Automatic terminal replies (cursor position, device attributes, focus)
    // also arrive here; only real keystrokes answer a prompt.
    if (!/^(?:\x1b\[[\d;?>]*[Rcn]|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/.test(data)) this.onInput(id, live, /\r/.test(data));
  }

  /** Someone typed into the session: an open prompt is being answered. */
  onInput(id, live, submitted) {
    live.recent = ''; // the prompt check only reads output that came after this
    clearTimeout(live.promptCheck);
    const session = this.store.session(id);
    if (!session || session.agent === 'shell') return;
    if (session.status === 'waiting') this.setStatus(session, 'working');
    else if (session.agent === 'codex' && session.status === 'idle' && submitted) this.setStatus(session, 'working');
  }

  resize(id, cols, rows) {
    const live = this.live.get(id);
    if (!live || !(cols > 1 && rows > 1)) return;
    if (live.cols === cols && live.rows === rows) return;
    live.cols = cols;
    live.rows = rows;
    if (live.screen) live.screen.resize(cols, rows);
    try {
      live.proc.resize(cols, rows);
    } catch {
      /* exited */
    }
  }

  /** Type a message into an agent: the text, then Enter a moment later so TUIs treat it as a submit. */
  async message(id, text, { enter = true } = {}) {
    const live = this.live.get(id);
    if (!live) throw httpError(409, 'Session is not running');
    const session = this.store.session(id);
    // Agents that turned on bracketed paste get the text as one paste, so a
    // long message is not split or mistaken for typing; prompts (menus) get
    // plain keystrokes, which is what they listen for.
    const paste = live.bracketedPaste && session && session.status !== 'waiting';
    if (enter && session && session.status !== 'waiting') live.lastSent = String(text);
    live.proc.write(paste ? '\x1b[200~' + String(text) + '\x1b[201~' : String(text));
    if (enter) {
      // TUIs group fast input into a paste; Enter only submits once that settles.
      await new Promise((r) => setTimeout(r, Math.min(1200, 250 + String(text).length)));
      live.proc.write('\r');
    }
    this.onInput(id, live, enter);
    return { sent: true };
  }

  attach(id, client) {
    const live = this.live.get(id);
    if (live) {
      live.clients.add(client);
      return { running: true, replay: live.chunks.join('') };
    }
    return { running: false, replay: this.readLog(id) };
  }

  detach(id, client) {
    const live = this.live.get(id);
    if (live) live.clients.delete(client);
  }

  detachAll(client) {
    for (const live of this.live.values()) live.clients.delete(client);
  }

  /** Nudge a full-screen TUI to repaint after a client attaches. */
  repaint(id) {
    const live = this.live.get(id);
    if (!live) return;
    const { cols, rows } = live;
    try {
      live.proc.resize(Math.max(2, cols - 1), rows);
      setTimeout(() => {
        try {
          live.proc.resize(cols, rows);
        } catch {
          /* exited */
        }
      }, 60);
    } catch {
      /* exited */
    }
  }

  output(id, maxBytes = 64 * 1024) {
    const live = this.live.get(id);
    if (live && live.screen) return screenText(live.screen).slice(-maxBytes);
    const raw = live ? live.chunks.join('') : this.readLog(id);
    return stripAnsi(raw.slice(-maxBytes));
  }

  pushChunk(live, data, { screen = true } = {}) {
    if (screen && live.screen) live.screen.write(data);
    live.chunks.push(data);
    live.size += data.length;
    live.recent = ((live.recent || '') + data).slice(-6000);
    if (data.includes('\x1b[?2004')) {
      const on = data.lastIndexOf('\x1b[?2004h');
      const off = data.lastIndexOf('\x1b[?2004l');
      if (on !== off) live.bracketedPaste = on > off;
    }
    while (live.size > BUFFER_LIMIT && live.chunks.length > 1) live.size -= live.chunks.shift().length;
  }

  readLog(id) {
    try {
      return fs.readFileSync(path.join(paths.logs, id + '.log'), 'utf8');
    } catch {
      return '';
    }
  }

  writeLog(id, live) {
    try {
      const all = live.chunks.join('');
      fs.writeFileSync(path.join(paths.logs, id + '.log'), all.slice(-LOG_LIMIT), { mode: 0o600 });
    } catch {
      /* best effort */
    }
  }

  // ---------------------------------------------------------------- status

  onActivity(session, live) {
    session.lastActivityAt = Date.now();
    if (session.agent === 'shell') return;
    clearTimeout(live.idleTimer);
    // Some prompts (folder trust, setup dialogs, permission menus) are drawn
    // without a hook firing; recognise them from the screen text instead.
    live.promptCheck = live.promptCheck || null;
    clearTimeout(live.promptCheck);
    live.promptCheck = setTimeout(() => {
      // Read the bottom of the rendered screen once it has settled.
      if (live.screen) live.screen.write('', () => this.checkPrompt(session, live));
    }, 400);
    if (session.agent === 'codex') {
      // Codex reports the end of each turn through notify, and a turn only
      // starts from the initial task or an Enter keypress, so screen redraws
      // while it sits idle must not count as work.
      if (session.status === 'starting') this.setStatus(session, 'working');
      if (session.status === 'working') {
        live.idleTimer = setTimeout(() => {
          if (session.status === 'working') this.setStatus(session, 'idle');
        }, CLAUDE_QUIET_MS);
      }
      return;
    }
    if (session.agent === 'claude') {
      // Hooks drive Claude's status; a long silence is a fallback for missed Stop events.
      live.idleTimer = setTimeout(() => {
        if (session.status === 'working') this.setStatus(session, 'idle');
      }, CLAUDE_QUIET_MS);
      return;
    }
    if (session.status !== 'working' && session.status !== 'waiting') this.setStatus(session, 'working');
    live.idleTimer = setTimeout(() => {
      if (session.status === 'working') this.setStatus(session, 'idle');
    }, IDLE_AFTER_MS);
  }

  /** A prompt counts as open while it is on screen. */
  checkPrompt(session, live) {
    if (!this.live.has(session.id)) return;
    const tail = screenText(live.screen, { visibleOnly: true }).split('\n').slice(-PROMPT_LINES).join('\n');
    if (WAITING_PATTERNS.some((re) => re.test(tail))) this.setStatus(session, 'waiting');
  }

  /** Record a finished turn in the task journal shared by every agent in this folder. */
  journal(session, { asked, answer, screen }) {
    if (session.kind !== 'agent' || !session.cwd) return;
    try {
      appendJournal(session.cwd, { agent: AGENTS[session.agent] ? AGENTS[session.agent].label : session.agent, sessionId: session.id, asked, answer, screen });
      const parent = session.subtask && session.parentId && this.store.session(session.parentId);
      if (parent && (answer || screen)) {
        const text = String(answer || screen);
        journalNote(parent.cwd, `Subtask “${session.title}” (${AGENTS[session.agent].label}) finished a turn`, text.length > 1500 ? text.slice(0, 1500) + ' …' : text);
      }
    } catch {
      /* best effort */
    }
    if (session.subtask && session.parentId) this.refreshSubtasks(session.parentId);
  }

  setStatus(session, status) {
    if (session.status === status) return;
    const prev = session.status;
    if (session.subtask && session.parentId) this.refreshSubtasks(session.parentId);
    // Agents that report nothing about their turns: keep what was sent and how the screen ended.
    const live = this.live.get(session.id);
    if (live && prev === 'working' && status === 'idle' && !['codex', 'claude', 'shell'].includes(session.agent)) {
      const screen = live.screen ? screenText(live.screen, { visibleOnly: true }).split('\n').slice(-PROMPT_LINES).join('\n') : '';
      this.journal(session, { asked: live.lastSent, screen });
      live.lastSent = null;
    }
    session.status = status;
    session.lastActivityAt = Date.now();
    if ((status === 'idle' || status === 'waiting') && prev === 'working') {
      session.unread = true;
      this.emit('attention', { id: session.id, title: session.title, status });
    } else if (status === 'waiting') {
      session.unread = true;
      this.emit('attention', { id: session.id, title: session.title, status });
    }
    this.store.save();
    this.changed();
  }

  /** Agent hook events, relayed by the roost-hook script. */
  hook(id, event, payload) {
    const s = this.store.session(id);
    if (!s || !this.live.has(id)) return { ignored: true };
    const p = payload && typeof payload === 'object' ? payload : {};
    switch (event) {
      case 'SessionStart':
        if (p.session_id) s.agentSessionId = p.session_id; // changes after /clear
        if (s.status === 'starting') this.setStatus(s, 'idle');
        break;
      case 'UserPromptSubmit':
        if (typeof p.prompt === 'string' && p.prompt.trim()) {
          this.live.get(id).turnPrompt = p.prompt;
          s.lastPrompt = withoutBriefing(p.prompt).trim().slice(0, 500) || s.lastPrompt;
          if (s.titleIsDefault && !s.goal) s.title = defaultTitle(s.lastPrompt, s.agent);
        }
        this.setStatus(s, 'working');
        break;
      case 'PreToolUse':
      case 'PostToolUse':
        this.setStatus(s, 'working');
        break;
      case 'Notification':
        // Idle reminders are not a request for input; permission prompts are.
        if (p.notification_type === 'idle_prompt' || /waiting for your input/i.test(p.message || '')) {
          if (s.status === 'working') this.setStatus(s, 'idle');
        } else this.setStatus(s, 'waiting');
        break;
      case 'Stop': {
        const live = this.live.get(id);
        const answer = typeof p.last_assistant_message === 'string' && p.last_assistant_message.trim() ? p.last_assistant_message : lastClaudeAnswer(p.transcript_path);
        this.journal(s, { asked: live.turnPrompt, answer });
        live.turnPrompt = null;
        this.setStatus(s, 'idle');
        break;
      }
      case 'codex-notify': {
        const thread = p['thread-id'] || p.thread_id;
        // Codex also reports its own background calls (such as naming the chat),
        // which run on throwaway threads while the real turn is still going.
        if (thread && thread !== s.agentSessionId && isCodexSideThread(thread, this.ctx.env)) return { ignored: true };
        if (thread) s.agentSessionId = thread;
        // Codex lists the conversation's earlier messages too (also after a resume): the newest is this turn's.
        const input = [].concat(p['input-messages'] || p.input_messages || []).map(String);
        this.journal(s, {
          asked: input[input.length - 1] || '',
          answer: p['last-assistant-message'] || p.last_assistant_message,
        });
        this.setStatus(s, 'idle');
        break;
      }
      default:
        break;
    }
    this.store.save();
    return { ok: true };
  }

  changed() {
    this.emit('changed');
  }

  shutdown() {
    for (const [id, live] of this.live) {
      this.writeLog(id, live);
      const s = this.store.session(id);
      if (s) s.status = 'stopped';
      try {
        live.proc.kill('SIGHUP');
      } catch {
        /* gone */
      }
    }
    this.store.saveNow();
  }
}

/** Run git in a folder and return its output (rejects with stderr on failure). */
function gitOut(cwd, args) {
  return run('git', ['-C', cwd, ...args]).then((r) => r.stdout);
}

/**
 * True for a Codex thread that was never saved as a conversation (a background
 * call such as title generation). Real threads get a rollout file under
 * $CODEX_HOME/sessions/YYYY/MM/DD/ when they start; the day comes from the
 * time stamp at the start of the thread id (UUID v7).
 */
function isCodexSideThread(thread, env = process.env) {
  const root = path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const ms = parseInt(String(thread).replace(/-/g, '').slice(0, 12), 16);
  if (!fs.existsSync(root) || !Number.isFinite(ms)) return false; // cannot tell: treat as real
  for (const offset of [0, -864e5, 864e5]) {
    const d = new Date(ms + offset);
    const dir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    try {
      if (fs.readdirSync(dir).some((f) => f.includes(thread))) return false;
    } catch {
      /* no folder for that day */
    }
  }
  return true;
}

/** The final text reply in a Claude Code transcript (JSON lines), read from the end. */
function lastClaudeAnswer(file) {
  if (typeof file !== 'string' || !file.endsWith('.jsonl')) return '';
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const size = Math.min(st.size, 512 * 1024);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type !== 'assistant' || !o.message || !Array.isArray(o.message.content)) continue;
      const text = o.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      if (text) return text;
    }
  } catch {
    /* transcript unreadable */
  }
  return '';
}

/** Text of a headless terminal: scrollback and screen, or only what is visible. */
function screenText(term, { visibleOnly = false } = {}) {
  const b = term.buffer.active;
  const start = visibleOnly ? b.viewportY : 0;
  const end = visibleOnly ? b.viewportY + term.rows : b.length;
  const lines = [];
  for (let y = start; y < end; y++) {
    const line = b.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n');
}

function defaultTitle(goal, agent, parent) {
  if (parent && agent === 'shell') return 'Shell · ' + parent.title;
  if (goal) {
    const line = goal.split('\n')[0].trim();
    return line.length > 60 ? line.slice(0, 57) + '…' : line;
  }
  return (AGENTS[agent] ? AGENTS[agent].label : agent) + ' session';
}

function safeName(s) {
  return String(s || 'project').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'project';
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

module.exports = { SessionManager, httpError, LIVE };
