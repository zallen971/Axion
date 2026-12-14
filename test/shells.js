// Shell integration test: bash and zsh must report commands, exit codes and folders.
// Run with: node test/shells.js   (skips shells that are not installed)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
if (process.platform === 'win32') { console.log('shell test skipped on Windows'); process.exit(0); }
const { SessionManager } = require('../src/main/sessions');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axion-shell-')));
  fs.writeFileSync(path.join(home, '.bashrc'), 'export FROM_RC=bashrc-loaded\n');
  fs.writeFileSync(path.join(home, '.profile'), 'export FROM_PROFILE=profile-loaded\n');
  fs.writeFileSync(path.join(home, '.zshrc'), 'export FROM_RC=zshrc-loaded\n');
  fs.writeFileSync(path.join(home, '.zshenv'), 'export FROM_ENV=zshenv-loaded\n');
  process.env.HOME = home;
  delete process.env.ZDOTDIR;
  let ran = 0;
  for (const [name, file, args, expectVar] of [['bash', '/bin/bash', [], 'bashrc-loaded'], ['bash', '/bin/bash', ['-l'], 'profile-loaded'], ['zsh', '/usr/bin/zsh', [], 'zshrc-loaded'], ['zsh', '/bin/zsh', ['-l'], 'zshrc-loaded']]) {
    if (!fs.existsSync(file)) continue;
    process.env.SHELL = file; // listShells puts $SHELL first
    let out = '';
    const mgr = new SessionManager({ store: { get: () => ({}) }, send: (ch, _id, d) => { if (ch === 'session:data') out += d; } });
    const { id } = mgr.createLocal({ shellPath: file, args, cwd: home });
    const until = async (needle) => { for (let i = 0; i < 80 && !out.includes(needle); i++) await wait(100); assert.ok(out.includes(needle), `${name} ${args.join(' ')}: expected ${JSON.stringify(needle)} in output:\n${JSON.stringify(out.slice(-600))}`); };
    await until('\x1b]133;A\x07');
    mgr.write(id, 'echo $FROM_RC$FROM_PROFILE$FROM_ENV\r');
    await until('\x1b]133;C;echo $FROM_RC$FROM_PROFILE$FROM_ENV\x07');
    await until(expectVar);
    await until('\x1b]133;D;0\x07');
    if (name === 'zsh') await until('zshenv-loaded');
    out = '';
    mgr.write(id, 'cd /tmp && false\r');
    await until('\x1b]133;D;1\x07');
    await until(`\x1b]7;file://${os.hostname()}${fs.realpathSync('/tmp')}\x07`);
    mgr.kill(id);
    ran += 1;
  }
  console.log(`shell test passed (${ran} shell setups)`);
  process.exit(0);
})().catch((err) => { console.error(err.message); process.exit(1); });
