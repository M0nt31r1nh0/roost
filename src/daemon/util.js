'use strict';
// Small shared helpers for the Roost daemon.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

const ROOST_HOME = process.env.ROOST_HOME || path.join(os.homedir(), '.roost');

const paths = {
  home: ROOST_HOME,
  state: path.join(ROOST_HOME, 'state.json'),
  daemon: path.join(ROOST_HOME, 'daemon.json'),
  logs: path.join(ROOST_HOME, 'logs'),
  bin: path.join(ROOST_HOME, 'bin'),
  hookScript: path.join(ROOST_HOME, 'bin', 'roost-hook'),
  claudeSettings: path.join(ROOST_HOME, 'claude-settings.json'),
  daemonLog: path.join(ROOST_HOME, 'daemon.log'),
  defaultWorktrees: path.join(ROOST_HOME, 'worktrees'),
  // Folder holding the `roost` CLI: the repo's cli/ in development, the app's
  // Resources/cli when packaged (this file is then in Resources/app.asar/src/daemon).
  cliDir: [path.resolve(__dirname, '../../cli'), path.resolve(__dirname, '../../../cli')].find((d) => fs.existsSync(path.join(d, 'roost'))) || null,
};

function ensureDirs() {
  for (const d of [paths.home, paths.logs, paths.bin]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // Session logs, state and worktrees (copies of your code) live here: keep
  // them away from other accounts on this Mac.
  try {
    fs.chmodSync(paths.home, 0o700);
  } catch {
    /* not ours to change */
  }
}

function newId(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

function uuid() {
  return crypto.randomUUID();
}

/** Quote a string for POSIX sh. */
function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function slugify(text, max = 4) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, max);
  return words.join('-').slice(0, 40) || 'session';
}

function writeFileAtomic(file, data, mode) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: 60000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else resolve({ stdout, stderr });
    });
  });
}

/**
 * Resolve the user's login-shell environment. GUI apps launched from Finder
 * get a minimal PATH, so agents like `claude` would not be found otherwise.
 */
function resolveLoginEnv() {
  const shell = process.env.SHELL || '/bin/zsh';
  const marker = '__ROOST_ENV_BEGIN__';
  try {
    const out = execFileSync(shell, ['-ilc', `printf '${marker}'; env -0`], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...withoutHostSession(process.env), ROOST_ENV_PROBE: '1' },
    });
    const body = out.slice(out.indexOf(marker) + marker.length);
    const env = {};
    for (const kv of body.split('\0')) {
      const i = kv.indexOf('=');
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    if (env.PATH) return clean(env);
  } catch {
    /* fall through */
  }
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')];
  return clean({ ...withoutHostSession(process.env), PATH: [process.env.PATH || '/usr/bin:/bin', ...extra].join(':') });

  function clean(env) {
    env = withoutHostSession(env);
    for (const k of Object.keys(env)) {
      if (k.startsWith('ELECTRON_') || k.startsWith('ROOST_') || k === 'SHLVL' || k === '_' || k === 'OLDPWD') delete env[k];
    }
    if (!env.SHELL) env.SHELL = shell;
    if (!env.LANG) env.LANG = 'en_US.UTF-8';
    return env;
  }
}

/**
 * Drop the variables a coding agent sets for the programs it runs, such as
 * CLAUDECODE or CODEX_THREAD_ID. When Roost is started from inside an agent's
 * session, agents launched by Roost would otherwise act as that session's
 * helpers (Claude Code then keeps no conversation of its own). Settings a user
 * chooses, such as CLAUDE_CONFIG_DIR or CODEX_HOME, are kept; the login shell
 * puts back anything else the user's own profile sets.
 */
function withoutHostSession(src) {
  const env = { ...src };
  const keep = new Set(['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
  const insideClaude = 'CLAUDECODE' in env || 'CLAUDE_CODE_ENTRYPOINT' in env;
  for (const k of Object.keys(env)) {
    if (keep.has(k)) continue;
    if (
      (insideClaude && (k.startsWith('CLAUDE') || k === 'AI_AGENT' || k === '__CFBundleIdentifier')) ||
      k.startsWith('CODEX_COMPANION_') ||
      k === 'CODEX_THREAD_ID' ||
      k.startsWith('CODEX_SANDBOX') ||
      k.startsWith('CODEX_MANAGED_BY')
    )
      delete env[k];
  }
  return env;
}

function which(bin, envPath) {
  for (const dir of String(envPath || '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* not here */
    }
  }
  return null;
}

/** Strip ANSI/VT escape sequences, for plain-text output in the CLI. */
function stripAnsi(s) {
  let row = null; // last absolute cursor row, to tell a new line from a jump along one
  return String(s)
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    // TUIs move the cursor instead of printing spaces and newlines; keep the layout.
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(+n || 1, 200)))
    .replace(/\x1b\[(\d*)(?:;\d*)?[Hf]/g, (_m, r) => (r === row ? ' ' : ((row = r), '\n')))
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '')
    .replace(/\x1b[=>78DEHMNOZc]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

module.exports = { paths, ensureDirs, newId, uuid, shq, slugify, writeFileAtomic, run, resolveLoginEnv, which, stripAnsi };
