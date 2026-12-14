// Small JSON-file store for hosts, snippets, settings and trusted SSH host keys.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  hosts: [],
  snippets: [],
  knownHosts: {},
  settings: { theme: 'dark', fontSize: 13, defaultShell: '' },
};

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'data.json');
    this.data = JSON.parse(JSON.stringify(DEFAULTS));
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      Object.assign(this.data, saved);
      this.data.settings = { ...DEFAULTS.settings, ...(saved.settings || {}) };
    } catch (_) { /* first run or unreadable file: start from defaults */ }
  }
  get(key) { return this.data[key]; }
  set(key, value) {
    this.data[key] = value;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store };
