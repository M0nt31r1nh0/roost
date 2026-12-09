'use strict';
// Roost desktop shell. Starts (or reuses) the background daemon that owns the
// agent sessions, then shows the UI. Closing the window or quitting the app
// leaves sessions running; "Quit and Stop All Sessions" ends them.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { daemonBuildHash } = require('./daemon/version');

const ROOST_HOME = process.env.ROOST_HOME || path.join(os.homedir(), '.roost');
const DAEMON_FILE = path.join(ROOST_HOME, 'daemon.json');
const DAEMON_ENTRY = path.join(__dirname, 'daemon', 'index.js');
const BUILD = daemonBuildHash();

let win = null;
let daemon = null; // { port, token, pid }
let pendingDeepLink = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const link = argv.find((a) => a.startsWith('roost://'));
    if (link) handleDeepLink(link);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.setAsDefaultProtocolClient('roost');
app.on('open-url', (e, url) => {
  e.preventDefault();
  handleDeepLink(url);
});

function handleDeepLink(url) {
  if (win && win.webContents && !win.webContents.isLoading()) {
    win.webContents.send('roost:deep-link', url);
    win.show();
    win.focus();
  } else pendingDeepLink = url;
}

// ------------------------------------------------------------------ daemon

function readDaemonFile() {
  try {
    return JSON.parse(fs.readFileSync(DAEMON_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function health(info) {
  if (!info) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/api/health`, {
      headers: { 'X-Roost-Token': info.token },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// The daemon runs on the bundled "Roost Helper" executable. Helper apps are
// background-only (LSUIElement), so macOS does not mistake the long-lived
// daemon for the Roost app itself; running it on the main executable made
// Launch Services treat it as an already-open, window-less Roost.
function daemonRuntime() {
  if (process.platform === 'darwin' && app.isPackaged) {
    const name = app.getName() + ' Helper';
    const helper = path.join(path.dirname(process.execPath), '..', 'Frameworks', name + '.app', 'Contents', 'MacOS', name);
    if (fs.existsSync(helper)) return helper;
  }
  return process.execPath;
}

function spawnDaemon() {
  fs.mkdirSync(ROOST_HOME, { recursive: true });
  const log = path.join(ROOST_HOME, 'daemon.log');
  const runtime = daemonRuntime();
  const helperApp = path.resolve(runtime, '..', '..', '..');
  if (runtime !== process.execPath && helperApp.endsWith('.app')) {
    // Start the helper through Launch Services, as an app of its own. A plain
    // child process becomes a "subordinate" of Roost: once Roost quits while
    // the daemon keeps running, macOS goes on treating Roost as open, leaving
    // a ghost Dock tile that swallows the badge of the next Roost window.
    const args = ['-g', '-j', '-n', '--env', 'ELECTRON_RUN_AS_NODE=1', '--env', 'ROOST_HOME=' + ROOST_HOME];
    if (process.env.ROOST_PORT) args.push('--env', 'ROOST_PORT=' + process.env.ROOST_PORT);
    args.push('--stdout', log, '--stderr', log, helperApp, '--args', DAEMON_ENTRY);
    if (spawnSync('/usr/bin/open', args, { stdio: 'ignore' }).status === 0) return null; // pid comes from daemon.json
  }
  const logFd = fs.openSync(log, 'a');
  const child = spawn(runtime, [DAEMON_ENTRY], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ROOST_HOME },
    cwd: os.homedir(),
  });
  child.unref();
  return child.pid;
}

async function waitForDaemon(pid, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const info = readDaemonFile();
    if (info && (!pid || info.pid === pid)) {
      const h = await health(info);
      if (h) return info;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('The Roost daemon did not start. See ' + path.join(ROOST_HOME, 'daemon.log'));
}

async function stopDaemon(info) {
  try {
    await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, { method: 'POST', headers: { 'X-Roost-Token': info.token } });
  } catch {
    /* already gone */
  }
  const until = Date.now() + 5000;
  while (Date.now() < until && (await health(info))) await new Promise((r) => setTimeout(r, 150));
}

async function ensureDaemon() {
  const info = readDaemonFile();
  const h = await health(info);
  if (h) {
    // Replace an out-of-date daemon only when that cannot interrupt work.
    if (h.build === BUILD || h.running > 0) return info;
    await stopDaemon(info);
  }
  const pid = spawnDaemon();
  return waitForDaemon(pid);
}

// ------------------------------------------------------------------ window

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 560,
    title: 'Roost',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 22, y: 24 },
    backgroundColor: '#000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => win.show());
  // Development aid: ROOST_SCREENSHOT=/path.png captures the window after load.
  if (process.env.ROOST_SCREENSHOT) {
    win.webContents.once('did-finish-load', () =>
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.ROOST_SCREENSHOT, img.toPNG());
      }, +process.env.ROOST_SCREENSHOT_DELAY || 4000),
    );
  }
  win.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      win.webContents.send('roost:deep-link', pendingDeepLink);
      pendingDeepLink = null;
    }
  });
  // Links clicked in terminals or panels open in the user's browser, never in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  win.on('focus', () => win.webContents.send('roost:focus', true));
  win.on('blur', () => win.webContents.send('roost:focus', false));
  win.on('closed', () => {
    win = null;
  });
}

// ------------------------------------------------------------------ IPC

ipcMain.handle('roost:daemon', async () => {
  daemon = await ensureDaemon();
  return { port: daemon.port, token: daemon.token, home: ROOST_HOME };
});

ipcMain.handle('roost:pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Add a project folder' });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('roost:reveal', (_e, p) => {
  if (typeof p === 'string' && fs.existsSync(p)) shell.showItemInFolder(p);
});

ipcMain.handle('roost:open-path', (_e, p) => {
  if (typeof p === 'string' && fs.existsSync(p)) return shell.openPath(p);
});

ipcMain.handle('roost:open-in', (_e, { app: appName, dir }) => {
  if (typeof dir !== 'string' || !fs.existsSync(dir)) return 'Folder not found';
  return new Promise((resolve) => {
    const child = spawn('open', ['-a', String(appName || 'Terminal'), dir]);
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve(code === 0 ? null : err.trim() || `Could not open ${appName}`));
  });
});

ipcMain.handle('roost:open-external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
});

ipcMain.on('roost:badge', (_e, n) => {
  if (app.dock) app.dock.setBadge(n > 0 ? String(n) : '');
});

ipcMain.on('roost:attention', () => {
  if (app.dock && win && !win.isFocused()) app.dock.bounce('informational');
});

ipcMain.handle('roost:focus-window', () => {
  if (win) {
    win.show();
    win.focus();
  }
});

ipcMain.handle('roost:install-cli', () => installCli());

ipcMain.handle('roost:restart-daemon', async () => {
  const info = readDaemonFile();
  if (info) await stopDaemon(info);
  daemon = await waitForDaemon(spawnDaemon());
  return { port: daemon.port, token: daemon.token, home: ROOST_HOME };
});

function cliWrapperPath() {
  return app.isPackaged ? path.join(process.resourcesPath, 'cli', 'roost') : path.join(__dirname, '..', 'cli', 'roost');
}

async function installCli() {
  const target = cliWrapperPath();
  const binDir = path.join(os.homedir(), '.local', 'bin');
  const link = path.join(binDir, 'roost');
  try {
    fs.mkdirSync(binDir, { recursive: true });
    try {
      const st = fs.lstatSync(link);
      if (!st.isSymbolicLink()) return { ok: false, message: `${link} already exists and is not a Roost link; left it unchanged.` };
      fs.unlinkSync(link);
    } catch {
      /* no existing link */
    }
    fs.symlinkSync(target, link);
    const onPath = String(process.env.PATH || '').split(':').includes(binDir);
    return {
      ok: true,
      message: `Installed ${link}.` + (onPath ? '' : ` Add ${binDir} to your PATH to use \`roost\` from any terminal.`),
    };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

// ------------------------------------------------------------------ menu

function send(channel) {
  if (win) win.webContents.send(channel);
}

function buildMenu() {
  const template = [
    {
      label: 'Roost',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: () => send('roost:open-settings') },
        {
          label: 'Install Command Line Tool…',
          click: async () => {
            const r = await installCli();
            dialog.showMessageBox(win, { type: r.ok ? 'info' : 'warning', message: r.ok ? 'Command line tool installed' : 'Could not install', detail: r.message });
          },
        },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit Roost (keep sessions running)', accelerator: 'Cmd+Q', click: () => app.quit() },
        {
          label: 'Quit and Stop All Sessions',
          accelerator: 'Cmd+Shift+Q',
          click: async () => {
            const r = await dialog.showMessageBox(win, {
              type: 'warning',
              buttons: ['Stop All and Quit', 'Cancel'],
              defaultId: 1,
              cancelId: 1,
              message: 'Stop every running agent session?',
              detail: 'Running agents are ended. Sessions stay in the list and can be resumed later.',
            });
            if (r.response === 0) {
              const info = readDaemonFile();
              if (info) await stopDaemon(info);
              app.quit();
            }
          },
        },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Session', accelerator: 'Cmd+N', click: () => send('roost:new-session') },
        { label: 'Add Project…', accelerator: 'Cmd+O', click: () => send('roost:add-project') },
        { label: 'Import Claude Code Sessions…', click: () => send('roost:import') },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Command Palette', accelerator: 'Cmd+K', click: () => send('roost:palette') },
        { label: 'Grid View', accelerator: 'Cmd+G', click: () => send('roost:grid') },
        { label: 'Chat Map', accelerator: 'Cmd+J', click: () => send('roost:map') },
        { label: 'Toggle Side Panel', accelerator: 'Cmd+B', click: () => send('roost:toggle-panel') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------ lifecycle

app.whenReady().then(() => {
  app.setAboutPanelOptions({ applicationName: 'Roost', applicationVersion: app.getVersion(), credits: 'Local workspace for AI coding-agent sessions.' });
  if (!app.isPackaged && app.dock) {
    const icon = path.join(__dirname, '..', 'build', 'icon.png');
    if (fs.existsSync(icon)) app.dock.setIcon(nativeImage.createFromPath(icon));
  }
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (!win) createWindow();
    else win.show();
  });
});

// Closing the last window quits the UI only; the daemon keeps sessions alive.
app.on('window-all-closed', () => app.quit());
