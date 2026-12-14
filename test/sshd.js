// Integration test against a real OpenSSH server: key sign-in, shared connections, SFTP,
// port forwarding and jump hosts. Skips when sshd is not installed. Run with: node test/sshd.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { SessionManager } = require('../src/main/sessions');

const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find((p) => fs.existsSync(p));
if (!sshd || process.platform === 'win32') { console.log('sshd test skipped (no sshd)'); process.exit(0); }

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) { for (let i = 0; i < 100; i++) { if (await fn()) return; await wait(100); } throw new Error('timed out: ' + what); }

(async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axion-sshd-')));
  const key = path.join(dir, 'id'); const hostKey = path.join(dir, 'hostkey');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
  fs.copyFileSync(key + '.pub', path.join(dir, 'authorized_keys'));
  const port = await freePort();
  fs.mkdirSync('/run/sshd', { recursive: true });
  const server = spawn(sshd, ['-D', '-e', '-p', String(port), '-h', hostKey,
    '-o', `AuthorizedKeysFile=${path.join(dir, 'authorized_keys')}`, '-o', 'StrictModes=no', '-o', 'UsePAM=no',
    '-o', 'PasswordAuthentication=no', '-o', `PidFile=${path.join(dir, 'pid')}`, '-o', 'ListenAddress=127.0.0.1',
    '-o', 'Subsystem=sftp internal-sftp', '-o', 'AllowTcpForwarding=yes'], { stdio: 'ignore' });
  const cleanup = () => { try { server.kill(); } catch (_) {} };
  process.on('exit', cleanup);
  await until(() => new Promise((r) => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); }), 'sshd start');

  const out = new Map(); const exits = new Set(); let known = {};
  const text = (id) => (out.get(id) || []).join('');
  const mgr = new SessionManager({
    store: { get: (k) => (k === 'knownHosts' ? known : {}), set: (_k, v) => { known = v; } },
    confirmHostKey: async () => true,
    send: (ch, id, payload) => { if (ch === 'session:data') out.set(id, [...(out.get(id) || []), payload]); if (ch === 'session:exit') exits.add(id); },
  });
  const user = os.userInfo().username;
  const web = http.createServer((_q, s) => s.end('hello-through-tunnel')).listen(0, '127.0.0.1');
  await new Promise((r) => web.on('listening', r));
  const localPort = await freePort(); const remotePort = await freePort();
  const host = { id: 'h1', name: 'real', host: '127.0.0.1', port, username: user, auth: 'key', keyPath: key,
    forwards: `L ${localPort} 127.0.0.1:${web.address().port}\nR ${remotePort} 127.0.0.1:${web.address().port}` };

  // Key sign-in and a working shell.
  const a = await mgr.createSsh({ host, cols: 80, rows: 24 });
  mgr.write(a.id, 'echo one-$((1+1))\n');
  await until(() => text(a.id).includes('one-2'), 'shell output');

  // A second pane shares the connection: no new sign-in, independent shell.
  const b = await mgr.createSsh({ host, shareWith: a.id });
  assert.strictEqual(mgr.sessions.get(a.id).link, mgr.sessions.get(b.id).link);
  mgr.write(b.id, 'echo two-$((2+2))\n');
  await until(() => text(b.id).includes('two-4'), 'shared shell output');
  assert.ok(!text(a.id).includes('two-4'));

  // SFTP: list, upload, download, make and remove.
  const remoteDir = path.join(dir, 'remote'); fs.mkdirSync(remoteDir);
  fs.writeFileSync(path.join(remoteDir, 'a.txt'), 'remote file');
  fs.mkdirSync(path.join(remoteDir, 'sub'));
  const listing = await mgr.sftpList(a.id, remoteDir);
  assert.deepStrictEqual(listing.entries.map((e) => [e.name, e.dir]), [['sub', true], ['a.txt', false]]);
  assert.ok((await mgr.sftpList(a.id, '')).path.startsWith('/'), 'empty path resolves to the home folder');
  const up = path.join(dir, 'up.txt'); fs.writeFileSync(up, 'uploaded');
  await mgr.sftpDo(a.id, 'upload', up, path.join(remoteDir, 'up.txt'));
  assert.strictEqual(fs.readFileSync(path.join(remoteDir, 'up.txt'), 'utf8'), 'uploaded');
  await mgr.sftpDo(a.id, 'download', path.join(remoteDir, 'a.txt'), path.join(dir, 'down.txt'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'down.txt'), 'utf8'), 'remote file');
  await mgr.sftpDo(a.id, 'mkdir', path.join(remoteDir, 'new'));
  await mgr.sftpDo(a.id, 'rmdir', path.join(remoteDir, 'new'));
  await mgr.sftpDo(a.id, 'remove', path.join(remoteDir, 'up.txt'));
  assert.deepStrictEqual(fs.readdirSync(remoteDir).sort(), ['a.txt', 'sub']);

  // Port forwarding in both directions.
  const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: p }, (r) => { let d = ''; r.on('data', (c) => { d += c; }); r.on('end', () => resolve(d)); }).on('error', reject));
  await until(() => text(a.id).includes(`localhost:${localPort}`) && text(a.id).includes(`:${remotePort} back`), 'forward notices');
  assert.strictEqual(await get(localPort), 'hello-through-tunnel');
  assert.strictEqual(await get(remotePort), 'hello-through-tunnel');

  // Closing one pane keeps the shared connection; closing the last one ends it and frees the port.
  mgr.kill(b.id);
  await until(() => exits.has(b.id), 'pane exit');
  mgr.write(a.id, 'echo still-$((3+3))\n');
  await until(() => text(a.id).includes('still-6'), 'first pane survives');
  mgr.kill(a.id);
  await until(() => exits.has(a.id), 'last pane exit');
  await until(() => get(localPort).then(() => false, () => true), 'local forward closed');

  // Jump host: reach the server through itself.
  const c = await mgr.createSsh({ host: { ...host, id: 'h2', forwards: '' }, jump: { host: { ...host, forwards: '' } } });
  mgr.write(c.id, 'echo jumped-$((4+4))\n');
  await until(() => text(c.id).includes('jumped-8'), 'shell through jump host');
  await assert.rejects(mgr.createSsh({ host, jump: { host: { ...host, keyPath: path.join(dir, 'missing') } } }), /\[jump\]/);
  mgr.killAll();

  // A saved password that stops working is forgotten.
  const forgotten = [];
  mgr.deps.secrets = { get: () => 'old-password', set: () => {}, forget: (id, kind) => forgotten.push([id, kind]) };
  await assert.rejects(mgr.createSsh({ host: { ...host, auth: 'password' } }));
  assert.deepStrictEqual(forgotten, [['h1', 'password']]);

  web.close(); cleanup();
  console.log('sshd test passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
