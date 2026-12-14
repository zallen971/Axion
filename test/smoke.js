// End-to-end smoke test: launches the app, runs a command, splits, opens the palette, switches theme.
// Linux without a display: xvfb-run -a node test/smoke.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron: electron } = require('playwright');

(async () => {
  const root = path.join(__dirname, '..');
  const out = path.join(__dirname, 'out');
  fs.mkdirSync(out, { recursive: true });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-test-'));
  // AIO_APP_PATH points at a packaged binary; otherwise the source tree runs under Electron.
  const executablePath = process.env.AIO_APP_PATH || require('electron');
  const baseArgs = [...(process.env.AIO_APP_PATH ? [] : [root]), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];
  const env = { ...process.env, AIO_USER_DATA: userData };
  const startDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-start-')));
  const app = await electron.launch({ executablePath, args: [...baseArgs, '--working-directory', startDir], env });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const shot = (name) => page.screenshot({ path: path.join(out, name) });
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control+Shift';

  await page.waitForSelector('.pane .xterm-rows');
  await page.waitForTimeout(1500);
  await page.keyboard.type(process.platform === 'win32' ? 'echo marker-$(40+2)' : 'echo marker-$((40+2))');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.pane .xterm-rows').textContent.includes('marker-42'), null, { timeout: 10000 });

  // The first tab starts in the folder given on the command line.
  if (process.platform !== 'win32') {
    await page.keyboard.type('pwd');
    await page.keyboard.press('Enter');
    await page.waitForFunction((d) => document.querySelector('.pane .xterm-rows').textContent.includes(d), path.basename(startDir));
  }

  await page.keyboard.press(`${mod}+KeyD`);
  await page.waitForFunction(() => document.querySelectorAll('.pane').length === 2);
  await page.waitForTimeout(1000);
  await page.keyboard.type('echo second-pane');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.pane.active .xterm-rows').textContent.includes('second-pane'));
  await shot('1-split.png');

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+KeyD' : 'Control+Shift+KeyE');
  await page.waitForFunction(() => document.querySelectorAll('.pane').length === 3);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+KeyT' : 'Control+Shift+KeyT');
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
  await page.keyboard.press('Control+Tab');
  await page.waitForFunction(() => document.querySelectorAll('.tab-view:not([hidden]) .pane').length === 3);

  // Snippet: add through the panel, run from the palette.
  await page.click('.rail-btn[data-panel="snippets"]');
  await page.click('text=Add snippet');
  await page.fill('#f-name', 'Say hello');
  await page.fill('#f-command', 'echo from-snippet');
  await page.click('button[type=submit]');
  await page.waitForSelector('.row .main');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+KeyP' : 'Control+Shift+KeyP');
  await page.waitForSelector('#palette-input');
  await page.keyboard.type('hello');
  await page.waitForTimeout(200);
  await shot('2-palette.png');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.tab-view:not([hidden]) .pane.active .xterm-rows').textContent.includes('from-snippet'));

  // Host: add through the panel and check it is listed.
  await page.click('.rail-btn[data-panel="hosts"]');
  await page.click('text=Add host');
  await page.fill('#f-name', 'prod-web-01');
  await page.fill('#f-host', '203.0.113.10');
  await page.fill('#f-username', 'deploy');
  await page.fill('#f-group', 'Production');
  await page.click('button[type=submit]');
  await page.waitForSelector('text=deploy@203.0.113.10');
  await shot('3-hosts.png');

  // Theme switch and close a pane.
  await page.click('.rail-btn[data-panel="settings"]');
  await page.selectOption('#set-theme', 'light');
  assert.strictEqual(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  await page.waitForTimeout(300);
  await shot('4-light.png');
  await page.click('.rail-btn[data-panel="settings"]');
  await page.click('.tab-view:not([hidden]) .pane.active .xterm');
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.tab-view:not([hidden]) .pane').length === 2, null, { timeout: 10000 });

  // A second launch hands its command to the running window as a new tab, then exits.
  if (process.platform !== 'win32') {
    const before = await page.evaluate(() => document.querySelectorAll('.tab').length);
    const second = require('child_process').spawn(executablePath, [...baseArgs, '-e', 'sh', '-c', 'echo from-second-launch; sleep 20'], { env, cwd: startDir, stdio: 'ignore' });
    const exited = new Promise((resolve) => second.on('exit', resolve));
    await page.waitForFunction((n) => document.querySelectorAll('.tab').length === n + 1, before, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('.tab-view:not([hidden]) .xterm-rows').textContent.includes('from-second-launch'));
    await exited;
    await shot('5-second-launch.png');
  }

  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'data.json'), 'utf8'));
  assert.strictEqual(saved.snippets.length, 1);
  assert.strictEqual(saved.hosts[0].host, '203.0.113.10');
  assert.strictEqual(saved.settings.theme, 'light');
  assert.deepStrictEqual(errors, [], 'no renderer errors');
  await app.close();
  console.log('smoke test passed');
})().catch((err) => { console.error(err); process.exit(1); });
