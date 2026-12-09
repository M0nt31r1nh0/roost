'use strict';
// Discovers existing Claude Code conversations so they can be resumed in Roost.
// Reads ~/.claude/projects (never writes to it).
const fs = require('fs');
const os = require('os');
const path = require('path');

function claudeProjectsDir() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

function readHead(file, bytes = 256 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join(' ');
  }
  return '';
}

function summarize(file) {
  const head = readHead(file);
  const lines = head.split('\n');
  let cwd = null;
  let branch = null;
  let sessionId = path.basename(file, '.jsonl');
  let firstPrompt = null;
  let summary = null;
  let messages = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // last line may be cut off
    }
    if (rec.type === 'summary' && rec.summary && !summary) summary = rec.summary;
    if (rec.cwd && !cwd) cwd = rec.cwd;
    if (rec.gitBranch && !branch) branch = rec.gitBranch;
    if (rec.sessionId) sessionId = rec.sessionId;
    if (rec.type === 'user' || rec.type === 'assistant') messages++;
    if (!firstPrompt && rec.type === 'user' && !rec.isMeta && rec.message) {
      const t = textOf(rec.message.content).trim();
      if (t && !t.startsWith('<') && !t.startsWith('Caveat:')) firstPrompt = t;
    }
  }
  return { sessionId, cwd, branch, firstPrompt, summary, messages };
}

function listClaudeSessions({ days = 30, limit = 300 } = {}) {
  const base = claudeProjectsDir();
  const cutoff = Date.now() - days * 86400000;
  const found = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(base);
  } catch {
    return [];
  }
  for (const d of dirs) {
    const dir = path.join(base, d);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (st.mtimeMs < cutoff || st.size < 200) continue;
      found.push({ file, mtime: st.mtimeMs, size: st.size });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const f of found.slice(0, limit)) {
    try {
      const s = summarize(f.file);
      if (!s.cwd || s.messages === 0) continue;
      out.push({ ...s, updatedAt: f.mtime, size: f.size, title: (s.summary || s.firstPrompt || 'Untitled conversation').replace(/\s+/g, ' ').slice(0, 120) });
    } catch {
      /* unreadable file */
    }
  }
  return out;
}

module.exports = { listClaudeSessions, claudeProjectsDir };
