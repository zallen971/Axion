// End-to-end SSH test through the real window against a real OpenSSH server:
// connect from the hosts panel, split onto the same connection, browse files, restore after restart.
// Skips when sshd is not installed. Linux without a display: xvfb-run -a node test/ssh-ui.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { _electron: electron } = require('playwright');

const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find((p) => fs.existsSync(p));
if (!sshd || process.platform === 'win32') { console.log('ssh ui test skipped (no sshd)'); process.exit(0); }

(async () => {
  const root = path.join(__dirname, '..');
  const out = path.join(__dirname, 'out');
  fs.mkdirSync(out, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axion-sshui-')));
  const key = path.join(dir, 'id'); const hostKey = path.join(dir, 'hostkey');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
  const port = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  fs.mkdirSync('/run/sshd', { recursive: true });
  const server = spawn(sshd, ['-D', '-e', '-p', String(port), '-h', hostKey, '-o', `AuthorizedKeysFile=${key}.pub`, '-o', 'StrictModes=no', '-o', 'UsePAM=no',
    '-o', `PidFile=${path.join(dir, 'pid')}`, '-o', 'ListenAddress=127.0.0.1', '-o', 'Subsystem=sftp internal-sftp'], { stdio: 'ignore' });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });
  await new Promise((r) => setTimeout(r, 800));

  const userData = path.join(dir, 'userdata');
  fs.mkdirSync(userData);
  fs.writeFileSync(path.join(userData, 'data.json'), JSON.stringify({
    hosts: [{ id: 'h1', name: 'test-server', host: '127.0.0.1', port, username: os.userInfo().username, group: 'Lab', auth: 'key', keyPath: key, jumpId: '', forwards: '' }],
  }));
  const executablePath = process.env.AIO_APP_PATH || require('electron');
  const args = [...(process.env.AIO_APP_PATH ? [] : [root]), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];
  const env = { ...process.env, AIO_USER_DATA: userData, AIO_NO_CONFIRM: '1', AIO_TEST_TRUST_HOSTS: '1' };
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control+Shift';
  const has = (page, text) => page.waitForFunction((t) => window.axionTest.text().includes(t), text, { timeout: 15000 });

  const app = await electron.launch({ executablePath, args, env });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForSelector('.pane .xterm');

  await page.click('.rail-btn[data-panel="hosts"]');
  await page.click('.row .main:has-text("test-server")');
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  await page.waitForFunction(() => document.querySelector('#status-title').textContent.startsWith('ssh'));
  await page.waitForTimeout(1500);
  await page.keyboard.type('echo ssh-$((5+5))');
  await page.keyboard.press('Enter');
  await has(page, 'ssh-10');

  // Splitting an SSH pane opens a second shell on the same connection, with no sign-in prompt.
  await page.keyboard.press(`${mod}+KeyD`);
  await page.waitForFunction(() => document.querySelectorAll('.tab-view:not([hidden]) .pane').length === 2);
  await page.waitForTimeout(1200);
  assert.ok(await page.evaluate(() => document.querySelector('#overlay').hidden), 'no dialog when sharing the connection');
  await page.keyboard.type('echo shared-$((6+6))');
  await page.keyboard.press('Enter');
  await has(page, 'shared-12');

  // Remote files: browse, create and delete a folder.
  await page.click('.rail-btn[data-panel="files"]');
  await page.waitForFunction(() => (document.querySelector('.file-path') || {}).textContent && document.querySelector('.file-path').textContent.startsWith('/'));
  const home = await page.textContent('.file-path');
  assert.ok(home.startsWith('/'), 'starts in the home folder');
  const name = `axion-test-${Date.now()}`;
  await page.click('text=New folder');
  await page.fill('#f-name', name);
  await page.click('button[type=submit]');
  await page.waitForSelector(`.row .main:has-text("${name}/")`);
  assert.ok(fs.statSync(path.join(home, name)).isDirectory(), 'the folder exists on the server');
  await page.click(`.row .main:has-text("${name}/")`);
  await page.waitForFunction((p) => document.querySelector('.file-path').textContent === p, `${home === '/' ? '' : home}/${name}`);
  await page.waitForSelector('text=This folder is empty.');
  await page.screenshot({ path: path.join(out, '9-files.png') });
  await page.click('.file-tools >> text=Up');
  await page.waitForSelector(`.row .main:has-text("${name}/")`);
  await page.click(`.row:has-text("${name}/") .act`, { force: true });
  await page.click('button[type=submit]');
  await page.waitForSelector(`.row .main:has-text("${name}/")`, { state: 'detached' });
  assert.ok(!fs.existsSync(path.join(home, name)), 'the folder was removed on the server');
  await page.click('.rail-btn[data-panel="files"]');

  // Closing a connected SSH pane asks first.
  await page.keyboard.press(`${mod}+KeyW`);
  await page.waitForSelector('text=Close this pane?');
  await page.click('button[type=submit]');
  await page.waitForFunction(() => document.querySelectorAll('.tab-view:not([hidden]) .pane').length === 1);
  assert.deepStrictEqual(errors, []);

  // After a restart the SSH tab is back but waits for Enter before connecting.
  await page.waitForTimeout(1200);
  await app.close();
  const app2 = await electron.launch({ executablePath, args, env });
  const page2 = await app2.firstWindow();
  await page2.waitForFunction(() => document.querySelectorAll('.tab').length === 2, null, { timeout: 15000 });
  await has(page2, 'Restored from your last session');
  await page2.click('.tab-view:not([hidden]) .pane.active .xterm');
  await page2.keyboard.press('Enter');
  await page2.waitForTimeout(1500);
  await page2.keyboard.type('echo again-$((7+7))');
  await page2.keyboard.press('Enter');
  await has(page2, 'again-14');
  await app2.close();
  console.log('ssh ui test passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
