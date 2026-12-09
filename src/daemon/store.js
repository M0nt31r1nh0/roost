'use strict';
// JSON-file persistence for projects, sessions and settings.
const fs = require('fs');
const { paths, writeFileAtomic, newId } = require('./util');

const DEFAULT_SETTINGS = {
  defaultAgent: 'claude',
  worktreeRoot: paths.defaultWorktrees,
  useWorktreeByDefault: true,
  notifications: true,
  notificationSound: true,
  editor: 'Visual Studio Code',
  terminalApp: 'Terminal',
  fontSize: 13,
};

class Store {
  constructor(file = paths.state) {
    this.file = file;
    this.data = { version: 1, projects: [], sessions: [], settings: { ...DEFAULT_SETTINGS } };
    this._timer = null;
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = {
        version: 1,
        projects: Array.isArray(raw.projects) ? raw.projects : [],
        sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
      };
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Keep a copy of an unreadable file instead of silently overwriting it.
        try {
          fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now());
        } catch {
          /* ignore */
        }
      }
    }
    return this;
  }

  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.saveNow(), 150);
  }

  saveNow() {
    clearTimeout(this._timer);
    writeFileAtomic(this.file, JSON.stringify(this.data, null, 2), 0o600);
  }

  get projects() {
    return this.data.projects;
  }
  get sessions() {
    return this.data.sessions;
  }
  get settings() {
    return this.data.settings;
  }

  project(id) {
    return this.data.projects.find((p) => p.id === id) || null;
  }
  session(id) {
    return this.data.sessions.find((s) => s.id === id) || null;
  }

  addProject(p) {
    const project = {
      id: newId(),
      name: p.name,
      path: p.path,
      isGit: !!p.isGit,
      defaultAgent: p.defaultAgent || null,
      setupScript: p.setupScript || '',
      pinned: false,
      addedAt: Date.now(),
    };
    this.data.projects.push(project);
    this.save();
    return project;
  }

  updateSettings(patch) {
    for (const [k, v] of Object.entries(patch || {})) {
      if (k in DEFAULT_SETTINGS) this.data.settings[k] = v;
    }
    this.save();
    return this.data.settings;
  }
}

module.exports = { Store, DEFAULT_SETTINGS };
