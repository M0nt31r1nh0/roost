# Roost

Roost is a macOS app for running coding agents side by side: Claude Code,
Codex, Gemini CLI, Cursor Agent, Pi, or a plain shell. Each session is a real
terminal running the agent's own command-line tool. Roost keeps them organized
by project, shows which ones are working or waiting for you, and lets different
agents share the same task.

Everything runs on your Mac. Roost has no account and no server of its own, and
sends nothing anywhere; the agents use your own logins.

## What it does

- **Sessions by project.** Start an agent in a project folder, optionally in its
  own git worktree and branch so several agents can work on one repository
  without touching each other's files. Sessions keep running when you close the
  window; stopped ones can be resumed (Claude Code and Codex continue the same
  conversation).
- **Status at a glance.** The sidebar shows which sessions are working, ready or
  waiting on a prompt, with notifications and a Dock badge.
- **One task, any agent.** Every agent session gets a `.roost/` folder with
  `task.md` (goal, plan, decisions, current state, next steps), `journal.md` (one
  entry per turn: which agent, what was asked, what it answered) and
  `artifacts/`. Each agent is told to read these first and keep `task.md`
  current, so the next agent starts where the last one stopped. `.roost/` is
  kept out of git automatically.
- **Continue with another agent.** Hand a task from one agent to another
  (Claude Code to Codex, or the other way). Roost stops the first agent and
  starts the second in the same folder with a short briefing: the last answer,
  the branch, uncommitted changes and recent commits.
- **Subtasks.** Split part of a task off to another agent. Each subtask gets its
  own worktree and branch from the main task's branch; when it is done, merge
  it back from the app or the CLI. If the changes conflict, Roost names the
  files and leaves both sides untouched.
- **Chat map (⌘J).** See every chat as a graph, grouped by project: hand-offs
  between agents run left to right, subtasks and linked shells branch off the
  chat they came from. Drag out of a chat to start a subtask or continue with
  another agent, right-click for actions, double-click to open, and press
  Delete to remove one (the chats before and after it stay connected).
- **Around the terminal:** git changes, diffs and commits, a file browser, a grid
  of all running terminals, linked shells in a session's folder, a command
  palette, import of recent Claude Code conversations, `roost://session/<id>`
  links and a `roost` command-line tool.

## Install

Requirements: macOS on Apple silicon, and at least one agent installed and
logged in (for example `claude` or `codex`).

### Download

Download the latest `Roost-…-arm64.dmg` from the Releases page and drag Roost
to Applications.

The app is not signed with an Apple Developer ID, so macOS blocks it the first
time. Try to open it once, then go to **System Settings → Privacy & Security**
and click **Open Anyway**. Or run this once:

```sh
xattr -dr com.apple.quarantine /Applications/Roost.app
```

### Build from source

Requires Node.js 20 or later.

```sh
git clone <this repository>
cd roost
npm install
npm start                      # run from source
npx electron-builder --mac     # build dist/mac-arm64/Roost.app and a DMG
codesign --force --deep -s - dist/mac-arm64/Roost.app
```

An app you build yourself opens without the macOS warning.

## How it works

```
Roost.app (window)   ──HTTP + WebSocket──▶  Roost daemon (background, 127.0.0.1 only)
roost CLI            ──HTTP──────────────▶     ├─ one terminal per session (node-pty)
agent hooks          ──HTTP──────────────▶     ├─ git worktrees, diffs, merges
                                               └─ ~/.roost/  state, logs, worktrees
```

- A background daemon owns the terminals, so sessions survive closing the
  window or quitting the app (⌘Q). **Quit and Stop All Sessions** (⇧⌘Q) ends them.
- Status comes from Claude Code hooks (passed per session with `--settings`),
  Codex's `notify` setting, and terminal activity for the other agents. Your own
  agent configuration files are not modified.
- Data lives in `~/.roost`: `state.json`, `daemon.json` (port and access token),
  `logs/` and, by default, `worktrees/`.

## Command-line tool

Install it from **Roost ▸ Install Command Line Tool** (links `~/.local/bin/roost`).
Agents running inside Roost can use it too, without installing it.

```sh
roost session list
roost session new -p ~/code/app -a claude "fix the failing tests"
roost session message <id> "now add a test for it"
roost session output <id>
roost session handoff <id> codex "finish the docs"
roost session new --subtask-of <id> -a codex "add input validation"
roost session merge <id>
roost session stop|resume|archive|delete <id>
```

Run `roost help` for everything.

## Shortcuts

⌘N new session · ⌘K palette · ⌘G grid · ⌘J chat map · ⌘B side panel · ⌘, settings ·
⌘1–9 jump to session · ⌘⌥↑/↓ previous/next · ⌃⇧T linked shell ·
⇧↩ newline in an agent prompt.

## Security

Roost starts programs on your behalf, so its control channel is locked down:

- The daemon listens on `127.0.0.1` only and needs a random token that is
  created at each start and stored in `~/.roost/daemon.json`, readable only by
  you.
- Requests that a web page could send (another `Host`, or an `Origin` from a
  website) are refused, including WebSocket connections.
- Each session's hooks get a token that can only report that session's events.
  It is passed to `curl` through a file descriptor, so it never appears in the
  process list.
- `~/.roost` is readable only by your account.
- The window loads no remote content, runs with context isolation and a
  sandbox, and shows text from agents and repositories as plain text.

Things to keep in mind:

- Agents run with your permissions, exactly as in your own terminal. Agents in
  a Roost session can also use the `roost` CLI to start other sessions (this is
  how subtasks work), so if you rely on an agent's sandbox, note that an agent
  able to reach `127.0.0.1` and read `~/.roost/daemon.json` can start sessions
  outside it.
- Like any git tool, Roost runs `git` in your project folders. Only add folders
  you trust.
- A repository can ship its own `.roost/task.md`, and agents are told to read
  it, the same way they read `AGENTS.md` or `CLAUDE.md`.

To report a security problem, please open a private security advisory on this
repository rather than a public issue.

## Status

Roost is an early version. It has been tested with Claude Code and Codex.
Gemini CLI, Cursor Agent and Pi are supported but not yet tested; for them,
Roost's journal can only record what was asked and how the screen looked at
the end of each turn. Only Apple silicon builds are provided for now.

## License

MIT. See [LICENSE](LICENSE).
