#!/usr/bin/env node
'use strict';
// `roost` command line tool. Talks to the local Roost daemon (started by the
// desktop app). Dependency-free so it runs with any Node 18+ or the app's own
// runtime.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOME = process.env.ROOST_HOME || path.join(os.homedir(), '.roost');

const HELP = `roost — drive local coding-agent sessions in the Roost app

Usage:
  roost status                              Daemon status and running sessions
  roost agents                              Installed coding agents

  roost project list
  roost project add <path> [--name <name>]
  roost project remove <id|name|path>

  roost session list [--all] [--json]       Sessions (--all includes archived)
  roost session new [options] [goal...]     Start a session
      --project, -p <id|name|path>          Project (added if it is a new folder)
      --agent, -a <claude|codex|gemini|cursor|pi|shell>
      --worktree / --no-worktree            Isolated git worktree (project default)
      --title <title>
      --subtask-of <id>                     Make it a subtask of that session's task
                                            (automatic inside a Roost session)
      --commit-first                        Commit the main task's changes first, so
                                            the subtask's branch starts from them
      --open                                Show it in the app
      --json
  roost session message <id> <text...>      Type a message into a running session
                                            (--force to answer an open prompt,
                                             --no-enter to type without submitting)
  roost session merge <id>                  Merge a finished subtask into its main task
                                            (commits its changes on its branch first)
  roost session handoff <id> <agent> [note...]
                                            Continue the task with another agent in the
                                            same folder; the old session is archived
                                            (--force if it is still working)
  roost session output <id> [--bytes N]     Print recent terminal output as text
  roost session stop <id>
  roost session resume <id>
  roost session new-terminal <id>           Linked shell in the session's folder
  roost session archive <id>
  roost session delete <id>
  roost session open <id>                   Show a session in the app

  roost import claude [--days 30] [--all] [--add-projects]
                                            Import Claude Code conversations

Session ids may be shortened to any unique prefix. Inside a Roost session,
'session new' links the new session to the current one.`;

function die(msg, code = 1) {
  process.stderr.write('roost: ' + msg + '\n');
  process.exit(code);
}

function daemonInfo() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, 'daemon.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function api(method, p, body) {
  const info = daemonInfo();
  if (!info) die('the Roost daemon is not running. Open the Roost app first.');
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${info.port}${p}`, {
      method,
      headers: { 'X-Roost-Token': info.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    if (process.env.ROOST_SESSION_ID) {
      // Inside a session the daemon is up (it started this shell), so a failed
      // connection almost always means an agent sandbox is blocking localhost.
      die(
        `cannot connect to Roost at 127.0.0.1:${info.port}. This command needs local network access; ` +
          'if you are running in a sandbox, run it again with permission to leave the sandbox ' +
          '(for example, Codex: request escalated permissions).',
      );
    }
    die('cannot reach the Roost daemon. Open the Roost app to start it.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) die(data.error || res.statusText);
  return data;
}

function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--no-')) flags[a.slice(5)] = false;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (['project', 'agent', 'title', 'name', 'days', 'bytes', 'subtask-of'].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a === '-p') flags.project = argv[++i];
    else if (a === '-a') flags.agent = argv[++i];
    else if (a === '-h') flags.help = true;
    else pos.push(a);
  }
  return { flags, pos };
}

async function resolveSession(ref) {
  if (!ref) die('a session id is required');
  const list = await api('GET', '/api/sessions');
  const hits = list.filter((s) => s.id === ref || s.id.startsWith(ref));
  if (hits.length === 1) return hits[0];
  if (!hits.length) die('no session matches ' + ref);
  die(`"${ref}" matches ${hits.length} sessions: ${hits.map((s) => s.id).join(', ')}`);
}

const pad = (s, n) => (String(s) + ' '.repeat(n)).slice(0, n);
const ago = (ts) => {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
};

function openInApp(id) {
  const r = spawnSync('open', [`roost://session/${id}`]);
  if (r.status !== 0) die('could not open the Roost app');
}

async function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const { flags, pos } = parse(rest);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return console.log(HELP);

  if (cmd === 'status') {
    const info = daemonInfo();
    if (!info) return console.log('Daemon: not running (open the Roost app)');
    const h = await api('GET', '/api/health');
    const st = await api('GET', '/api/state');
    console.log(`Daemon: running (pid ${h.pid}, port ${info.port}, v${h.version})`);
    console.log(`Projects: ${st.projects.length} · Sessions: ${st.sessions.filter((s) => !s.archived).length} · Running: ${h.running}`);
    return;
  }

  if (cmd === 'agents') {
    const agents = await api('GET', '/api/agents');
    for (const a of agents) console.log(`${pad(a.id, 8)} ${pad(a.installed ? 'installed' : 'missing', 10)} ${a.installed ? a.path : a.install || ''}`);
    return;
  }

  if (cmd === 'project') {
    if (sub === 'list' || !sub) {
      const st = await api('GET', '/api/state');
      for (const p of st.projects) console.log(`${p.id}  ${pad(p.name, 24)} ${p.isGit ? 'git ' : '    '} ${p.path}`);
      if (!st.projects.length) console.log('No projects. Add one with: roost project add <path>');
      return;
    }
    if (sub === 'add') {
      const p = await api('POST', '/api/projects', { path: path.resolve(pos[0] || '.'), name: flags.name });
      return console.log(`${p.id}  ${p.name}  ${p.path}`);
    }
    if (sub === 'remove') {
      const st = await api('GET', '/api/state');
      const ref = pos[0];
      const abs = ref ? path.resolve(ref) : null;
      const p = st.projects.find((x) => x.id === ref || x.name === ref || x.path === abs);
      if (!p) die('no project matches ' + ref);
      await api('DELETE', `/api/projects/${p.id}`);
      return console.log('Removed ' + p.name);
    }
    die('unknown project command: ' + sub);
  }

  if (cmd === 'session') {
    switch (sub) {
      case 'list':
      case undefined: {
        const list = (await api('GET', '/api/sessions')).filter((s) => flags.all || !s.archived);
        if (flags.json) return console.log(JSON.stringify(list, null, 2));
        const st = await api('GET', '/api/state');
        const pname = (id) => (st.projects.find((p) => p.id === id) || { name: 'General' }).name;
        list.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        for (const s of list) console.log(`${s.id}  ${pad(s.status, 8)} ${pad(s.agent, 7)} ${pad(pname(s.projectId), 16)} ${pad(ago(s.lastActivityAt), 4)} ${s.title}`);
        if (!list.length) console.log('No sessions.');
        return;
      }
      case 'new': {
        const body = { agent: flags.agent, goal: pos.join(' '), title: flags.title };
        if (flags.project) body.project = path.isAbsolute(flags.project) || flags.project.startsWith('.') || flags.project.startsWith('~') ? path.resolve(flags.project.replace(/^~/, os.homedir())) : flags.project;
        if (flags.worktree !== undefined) body.worktree = !!flags.worktree;
        if (flags['subtask-of']) body.parentId = (await resolveSession(flags['subtask-of'])).id;
        else if (process.env.ROOST_SESSION_ID) body.parentId = process.env.ROOST_SESSION_ID;
        if (flags['commit-first']) body.commitParent = true;
        const s = await api('POST', '/api/sessions', body);
        if (flags.json) console.log(JSON.stringify(s, null, 2));
        else console.log(`Started ${s.id}  ${s.title}\n  folder: ${s.cwd}${s.worktree ? `\n  branch: ${s.worktree.branch}` : ''}\n  open:   roost://session/${s.id}`);
        if (flags.open) openInApp(s.id);
        return;
      }
      case 'message':
      case 'send': {
        const s = await resolveSession(pos[0]);
        const text = pos.slice(1).join(' ') || (!process.stdin.isTTY ? fs.readFileSync(0, 'utf8').trim() : '');
        if (!text) die('message text is required');
        await api('POST', `/api/sessions/${s.id}/message`, { text, force: !!flags.force, enter: flags.enter !== false });
        return console.log(`Sent to ${s.id}`);
      }
      case 'merge': {
        const s = await resolveSession(pos[0]);
        const r = await api('POST', `/api/sessions/${s.id}/merge`, { force: !!flags.force });
        return console.log(`Merged ${r.commits} commit${r.commits === 1 ? '' : 's'} from ${r.branch} into the main task${r.committedFirst ? ' (its uncommitted changes were committed first)' : ''}.`);
      }
      case 'handoff':
      case 'continue': {
        const s = await resolveSession(pos[0]);
        if (!pos[1]) die('which agent should continue? e.g. roost session handoff ' + s.id.slice(0, 8) + ' claude');
        const n = await api('POST', `/api/sessions/${s.id}/handoff`, { agent: pos[1], note: pos.slice(2).join(' '), force: !!flags.force }).catch((e) =>
          die(/still working/.test(e.message) ? `${s.id.slice(0, 8)} is still working. Wait for it to finish, or add --force to stop it and hand off.` : e.message),
        );
        if (flags.json) return console.log(JSON.stringify(n, null, 2));
        console.log(`Continued ${s.id.slice(0, 8)} as ${n.id}  (${n.agent})\n  folder: ${n.cwd}\n  open:   roost://session/${n.id}`);
        if (flags.open) openInApp(n.id);
        return;
      }
      case 'output':
      case 'tail': {
        const s = await resolveSession(pos[0]);
        const r = await api('GET', `/api/sessions/${s.id}/output?bytes=${+flags.bytes || 16000}`);
        return process.stdout.write(r.output.replace(/\n{3,}/g, '\n\n') + '\n');
      }
      case 'stop':
      case 'resume':
      case 'archive':
      case 'delete': {
        const s = await resolveSession(pos[0]);
        if (sub === 'archive') await api('PATCH', `/api/sessions/${s.id}`, { archived: true });
        else if (sub === 'delete') await api('DELETE', `/api/sessions/${s.id}`);
        else await api('POST', `/api/sessions/${s.id}/${sub}`);
        return console.log(`${sub === 'stop' ? 'Stopped' : sub === 'resume' ? 'Resumed' : sub === 'archive' ? 'Archived' : 'Deleted'} ${s.id}`);
      }
      case 'new-terminal': {
        const s = await resolveSession(pos[0] || process.env.ROOST_SESSION_ID);
        const t = await api('POST', `/api/sessions/${s.id}/terminal`, {});
        console.log(`Started shell ${t.id} in ${t.cwd}`);
        if (flags.open) openInApp(t.id);
        return;
      }
      case 'open': {
        const s = await resolveSession(pos[0]);
        return openInApp(s.id);
      }
      default:
        die('unknown session command: ' + sub);
    }
  }

  if (cmd === 'import') {
    if (sub !== 'claude') die('only "roost import claude" is supported');
    const list = await api('GET', `/api/import/claude?days=${+flags.days || 30}`);
    const todo = list.filter((c) => !c.imported);
    if (!flags.all && !flags.yes) {
      for (const c of todo) console.log(`${c.sessionId.slice(0, 8)}  ${pad(ago(c.updatedAt), 4)} ${pad(c.cwd, 40)} ${c.title}`);
      console.log(`\n${todo.length} conversation(s) can be imported. Re-run with --all to import them${flags['add-projects'] ? '' : ' (add --add-projects to add their folders as projects)'}.`);
      return;
    }
    const r = await api('POST', '/api/import/claude', { sessionIds: todo.map((c) => c.sessionId), addProjects: !!flags['add-projects'] });
    return console.log(`Imported ${r.imported} conversation(s).`);
  }

  die(`unknown command: ${cmd}. Run "roost help".`);
}

main().catch((e) => die(e.message || String(e)));
