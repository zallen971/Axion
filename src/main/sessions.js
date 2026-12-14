// Terminal sessions: local shells (node-pty) and SSH shells (ssh2), plus SFTP and port forwarding.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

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

// "L 8080 localhost:80" forwards a local port to the far side; "R 9000 localhost:3000" does the reverse.
function parseForwards(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().match(/^([LR])\s+(?:[\w.*-]+:)?(\d+)\s+(\S+):(\d+)$/i);
    if (m) out.push({ kind: m[1].toUpperCase(), port: Number(m[2]), destHost: m[3], destPort: Number(m[4]) });
  }
  return out;
}

// Shell integration files must be real files on disk, not inside the packed app archive.
const SHELL_DIR = path.join(__dirname, '..', 'shell').replace('app.asar', 'app.asar.unpacked');

/** Adjusts how bash and zsh start so they report prompts, commands and folders. */
function withIntegration(file, args, env) {
  const name = path.basename(file).toLowerCase().replace(/\.exe$/, '');
  if (process.platform === 'win32') return { args, env };
  if (name === 'bash') {
    const login = args.includes('-l') || args.includes('--login');
    return { args: ['--init-file', path.join(SHELL_DIR, 'bash-integration.sh')], env: { ...env, ...(login ? { AXION_LOGIN: '1' } : {}) } };
  }
  if (name === 'zsh') {
    return { args, env: { ...env, AXION_USER_ZDOTDIR: env.ZDOTDIR || os.homedir(), ZDOTDIR: path.join(SHELL_DIR, 'zsh') } };
  }
  return { args, env };
}

class SessionManager {
  /**
   * deps.send(channel, ...args)            push an event to the window
   * deps.store                             Store instance (knownHosts, settings)
   * deps.confirmHostKey({host, fingerprint, previous}) -> Promise<boolean>
   * deps.secrets                           optional { get(hostId, kind), set(hostId, kind, value), forget(hostId, kind) }
   */
  constructor(deps) {
    this.deps = deps;
    this.sessions = new Map();
    this.nextId = 1;
  }

  // ---------- local shells ----------

  createLocal({ shellPath, args, cols, rows, cwd, command }) {
    const pty = require('@lydell/node-pty');
    let file; let argv; let title;
    let env = { ...process.env, TERM_PROGRAM: 'axion', COLORTERM: 'truecolor' };
    if (command && command.length) {
      [file, ...argv] = command;
      title = path.basename(file);
    } else {
      const shells = listShells();
      const chosen = shells.find((s) => s.path === shellPath) || shells[0];
      file = chosen.path; argv = args || chosen.args; title = chosen.name;
      const settings = (this.deps.store && this.deps.store.get('settings')) || {};
      if (settings.shellIntegration !== false) ({ args: argv, env } = withIntegration(file, argv, env));
    }
    const id = this.nextId++;
    const proc = pty.spawn(file, argv, {
      name: 'xterm-256color', cols: cols || 80, rows: rows || 24,
      cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env,
    });
    proc.onData((data) => this.deps.send('session:data', id, data));
    proc.onExit(({ exitCode }) => { this.sessions.delete(id); this.deps.send('session:exit', id, { code: exitCode }); });
    this.sessions.set(id, {
      type: 'local', proc, shellName: path.basename(file),
      write: (d) => proc.write(d),
      resize: (c, r) => { try { proc.resize(c, r); } catch (_) {} },
      kill: () => { try { proc.kill(); } catch (_) {} },
    });
    return { id, title };
  }

  /** Folder and foreground program of a local session, where the system can tell us. */
  info(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.type === 'ssh') return { cwd: null, busy: 'SSH connection' };
    let cwd = null;
    try {
      if (process.platform === 'linux') cwd = fs.readlinkSync(`/proc/${s.proc.pid}/cwd`);
      else if (process.platform === 'darwin') {
        const out = execFileSync('lsof', ['-a', '-p', String(s.proc.pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 2000 });
        cwd = (out.split('\n').find((l) => l.startsWith('n')) || '').slice(1) || null;
      }
    } catch (_) {}
    let busy = null;
    if (process.platform !== 'win32') {
      const fg = s.proc.process;
      if (fg && fg !== s.shellName && fg !== `-${s.shellName}`) busy = fg;
    }
    return { cwd, busy };
  }

  // ---------- SSH ----------

  secret(host, kind, given) {
    if (given != null && given !== '') return { value: given, saved: false };
    const saved = host.id && this.deps.secrets ? this.deps.secrets.get(host.id, kind) : null;
    return { value: saved || '', saved: !!saved };
  }

  /** Opens one authenticated connection. `via` is an already-connected jump host connection. */
  connect({ host, password, passphrase, remember }, via, label = '') {
    const { Client } = require('ssh2');
    const port = Number(host.port) || 22;
    const hostKeyId = `${host.host}:${port}`;
    return new Promise((resolve, reject) => {
      const conn = new Client();
      let ready = false;
      const pw = this.secret(host, 'password', password);
      const pp = this.secret(host, 'passphrase', passphrase);
      const fail = (err) => {
        if (ready) return;
        // A saved password that no longer works is dropped, so the next attempt asks again.
        if (err && err.level === 'client-authentication' && pw.saved) this.deps.secrets.forget(host.id, 'password');
        const e = new Error(label + ((err && err.message) || 'Connection failed.'));
        conn.end();
        reject(e);
      };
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
          if (pp.value) config.passphrase = pp.value;
        } else if (host.auth === 'agent') {
          config.agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
          if (!config.agent) throw new Error('No SSH agent is running (SSH_AUTH_SOCK is not set).');
        } else {
          config.password = pw.value;
          config.tryKeyboard = true;
        }
      } catch (err) { return reject(new Error(label + err.message)); }

      conn.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => pw.value)));
      conn.on('ready', () => {
        ready = true;
        if (remember && host.id && this.deps.secrets) {
          if (host.auth === 'password' && password) this.deps.secrets.set(host.id, 'password', password);
          if (host.auth === 'key' && passphrase) this.deps.secrets.set(host.id, 'passphrase', passphrase);
        }
        resolve(conn);
      });
      conn.on('error', fail);
      conn.on('close', () => fail(new Error('Connection closed before sign-in finished.')));

      const start = () => { try { conn.connect(config); } catch (err) { fail(err); } };
      if (!via) return start();
      via.forwardOut('127.0.0.1', 0, host.host, port, (err, stream) => {
        if (err) return fail(new Error(`the jump host could not reach ${hostKeyId} (${err.message})`));
        delete config.host; delete config.port;
        config.sock = stream;
        start();
      });
    });
  }

  startForwards(link, host, notify) {
    for (const f of parseForwards(host.forwards)) {
      if (f.kind === 'L') {
        const server = net.createServer((sock) => {
          link.conn.forwardOut(sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, f.destHost, f.destPort, (err, ch) => {
            if (err) return sock.destroy();
            sock.pipe(ch).pipe(sock);
            sock.on('error', () => ch.destroy());
            ch.on('error', () => sock.destroy());
          });
        });
        server.on('error', (err) => notify(`Could not forward local port ${f.port}: ${err.message}`));
        server.listen(f.port, '127.0.0.1', () => notify(`Forwarding localhost:${f.port} to ${f.destHost}:${f.destPort} through ${host.name || host.host}`));
        link.servers.push(server);
      } else {
        link.remote.set(f.port, f);
        link.conn.forwardIn('127.0.0.1', f.port, (err) => notify(err
          ? `Could not forward remote port ${f.port}: ${err.message}`
          : `Forwarding ${host.name || host.host}:${f.port} back to ${f.destHost}:${f.destPort}`));
      }
    }
    link.conn.on('tcp connection', (info, accept, rejectConn) => {
      const f = link.remote.get(info.destPort);
      if (!f) return rejectConn();
      const sock = net.connect(f.destPort, f.destHost);
      sock.on('error', () => rejectConn());
      sock.on('connect', () => { const ch = accept(); sock.pipe(ch).pipe(sock); ch.on('error', () => sock.destroy()); });
    });
  }

  release(link) {
    link.refs -= 1;
    if (link.refs > 0) return;
    for (const s of link.servers) s.close();
    link.conn.end();
    if (link.jump) link.jump.end();
  }

  /** Opens a shell on a connection; several panes can share one connection. */
  openShell(link, { cols, rows }, title) {
    const id = this.nextId++;
    link.refs += 1;
    return new Promise((resolve, reject) => {
      link.conn.shell({ term: 'xterm-256color', cols: cols || 80, rows: rows || 24 }, (err, stream) => {
        if (err) { this.release(link); return reject(err); }
        let open = true;
        const end = () => {
          if (!open) return;
          open = false;
          if (this.sessions.delete(id)) this.deps.send('session:exit', id, { code: null, ssh: true });
          this.release(link);
        };
        stream.on('data', (d) => this.deps.send('session:data', id, d.toString('utf8')));
        stream.stderr.on('data', (d) => this.deps.send('session:data', id, d.toString('utf8')));
        stream.on('close', end);
        link.conn.on('close', end);
        this.sessions.set(id, {
          type: 'ssh', link,
          write: (d) => stream.write(d),
          resize: (c, r) => stream.setWindow(r, c, 0, 0),
          kill: () => { stream.close(); end(); },
        });
        resolve({ id, title });
      });
    });
  }

  async createSsh({ host, password, passphrase, remember, jump, shareWith, cols, rows }) {
    const title = host.name || `${host.username}@${host.host}`;
    const shared = shareWith != null ? this.sessions.get(shareWith) : null;
    if (shared && shared.type === 'ssh') return this.openShell(shared.link, { cols, rows }, title);

    const jumpConn = jump && jump.host ? await this.connect(jump, null, '[jump] ') : null;
    let conn;
    try { conn = await this.connect({ host, password, passphrase, remember }, jumpConn); }
    catch (err) { if (jumpConn) jumpConn.end(); throw err; }
    const link = { conn, jump: jumpConn, refs: 0, servers: [], remote: new Map(), sftp: null };
    const result = await this.openShell(link, { cols, rows }, title);
    conn.on('error', (err) => this.deps.send('session:data', result.id, `\r\n\x1b[31m[ssh error: ${err.message}]\x1b[0m\r\n`));
    this.startForwards(link, host, (msg) => this.deps.send('session:data', result.id, `\x1b[2m[${msg}]\x1b[0m\r\n`));
    return result;
  }

  // ---------- SFTP (on the connection of an SSH session) ----------

  sftp(id) {
    const s = this.sessions.get(id);
    if (!s || s.type !== 'ssh') return Promise.reject(new Error('This pane is not an SSH session.'));
    if (!s.link.sftp) {
      s.link.sftp = new Promise((resolve, reject) => s.link.conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))));
      s.link.sftp.catch(() => { s.link.sftp = null; });
    }
    return s.link.sftp;
  }

  async sftpList(id, dir) {
    const sftp = await this.sftp(id);
    const call = (fn, ...a) => new Promise((resolve, reject) => sftp[fn](...a, (err, r) => (err ? reject(err) : resolve(r))));
    const real = await call('realpath', dir || '.');
    const list = await call('readdir', real);
    const entries = await Promise.all(list.map(async (e) => {
      let attrs = e.attrs;
      if (attrs.isSymbolicLink()) { try { attrs = await call('stat', path.posix.join(real, e.filename)); } catch (_) {} }
      return { name: e.filename, dir: attrs.isDirectory(), size: attrs.size, mtime: attrs.mtime };
    }));
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return { path: real, entries };
  }

  async sftpDo(id, op, ...a) {
    const sftp = await this.sftp(id);
    const fn = { download: 'fastGet', upload: 'fastPut', mkdir: 'mkdir', remove: 'unlink', rmdir: 'rmdir' }[op];
    return new Promise((resolve, reject) => sftp[fn](...a, (err) => (err ? reject(err) : resolve(true))));
  }

  // ---------- common ----------

  write(id, data) { const s = this.sessions.get(id); if (s) s.write(data); }
  resize(id, cols, rows) { const s = this.sessions.get(id); if (s && cols > 0 && rows > 0) s.resize(cols, rows); }
  kill(id) { const s = this.sessions.get(id); if (s) s.kill(); }
  killAll() { for (const s of [...this.sessions.values()]) s.kill(); }
  busyCount() { let n = 0; for (const id of this.sessions.keys()) { const i = this.info(id); if (i && i.busy) n += 1; } return n; }
}

module.exports = { SessionManager, listShells, fingerprint, parseForwards };
