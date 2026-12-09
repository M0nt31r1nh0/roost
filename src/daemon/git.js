'use strict';
// Git helpers: status, diffs, commits, branches and worktrees.
const fs = require('fs');
const path = require('path');
const { run } = require('./util');

const git = (cwd, args, opts) => run('git', ['-C', cwd, ...args], opts).then((r) => r.stdout);

async function isRepo(dir) {
  try {
    const out = await git(dir, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

async function repoRoot(dir) {
  return (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
}

async function currentBranch(dir) {
  try {
    return (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  } catch {
    return null;
  }
}

async function defaultBranch(dir) {
  try {
    const ref = (await git(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).trim();
    if (ref) return ref.replace(/^origin\//, '');
  } catch {
    /* no remote HEAD */
  }
  for (const b of ['main', 'master', 'trunk', 'develop']) {
    try {
      await git(dir, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + b]);
      return b;
    } catch {
      /* try next */
    }
  }
  return currentBranch(dir);
}

const STATUS_LABEL = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflict', '?': 'untracked', T: 'type' };

async function status(dir) {
  const out = await git(dir, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all']);
  const entries = out.split('\0');
  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    if (e.startsWith('## ')) {
      const m = e.slice(3).match(/^(.*?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/);
      if (m) {
        branch = m[1].replace(/^No commits yet on /, '');
        upstream = m[2] || null;
        const info = m[3] || '';
        ahead = +(info.match(/ahead (\d+)/) || [0, 0])[1];
        behind = +(info.match(/behind (\d+)/) || [0, 0])[1];
      }
      continue;
    }
    const x = e[0];
    const y = e[1];
    let file = e.slice(3);
    let from = null;
    if (x === 'R' || x === 'C') from = entries[++i];
    const code = x === '?' ? '?' : x !== ' ' ? x : y;
    files.push({ path: file, from, x, y, code, label: STATUS_LABEL[code] || code, staged: x !== ' ' && x !== '?', untracked: x === '?' });
  }
  return { branch, upstream, ahead, behind, files };
}

async function diffFile(dir, file, { untracked = false } = {}) {
  const abs = path.join(dir, file);
  if (untracked) {
    try {
      const st = fs.statSync(abs);
      if (st.size > 1024 * 1024) return { diff: '', tooLarge: true };
    } catch {
      return { diff: '' };
    }
    try {
      return { diff: await git(dir, ['diff', '--no-color', '--no-index', '--', '/dev/null', file]) };
    } catch (e) {
      // `git diff --no-index` exits 1 when there are differences.
      return { diff: e.stdout || '' };
    }
  }
  let diff = '';
  try {
    diff = await git(dir, ['diff', '--no-color', 'HEAD', '--', file]);
  } catch {
    diff = await git(dir, ['diff', '--no-color', '--cached', '--', file]).catch(() => '');
  }
  if (diff.length > 2 * 1024 * 1024) return { diff: diff.slice(0, 2 * 1024 * 1024), truncated: true };
  return { diff };
}

async function diffStat(dir) {
  try {
    const out = await git(dir, ['diff', '--shortstat', 'HEAD']);
    const ins = +(out.match(/(\d+) insertion/) || [0, 0])[1];
    const del = +(out.match(/(\d+) deletion/) || [0, 0])[1];
    return { insertions: ins, deletions: del };
  } catch {
    return { insertions: 0, deletions: 0 };
  }
}

async function commitAll(dir, message) {
  if (!message || !message.trim()) throw new Error('A commit message is required');
  await git(dir, ['add', '-A']);
  const out = await git(dir, ['commit', '-m', message]);
  return out.trim();
}

async function log(dir, n = 15) {
  try {
    const out = await git(dir, ['log', `-n${n}`, '--pretty=format:%h%x1f%s%x1f%an%x1f%ct']);
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [hash, subject, author, ts] = l.split('\x1f');
        return { hash, subject, author, time: +ts * 1000 };
      });
  } catch {
    return [];
  }
}

async function createWorktree(repo, dir, branch, base) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repo, ['worktree', 'add', '-b', branch, dir, base || 'HEAD']);
  return { path: dir, branch, base: base || (await currentBranch(repo)) };
}

async function listWorktrees(repo) {
  const out = await git(repo, ['worktree', 'list', '--porcelain']);
  const list = [];
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), branch: null, head: null, bare: false, detached: false, prunable: false };
      list.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'bare') cur.bare = true;
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
  }
  return list;
}

async function worktreeDetails(repo) {
  const list = await listWorktrees(repo);
  const main = list[0] ? list[0].path : repo;
  const base = await defaultBranch(repo);
  let merged = new Set();
  try {
    merged = new Set(
      (await git(repo, ['branch', '--format=%(refname:short)', '--merged', base]))
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  } catch {
    /* no base branch */
  }
  const out = [];
  for (const wt of list) {
    const isMain = wt.path === main;
    let dirty = 0;
    let modified = null;
    if (!wt.prunable && fs.existsSync(wt.path)) {
      try {
        dirty = (await git(wt.path, ['status', '--porcelain'])).split('\n').filter(Boolean).length;
      } catch {
        /* unreadable */
      }
      try {
        modified = fs.statSync(wt.path).mtimeMs;
      } catch {
        /* ignore */
      }
    }
    out.push({ ...wt, isMain, dirty, modified, merged: !!(wt.branch && wt.branch !== base && merged.has(wt.branch)), baseBranch: base });
  }
  return out;
}

async function removeWorktree(repo, dir, { force = false, deleteBranch = false } = {}) {
  const list = await listWorktrees(repo);
  const wt = list.find((w) => w.path === dir);
  if (!wt) throw new Error('Not a worktree of this repository: ' + dir);
  if (list[0] && list[0].path === dir) throw new Error('Refusing to remove the main checkout');
  await git(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), dir]);
  if (deleteBranch && wt.branch) {
    await git(repo, ['branch', force ? '-D' : '-d', wt.branch]).catch(() => {});
  }
  await git(repo, ['worktree', 'prune']).catch(() => {});
  return true;
}

module.exports = { isRepo, repoRoot, currentBranch, defaultBranch, status, diffFile, diffStat, commitAll, log, createWorktree, listWorktrees, worktreeDetails, removeWorktree };
