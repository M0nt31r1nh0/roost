'use strict';
// Coding-agent definitions: how each CLI is detected, launched and resumed.
// Roost never changes an agent's own config; models, auth and permissions stay
// in each agent's settings. It only adds per-session status hooks where the
// agent supports injecting them from the command line.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shq, which, paths, writeFileAtomic } = require('./util');
const { briefing } = require('./task');

const AGENTS = {
  claude: { id: 'claude', label: 'Claude Code', bin: 'claude', hooks: true, install: 'npm install -g @anthropic-ai/claude-code' },
  codex: { id: 'codex', label: 'Codex', bin: 'codex', hooks: true, install: 'npm install -g @openai/codex' },
  gemini: { id: 'gemini', label: 'Gemini CLI', bin: 'gemini', hooks: false, install: 'npm install -g @google/gemini-cli' },
  cursor: { id: 'cursor', label: 'Cursor Agent', bin: 'cursor-agent', hooks: false, install: 'curl https://cursor.com/install -fsS | bash' },
  pi: { id: 'pi', label: 'Pi', bin: 'pi', hooks: false, install: null },
  shell: { id: 'shell', label: 'Shell', bin: null, hooks: false, install: null },
};

function detectAgents(envPath) {
  return Object.values(AGENTS).map((a) => ({
    id: a.id,
    label: a.label,
    bin: a.bin,
    install: a.install,
    path: a.bin ? which(a.bin, envPath) : process.env.SHELL || '/bin/zsh',
    installed: a.bin ? !!which(a.bin, envPath) : true,
  }));
}

/** Write the hook relay script and the Claude Code settings file that uses it. */
function installHookFiles() {
  const script = `#!/bin/sh
# Relays coding-agent hook events to the local Roost daemon.
# Does nothing outside a Roost session.
[ -n "$ROOST_SESSION_ID" ] && [ -n "$ROOST_PORT" ] && [ -n "$ROOST_TOKEN" ] || exit 0
ev="\${1:-event}"
if [ -n "$2" ]; then data="$2"; else data=$(cat 2>/dev/null); fi
# The token reaches curl through a config on file descriptor 3, not its
# arguments, so it never shows in the process list.
printf '%s' "$data" | curl -s -m 3 -X POST -K /dev/fd/3 -H 'Content-Type: application/json' \\
  --data-binary @- "http://127.0.0.1:$ROOST_PORT/api/hooks/$ROOST_SESSION_ID/$ev" >/dev/null 2>&1 3<<EOF
header = "X-Roost-Token: $ROOST_TOKEN"
EOF
exit 0
`;
  writeFileAtomic(paths.hookScript, script, 0o755);
  fs.chmodSync(paths.hookScript, 0o755);

  const cmd = (ev) => [{ type: 'command', command: `${shq(paths.hookScript)} ${ev}`, timeout: 5 }];
  const settings = {
    hooks: {
      SessionStart: [{ hooks: cmd('SessionStart') }],
      UserPromptSubmit: [{ hooks: cmd('UserPromptSubmit') }],
      PreToolUse: [{ matcher: '*', hooks: cmd('PreToolUse') }],
      PostToolUse: [{ matcher: '*', hooks: cmd('PostToolUse') }],
      Notification: [{ hooks: cmd('Notification') }],
      Stop: [{ hooks: cmd('Stop') }],
    },
  };
  writeFileAtomic(paths.claudeSettings, JSON.stringify(settings, null, 2), 0o644);
}

/** True when Claude Code has a stored transcript for this conversation id. */
function claudeTranscriptExists(sessionId) {
  if (!sessionId) return false;
  const base = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  try {
    for (const dir of fs.readdirSync(base)) {
      if (fs.existsSync(path.join(base, dir, sessionId + '.jsonl'))) return true;
    }
  } catch {
    /* no claude history */
  }
  return false;
}

/**
 * Build the shell command line that runs an agent for a session.
 * Returns null for plain shell sessions (the login shell is spawned directly).
 */
function buildCommand(session, { resume = false } = {}) {
  // The first task carries a short briefing about the shared notes in .roost/,
  // so every agent, whichever the model, starts from the same task state.
  const goal = session.goal && !resume ? briefing(session.goal) : '';
  switch (session.agent) {
    case 'claude': {
      const parts = ['claude', '--settings', shq(paths.claudeSettings)];
      if (resume && claudeTranscriptExists(session.agentSessionId)) {
        parts.push('--resume', shq(session.agentSessionId));
      } else {
        parts.push('--session-id', shq(session.agentSessionId));
        if (session.goal) parts.push('--', shq(briefing(session.goal)));
      }
      return parts.join(' ');
    }
    case 'codex': {
      const notify = `notify=[${JSON.stringify(paths.hookScript)}, "codex-notify"]`;
      const parts = ['codex', '-c', shq(notify)];
      if (resume) {
        parts.push('resume');
        if (session.agentSessionId) parts.push(shq(session.agentSessionId));
        else parts.push('--last');
      } else if (goal) parts.push('--', shq(goal));
      return parts.join(' ');
    }
    case 'gemini':
      return goal ? `gemini -i ${shq(goal)}` : resume ? 'gemini --resume latest' : 'gemini';
    case 'cursor':
      return goal ? `cursor-agent ${shq(goal)}` : resume ? 'cursor-agent resume' : 'cursor-agent';
    case 'pi':
      return goal ? `pi ${shq(goal)}` : resume ? 'pi --continue' : 'pi';
    case 'shell':
    default:
      return null;
  }
}

module.exports = { AGENTS, detectAgents, installHookFiles, buildCommand, claudeTranscriptExists };
