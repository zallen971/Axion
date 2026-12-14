// Optional settings sync through a folder the user picks (for example one kept in step by a cloud drive).
const fs = require('fs');
const path = require('path');

const FILE = 'axion-sync.json';
const LISTS = ['hosts', 'snippets', 'profiles'];
const SETTINGS = ['theme', 'fontSize', 'fontFamily', 'keybindings', 'restore', 'gpu', 'shellIntegration'];

class Sync {
  constructor(store, onImport) { this.store = store; this.onImport = onImport; this.watching = null; }
  dir() { return (this.store.get('settings') || {}).syncDir || ''; }
  file() { return path.join(this.dir(), FILE); }

  // Writes the shared data. Secrets, trusted host keys and window layout never leave this machine.
  push() {
    if (!this.dir()) return;
    const settings = this.store.get('settings') || {};
    const data = { settings: {} };
    for (const k of LISTS) data[k] = this.store.get(k) || [];
    for (const k of SETTINGS) if (settings[k] !== undefined) data.settings[k] = settings[k];
    const updatedAt = Date.now();
    try {
      fs.mkdirSync(this.dir(), { recursive: true });
      fs.writeFileSync(this.file() + '.tmp', JSON.stringify({ updatedAt, data }, null, 2));
      fs.renameSync(this.file() + '.tmp', this.file());
      this.store.set('syncedAt', updatedAt);
    } catch (_) { /* folder unavailable: try again on the next change */ }
  }

  // Loads the shared data when it is newer than what this machine last saw. Returns true if anything changed.
  pull() {
    if (!this.dir()) return false;
    let remote;
    try { remote = JSON.parse(fs.readFileSync(this.file(), 'utf8')); } catch (_) { return false; }
    if (!remote || !remote.data || !(remote.updatedAt > (this.store.get('syncedAt') || 0))) return false;
    for (const k of LISTS) if (Array.isArray(remote.data[k])) this.store.set(k, remote.data[k]);
    const settings = { ...(this.store.get('settings') || {}) };
    for (const k of SETTINGS) if (remote.data.settings && remote.data.settings[k] !== undefined) settings[k] = remote.data.settings[k];
    this.store.set('settings', settings);
    this.store.set('syncedAt', remote.updatedAt);
    return true;
  }

  start() {
    this.stop();
    if (!this.dir()) return;
    if (!fs.existsSync(this.file())) this.push();
    else if (this.pull()) this.onImport();
    this.watching = this.file();
    fs.watchFile(this.watching, { interval: 4000 }, () => { if (this.pull()) this.onImport(); });
  }
  stop() { if (this.watching) fs.unwatchFile(this.watching); this.watching = null; }
}

module.exports = { Sync, SYNCED_KEYS: [...LISTS, 'settings'] };
