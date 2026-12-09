'use strict';
// Shared task folder. Every agent that works in a folder (Codex, Claude Code,
// Cursor, …) sees the same notes, history and outputs in <folder>/.roost/:
//   task.md     goal, plan, decisions, current state, next steps (agents keep it current)
//   journal.md  one entry per agent turn: which agent, what was asked, what it answered (Roost writes it)
//   artifacts/  outputs worth keeping (logs, screenshots, generated documents)
// The folder is hidden from git through .git/info/exclude, so it never shows
// up as a change or gets committed by accident.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = '.roost';
const ENTRY_LIMIT = 4000; // characters kept per prompt or answer in the journal

function taskPaths(cwd) {
  const dir = path.join(cwd, DIR);
  return { dir, task: path.join(dir, 'task.md'), journal: path.join(dir, 'journal.md'), artifacts: path.join(dir, 'artifacts') };
}

/** Create the task folder if needed. Existing notes are never overwritten. */
function ensureTaskFolder(cwd, { title, goal } = {}) {
  const p = taskPaths(cwd);
  fs.mkdirSync(p.artifacts, { recursive: true });
  if (!fs.existsSync(p.task)) fs.writeFileSync(p.task, taskTemplate(title, goal));
  if (!fs.existsSync(p.journal)) {
    fs.writeFileSync(p.journal, '# Journal\n\nWritten by Roost: one entry per agent turn, newest last.\n');
  }
  excludeFromGit(cwd);
  return p;
}

function taskTemplate(title, goal) {
  return `# ${title || 'Task'}

<!-- Shared notes for every agent working on this task (Codex, Claude Code,
     Cursor, Gemini, …). Read this file first. Before you finish each turn,
     update Plan, Decisions, Current state and Next steps so whoever continues
     (another agent or a person) can pick up from here. Goal is the whole
     task: add new requests to it, do not replace it. For each decision, say
     who made it and why. Keep outputs worth saving in .roost/artifacts/.
     journal.md is written by Roost. -->

## Goal

${(goal || '').trim() || '(not set yet)'}

## Plan

- [ ]

## Decisions

## Current state

Not started.

## Next steps

## Notes
`;
}

/** Add .roost/ to the repository's local exclude list (shared by all its worktrees). */
function excludeFromGit(cwd) {
  let common;
  try {
    common = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return; // not a git folder
  }
  const exclude = path.join(path.resolve(cwd, common), 'info', 'exclude');
  try {
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (current.split('\n').some((l) => l.trim() === `/${DIR}/` || l.trim() === `${DIR}/`)) return;
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, (current && !current.endsWith('\n') ? '\n' : '') + `# Roost task notes\n/${DIR}/\n`);
  } catch {
    /* read-only repository: the folder simply shows as untracked */
  }
}

function clip(text) {
  const t = String(text || '').trim();
  return t.length > ENTRY_LIMIT ? t.slice(0, ENTRY_LIMIT) + '\n…(cut)' : t;
}

function quote(text) {
  return clip(text)
    .split('\n')
    .map((l) => '> ' + l)
    .join('\n');
}

/** Append one turn to the journal. */
function appendJournal(cwd, { agent, sessionId, asked, answer, screen }) {
  const p = taskPaths(cwd);
  if (!fs.existsSync(p.dir)) return;
  const when = new Date().toLocaleString('sv-SE', { hour12: false }).slice(0, 16); // 2026-12-09 14:03
  asked = withoutBriefing(asked);
  let entry = `\n## ${when} · ${agent} · session ${String(sessionId).slice(0, 8)}\n\n`;
  if (asked) entry += `**Asked**\n\n${quote(asked)}\n\n`;
  if (answer) entry += `**Answer**\n\n${quote(answer)}\n`;
  else if (screen) entry += `**Screen at end of turn**\n\n\`\`\`\n${clip(screen)}\n\`\`\`\n`;
  else return;
  fs.appendFileSync(p.journal, entry);
}

/** The opening lines every agent gets with its first task, whatever the model. */
const BRIEFING =
  '[Roost] Shared notes for this task live in .roost/: task.md (goal, plan, decisions, current state, next steps) ' +
  'and journal.md (earlier turns, possibly by other agents). Read both before you start. Before you finish each turn, ' +
  'update task.md so another agent could continue from it, and save outputs worth keeping in .roost/artifacts/.';

function briefing(goal) {
  return BRIEFING + '\n\n' + goal;
}

const HANDOFF_MARK = '[Roost hand-off]';
const HANDOFF_END = '[End of hand-off]';

/**
 * The task itself, without what Roost put in front of it: the briefing is the
 * same every time, and a hand-off message repeats where things stood.
 */
function withoutBriefing(text) {
  let t = String(text || '');
  if (t.startsWith(BRIEFING)) t = t.slice(BRIEFING.length).replace(/^\s+/, '');
  // Roost's own blocks: [Roost hand-off] … [End of hand-off], [Roost subtask] … [End of subtask].
  const m = /^\[Roost (hand-off|subtask)\]\n[\s\S]*?\n\[End of \1\]\s*/.exec(t);
  if (m) t = t.slice(m[0].length);
  return t;
}

function run(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch {
    return '';
  }
}

/** The newest journal entry's answer (or screen), shortened. */
function lastAnswer(cwd) {
  let text = '';
  try {
    text = fs.readFileSync(taskPaths(cwd).journal, 'utf8');
  } catch {
    return '';
  }
  const entries = text.split(/\n(?=## )/).slice(1);
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = /\*\*(?:Answer|Screen at end of turn)\*\*\n\n([\s\S]*)/.exec(entries[i]);
    if (!m) continue;
    const body = m[1]
      .split('\n')
      .map((l) => l.replace(/^> ?/, ''))
      .filter((l) => !l.startsWith('```'))
      .join('\n')
      .trim();
    return body.length > 1200 ? body.slice(0, 1200) + ' …' : body;
  }
  return '';
}

/**
 * The first message for an agent taking over a task from another one: who had
 * it, how the last turn ended, what the folder looks like now, and what to do.
 * (Every agent's first message also gets the general briefing in front.)
 */
function handoffMessage(cwd, { from, note }) {
  const lines = [HANDOFF_MARK, `You are taking over this task from ${from}. Its notes and history are in .roost/task.md and .roost/journal.md.`];
  const answer = lastAnswer(cwd);
  if (answer) lines.push('', `How ${from}'s last turn ended:`, answer);
  const branch = run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch) {
    const status = run(cwd, ['status', '--short']).split('\n').filter(Boolean);
    const commits = run(cwd, ['log', '--oneline', '-3']);
    lines.push('', `Git: branch ${branch}.`);
    if (status.length) lines.push('Uncommitted changes:', ...status.slice(0, 25).map((l) => '  ' + l), ...(status.length > 25 ? [`  … and ${status.length - 25} more`] : []));
    else lines.push('No uncommitted changes.');
    if (commits) lines.push('Recent commits:', ...commits.split('\n').map((l) => '  ' + l));
  }
  lines.push(HANDOFF_END, '', (note || '').trim() || 'Continue the task from where it stands.');
  return lines.join('\n');
}

/**
 * The opening of a subtask's first message: which task it belongs to, where
 * that task's notes are, and how its work gets back.
 */
function subtaskMessage({ parentTitle, parentAgent, parentCwd, branch, baseBranch }, goal) {
  return [
    '[Roost subtask]',
    `This is a subtask of "${parentTitle}", which ${parentAgent} is working on in ${parentCwd}.`,
    `The overall task's notes are in ${path.join(parentCwd, DIR, 'task.md')}: read them for context, but don't edit anything in that folder.`,
    branch
      ? `You work in your own copy on branch ${branch}${baseBranch ? `, started from ${baseBranch}` : ''}. Do only this part and keep your own .roost/task.md current.`
      : 'Do only this part and keep your own .roost/task.md current.',
    'When you finish, say clearly what you changed. Roost commits your work and merges it into the main task when asked.',
    '[End of subtask]',
    '',
    goal,
  ].join('\n');
}

/**
 * Write .roost/subtasks.md in the parent's folder: Roost's own overview of the
 * subtasks, so the agent on the main task (and whoever continues it) can see them.
 */
function writeSubtasks(cwd, rows) {
  const p = taskPaths(cwd);
  if (!fs.existsSync(p.dir)) return;
  const file = path.join(p.dir, 'subtasks.md');
  if (!rows.length) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* none */
    }
    return;
  }
  let out = '# Subtasks\n\nWritten by Roost. Each subtask runs in its own folder and branch; finished work is merged into this task with `roost session merge <id>` or from the app.\n';
  for (const r of rows) {
    out += `\n## ${r.title}\n\n`;
    out += `- Session: ${r.id.slice(0, 8)} · ${r.agent} · ${r.state}\n`;
    if (r.branch) out += `- Branch: ${r.branch}\n`;
    out += `- Folder: ${r.cwd}\n`;
    if (r.goal) out += `- Asked: ${r.goal.replace(/\s+/g, ' ').slice(0, 300)}\n`;
    const answer = lastAnswer(r.cwd);
    if (answer) out += `\n${quote(answer)}\n`;
  }
  fs.writeFileSync(file, out);
}

/** A short note in the journal, for events rather than agent turns. */
function journalNote(cwd, heading, body) {
  const p = taskPaths(cwd);
  if (!fs.existsSync(p.dir)) return;
  const when = new Date().toLocaleString('sv-SE', { hour12: false }).slice(0, 16);
  fs.appendFileSync(p.journal, `\n## ${when} · ${heading}\n` + ((body || '').trim() ? `\n${quote(body)}\n` : ''));
}

/** Record a hand-off between agents in the journal. */
function journalHandoff(cwd, { from, to, note }) {
  const p = taskPaths(cwd);
  if (!fs.existsSync(p.dir)) return;
  const when = new Date().toLocaleString('sv-SE', { hour12: false }).slice(0, 16);
  fs.appendFileSync(p.journal, `\n## ${when} · Handed off from ${from} to ${to}\n` + ((note || '').trim() ? `\n${quote(note)}\n` : ''));
}

module.exports = { DIR, taskPaths, ensureTaskFolder, appendJournal, briefing, withoutBriefing, handoffMessage, journalHandoff, subtaskMessage, writeSubtasks, journalNote, lastAnswer };
