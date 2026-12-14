// Unit tests for command-line parsing and Linux default-terminal setup. Run with: node test/cli.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, parseSshUrl, isPlain } = require('../src/main/cli');
const { makeDefaultLinux, addExplorerMenuWindows } = require('../src/main/integrate');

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
