// Terminal sessions: local shells (node-pty) and SSH shells (ssh2).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function exists(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }

function listShells() {
  const shells = [];
  const add = (name, file, args = []) => { if (!shells.some((s) => s.path === file)) shells.push({ name, path: file, args }); };
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pwsh = path.join(pf, 'PowerShell', '7', 'pwsh.exe');
    if (exists(pwsh)) add('PowerShell 7', pwsh);
    add('Windows PowerShell', path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    add('Command Prompt', path.join(root, 'System32', 'cmd.exe'));
    const gitBash = path.join(pf, 'Git', 'bin', 'bash.exe');
    if (exists(gitBash)) add('Git Bash', gitBash, ['--login', '-i']);
    const wsl = path.join(root, 'System32', 'wsl.exe');
    if (exists(wsl)) add('WSL', wsl);
  } else {
    const login = process.env.SHELL;
    if (login && exists(login)) add(path.basename(login), login, ['-l']);
    let listed = [];
    try { listed = fs.readFileSync('/etc/shells', 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/')); } catch (_) {}
    const seen = new Set(shells.map((s) => s.name));
    for (const file of listed) {
      const name = path.basename(file);
      if (seen.has(name) || name === 'sh' || name === 'dash' || name === 'rbash' || !exists(file)) continue;
      seen.add(name);
      add(name, file, ['-l']);
    }
    if (!shells.length) add('sh', '/bin/sh');
  }
  return shells;
}

function fingerprint(keyBuffer) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
}

function expandHome(p) {
  return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

class SessionManager {
  /**
   * deps.send(channel, ...args)            push an event to the window
   * deps.store                             Store instance (knownHosts)
   * deps.confirmHostKey({host, fingerprint, previous}) -> Promise<boolean>
   */
  constructor(deps) {
    this.deps = deps;
    this.sessions = new Map();
    this.nextId = 1;
  }

  createLocal({ shellPath, args, cols, rows, cwd, command }) {
    const pty = require('@lydell/node-pty');
    let file; let argv; let title;
    if (command && command.length) {
      [file, ...argv] = command;
      title = path.basename(file);
    } else {
      const shells = listShells();
      const chosen = shells.find((s) => s.path === shellPath) || shells[0];
      file = chosen.path; argv = args || chosen.args; title = chosen.name;
    }
    const id = this.nextId++;
    const env = { ...process.env, TERM_PROGRAM: 'axion', COLORTERM: 'truecolor' };
    const proc = pty.spawn(file, argv, {
      name: 'xterm-256color', cols: cols || 80, rows: rows || 24,
      cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env,
    });
    proc.onData((data) => this.deps.send('session:data', id, data));
    proc.onExit(({ exitCode }) => { this.sessions.delete(id); this.deps.send('session:exit', id, { code: exitCode }); });
    this.sessions.set(id, {
      write: (d) => proc.write(d),
      resize: (c, r) => { try { proc.resize(c, r); } catch (_) {} },
      kill: () => { try { proc.kill(); } catch (_) {} },
    });
    return { id, title };
  }

  createSsh({ host, password, passphrase, cols, rows }) {
    const { Client } = require('ssh2');
    const port = Number(host.port) || 22;
    const hostKeyId = `${host.host}:${port}`;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const conn = new Client();
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } conn.end(); };

      const config = {
        host: host.host, port, username: host.username,
        readyTimeout: 20000, keepaliveInterval: 15000,
        hostVerifier: (key, verify) => {
          const fp = fingerprint(key);
          const known = this.deps.store.get('knownHosts') || {};
          if (known[hostKeyId] === fp) return verify(true);
          Promise.resolve(this.deps.confirmHostKey({ host: hostKeyId, fingerprint: fp, previous: known[hostKeyId] || null }))
            .then((ok) => {
              if (ok) this.deps.store.set('knownHosts', { ...known, [hostKeyId]: fp });
              verify(!!ok);
            })
            .catch(() => verify(false));
        },
      };
      try {
        if (host.auth === 'key') {
          config.privateKey = fs.readFileSync(expandHome(host.keyPath));
          if (passphrase) config.passphrase = passphrase;
        } else if (host.auth === 'agent') {
          config.agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
          if (!config.agent) throw new Error('No SSH agent is running (SSH_AUTH_SOCK is not set).');
        } else {
          config.password = password || '';
          config.tryKeyboard = true;
        }
      } catch (err) { return reject(err); }

      conn.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => password || '')));
      conn.on('ready', () => {
        conn.shell({ term: 'xterm-256color', cols: cols || 80, rows: rows || 24 }, (err, stream) => {
          if (err) return fail(err);
          settled = true;
          stream.on('data', (d) => this.deps.send('session:data', id, d.toString('utf8')));
          stream.stderr.on('data', (d) => this.deps.send('session:data', id, d.toString('utf8')));
          stream.on('close', () => { conn.end(); });
          this.sessions.set(id, {
            write: (d) => stream.write(d),
            resize: (c, r) => stream.setWindow(r, c, 0, 0),
            kill: () => conn.end(),
          });
          resolve({ id, title: host.name || `${host.username}@${host.host}` });
        });
      });
      conn.on('error', (err) => {
        if (!settled) return fail(err);
        this.deps.send('session:data', id, `\r\n\x1b[31m[ssh error: ${err.message}]\x1b[0m\r\n`);
      });
      conn.on('close', () => {
        if (this.sessions.delete(id)) this.deps.send('session:exit', id, { code: null, ssh: true });
        else if (!settled) fail(new Error('Connection closed before the session started.'));
      });
      try { conn.connect(config); } catch (err) { fail(err); }
    });
  }

  write(id, data) { const s = this.sessions.get(id); if (s) s.write(data); }
  resize(id, cols, rows) { const s = this.sessions.get(id); if (s && cols > 0 && rows > 0) s.resize(cols, rows); }
  kill(id) { const s = this.sessions.get(id); if (s) s.kill(); }
  killAll() { for (const s of this.sessions.values()) s.kill(); }
}

module.exports = { SessionManager, listShells, fingerprint };
