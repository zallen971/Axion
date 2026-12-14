// SSH session test against an in-process ssh2 server. Run with: node test/ssh.js
const assert = require('assert');
const { Server, utils } = require('ssh2');
const { SessionManager } = require('../src/main/sessions');

const hostKey = utils.generateKeyPairSync('ed25519').private;
const server = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'dev' && ctx.password === 'secret' ? ctx.accept() : ctx.reject(['password'])));
  client.on('ready', () => client.on('session', (accept) => {
    const session = accept();
    session.on('pty', (a) => a && a());
    session.on('window-change', (a) => a && a());
    session.on('shell', (a) => { const s = a(); s.write('welcome\r\n'); s.on('data', (d) => { s.write('echo:' + d); if (String(d).includes('bye')) { s.exit(0); s.end(); } }); });
  }));
});

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const known = {};
  const out = [];
  let exited = false;
  const asked = [];
  const mgr = new SessionManager({
    store: { get: () => known.v || {}, set: (_k, v) => { known.v = v; } },
    confirmHostKey: async (info) => { asked.push(info); return true; },
    send: (ch, _id, payload) => { if (ch === 'session:data') out.push(payload); if (ch === 'session:exit') exited = true; },
  });
  const host = { name: 'test', host: '127.0.0.1', port, username: 'dev', auth: 'password' };

  await assert.rejects(mgr.createSsh({ host, password: 'wrong' }), 'wrong password must be rejected');
  const { id, title } = await mgr.createSsh({ host, password: 'secret', cols: 80, rows: 24 });
  assert.strictEqual(title, 'test');
  assert.strictEqual(asked.length, 1, 'host key is confirmed once, then remembered');
  assert.ok(known.v[`127.0.0.1:${port}`].startsWith('SHA256:'));
  mgr.resize(id, 100, 30);
  mgr.write(id, 'hi');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(out.join('').includes('welcome') && out.join('').includes('echo:hi'), 'data flows both ways');
  mgr.write(id, 'bye');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(exited, 'exit is reported when the server closes the shell');

  // A changed host key that the user refuses must fail the connection.
  known.v = { [`127.0.0.1:${port}`]: 'SHA256:somethingelse' };
  mgr.deps.confirmHostKey = async (info) => { assert.ok(info.previous); return false; };
  await assert.rejects(mgr.createSsh({ host, password: 'secret' }));
  console.log('ssh test passed');
  server.close();
  process.exit(0);
});
