// Unit tests for command-line parsing and Linux default-terminal setup. Run with: node test/cli.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, parseSshUrl, isPlain } = require('../src/main/cli');
const { makeDefaultLinux, addExplorerMenuWindows } = require('../src/main/integrate');
const { parseSshConfig } = require('../src/main/sshconfig');
const { parseForwards } = require('../src/main/sessions');
const { Sync } = require('../src/main/sync');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axion-cli-')));
const sub = path.join(tmp, 'project');
fs.mkdirSync(sub);
const script = path.join(tmp, 'job.sh');
fs.writeFileSync(script, 'echo hi\n');
const unix = process.platform !== 'win32';

assert.ok(isPlain(parseArgs([], '/')), 'no arguments and no useful folder: a normal tab');
assert.strictEqual(parseArgs(['--working-directory', sub], '/').cwd, sub);
assert.strictEqual(parseArgs([`--working-directory=${sub}`], '/').cwd, sub);
assert.strictEqual(parseArgs(['-d', 'project'], tmp).cwd, sub, 'relative folders resolve against the launcher');
assert.strictEqual(parseArgs([sub], '/').cwd, sub, 'a folder argument opens there');
assert.strictEqual(parseArgs(['--working-directory', path.join(tmp, 'missing')], '/').cwd, null, 'a missing folder is ignored');
assert.deepStrictEqual(parseArgs(['--no-sandbox', '--inspect=0', '-e', 'top', '-d', '1'], '/').command, ['top', '-d', '1'], 'everything after -e is the command');
assert.deepStrictEqual(parseArgs(['--', 'vim', 'a b.txt'], '/').command, ['vim', 'a b.txt']);
if (unix) {
  assert.strictEqual(parseArgs([], tmp).cwd, tmp, 'falls back to the launcher folder');
  assert.deepStrictEqual(parseArgs(['-e', 'ls -la /tmp'], '/').command.slice(1), ['-c', 'ls -la /tmp'], 'a single command line goes through the shell');
  const opened = parseArgs([script], '/');
  assert.deepStrictEqual(opened.command, ['/bin/sh', script], 'a script without the executable bit runs through sh');
  assert.strictEqual(opened.cwd, tmp);
  fs.chmodSync(script, 0o755);
  assert.deepStrictEqual(parseArgs([script], '/').command, [script]);
}

assert.deepStrictEqual(parseSshUrl('ssh://deploy@example.com:2222'), { host: 'example.com', port: 2222, username: 'deploy' });
assert.strictEqual(parseSshUrl('ssh://example.com').port, 22);
assert.strictEqual(parseSshUrl('ssh://-oProxyCommand=x'), null);
assert.strictEqual(parseSshUrl('https://example.com'), null);
assert.deepStrictEqual(parseArgs(['ssh://deploy@example.com'], tmp), { cwd: null, command: null, implicit: false, ssh: { host: 'example.com', port: 22, username: 'deploy' } });
if (unix) { assert.strictEqual(parseArgs([], tmp).implicit, true); assert.strictEqual(parseArgs(['-d', sub], tmp).implicit, false); }

// SSH config import
const imported = parseSshConfig(`
# comment
Host bastion
  HostName bastion.example.com
  User ops
Host web-* !web-old
  User nobody
Host web1 db1
  HostName 10.0.0.%h
  Port 2200
  IdentityFile ~/.ssh/id_work
  ProxyJump ops@bastion:22
  LocalForward 8080 localhost:80
Host *
  User fallback
`);
assert.deepStrictEqual(imported.map((h) => h.name), ['bastion', 'web1', 'db1'], 'wildcard patterns are skipped');
assert.deepStrictEqual([imported[0].host, imported[0].username, imported[0].port], ['bastion.example.com', 'ops', 22]);
assert.deepStrictEqual([imported[1].host, imported[1].port, imported[1].auth, imported[1].jumpAlias, imported[1].forwards], ['10.0.0.web1', 2200, 'key', 'bastion', 'L 8080 localhost:80']);
assert.strictEqual(imported[1].keyPath, path.join(os.homedir(), '.ssh/id_work'));
assert.deepStrictEqual(parseForwards('L 8080 localhost:80\nnonsense\nr 9000 10.0.0.1:3000'), [
  { kind: 'L', port: 8080, destHost: 'localhost', destPort: 80 }, { kind: 'R', port: 9000, destHost: '10.0.0.1', destPort: 3000 }]);

// Settings sync between two machines through a shared folder
{
  const shared = path.join(tmp, 'shared');
  const machine = (data) => ({ data, get(k) { return this.data[k]; }, set(k, v) { this.data[k] = v; } });
  const a = machine({ hosts: [{ id: 'h1', name: 'one' }], snippets: [], profiles: [], secrets: { h1: { password: 'x' } }, knownHosts: { k: 'v' }, settings: { theme: 'light', syncDir: shared, defaultShell: '/bin/zsh' } });
  const b = machine({ hosts: [], snippets: [], profiles: [], settings: { theme: 'dark', syncDir: shared, defaultShell: '/bin/bash' } });
  new Sync(a, () => {}).push();
  const file = JSON.parse(fs.readFileSync(path.join(shared, 'axion-sync.json'), 'utf8'));
  assert.ok(!JSON.stringify(file).includes('password') && !file.data.knownHosts && !file.data.settings.syncDir, 'secrets and machine settings stay local');
  const syncB = new Sync(b, () => {});
  assert.strictEqual(syncB.pull(), true);
  assert.deepStrictEqual([b.data.hosts[0].name, b.data.settings.theme, b.data.settings.defaultShell], ['one', 'light', '/bin/bash']);
  assert.strictEqual(syncB.pull(), false, 'nothing new the second time');
}

(async () => {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'xdg-terminals.list'), 'kitty.desktop\naxion.desktop\n');
  const calls = [];
  const lines = await makeDefaultLinux({ home, env: { XDG_CURRENT_DESKTOP: 'KDE' }, exec: '/opt/My Apps/Axion.AppImage', runner: async (cmd, args) => { calls.push([cmd, ...args]); return cmd !== 'kwriteconfig6'; } });
  assert.strictEqual(fs.readFileSync(path.join(home, '.config', 'xdg-terminals.list'), 'utf8'), 'axion.desktop\nkitty.desktop\n', 'Axion moves to the top; other entries are kept');
  if (!fs.existsSync('/usr/share/applications/axion.desktop')) {
    const desktop = fs.readFileSync(path.join(home, '.local', 'share', 'applications', 'axion.desktop'), 'utf8');
    assert.ok(desktop.includes('Exec="/opt/My Apps/Axion.AppImage" %U') && desktop.includes('X-TerminalArgExec=-e'));
  }
  assert.ok(calls.some((c) => c.join(' ') === 'gsettings set org.gnome.desktop.default-applications.terminal exec /opt/My Apps/Axion.AppImage'));
  assert.ok(calls.some((c) => c[0] === 'kwriteconfig5' && c.includes('TerminalApplication')), 'falls back to kwriteconfig5');
  assert.ok(lines.some((l) => l.includes('GNOME')) && lines.some((l) => l.includes('KDE')));

  const reg = [];
  await addExplorerMenuWindows({ exe: 'C:\\Apps\\Axion\\Axion.exe', runner: async (cmd, args) => { reg.push(args); return true; } });
  assert.strictEqual(reg.length, 6);
  assert.ok(reg.some((a) => a[1] === 'HKCU\\Software\\Classes\\Directory\\Background\\shell\\Axion\\command' && a[4] === '"C:\\Apps\\Axion\\Axion.exe" --working-directory "%V."'));
  console.log('cli test passed');
})().catch((err) => { console.error(err); process.exit(1); });
