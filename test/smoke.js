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
  const env = { ...process.env, AIO_USER_DATA: userData, AIO_NO_CONFIRM: '1' };
  const startDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aio-start-')));
  const app = await electron.launch({ executablePath, args: [...baseArgs, '--working-directory', startDir], env });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const shot = (name) => page.screenshot({ path: path.join(out, name) });
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control+Shift';

  await page.waitForSelector('.pane .xterm');
  await page.waitForTimeout(1500);
  await page.keyboard.type(process.platform === 'win32' ? 'echo marker-$(40+2)' : 'echo marker-$((40+2))');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.axionTest.allText().includes('marker-42'), null, { timeout: 10000 });

  // The first tab starts in the folder given on the command line.
  if (process.platform !== 'win32') {
    await page.keyboard.type('pwd');
    await page.keyboard.press('Enter');
    await page.waitForFunction((d) => window.axionTest.allText().includes(d), path.basename(startDir));
  }

  // Shell integration: commands, exit codes and the current folder are tracked.
  if (process.platform !== 'win32') {
    await page.keyboard.type('false');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.axionTest.panes()[0].commands.some((c) => c.text === 'false' && c.exit === 1));
    const info = (await page.evaluate(() => window.axionTest.panes()))[0];
    assert.ok(info.integrated && info.commands.some((c) => c.text.startsWith('echo marker') && c.exit === 0), 'commands are tracked');
    assert.strictEqual(info.cwd, startDir, 'the current folder is tracked');
    await page.waitForSelector('.cmd-mark.failed');
  }

  // Find in pane.
  await page.keyboard.press(`${mod}+KeyF`);
  await page.waitForSelector('.pane.active .search-bar:not([hidden])');
  await page.keyboard.type('marker');
  await page.keyboard.press('Enter');
  assert.ok(!(await page.evaluate(() => document.querySelector('.pane.active .search-bar input').classList.contains('missing'))), 'search finds text');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.pane.active .search-bar', { state: 'hidden' });

  await page.keyboard.press(`${mod}+KeyD`);
  await page.waitForFunction(() => document.querySelectorAll('.pane').length === 2);
  await page.waitForTimeout(1000);
  await page.keyboard.type('echo second-pane');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.axionTest.text().includes('second-pane'));
  await shot('1-split.png');
  if (process.platform !== 'win32') {
    assert.strictEqual((await page.evaluate(() => window.axionTest.panes()))[1].cwd, startDir, 'a split opens in the same folder');
    await page.keyboard.press(`${mod}+KeyO`);
    await page.waitForFunction(() => document.querySelector('#status-note').textContent.includes('Copied'));
    assert.strictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), 'second-pane', 'copies the last command output');
    // Right-click pastes when nothing is selected, and copies when something is.
    await page.keyboard.type('echo rc-');
    await page.click('.pane.active .xterm-screen', { button: 'right' });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.axionTest.text().includes('rc-second-pane'));
    await app.evaluate(({ clipboard }) => clipboard.writeText('cleared'));
    await page.dblclick('.pane.active .xterm-screen', { position: { x: 40, y: 8 } });
    await page.click('.pane.active .xterm-screen', { button: 'right' });
    await page.waitForTimeout(200);
    assert.notStrictEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), 'cleared', 'right-click copies the selection');
    // Broadcast: one line typed, both panes run it.
    await page.keyboard.press(`${mod}+KeyB`);
    await page.keyboard.type('echo both-$((20+3))');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.axionTest.allText().split('both-23').length === 3);
    await page.keyboard.press(`${mod}+KeyB`);
  }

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
  await page.fill('#f-command', 'echo from-{{what}}');
  await page.click('button[type=submit]');
  await page.waitForSelector('.row .main');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+KeyP' : 'Control+Shift+KeyP');
  await page.waitForSelector('#palette-input');
  await page.keyboard.type('hello');
  await page.waitForTimeout(200);
  await shot('2-palette.png');
  await page.keyboard.press('Enter');
  await page.fill('#f-v0', 'snippet'); // the snippet asks for its {{what}} value
  await page.click('button[type=submit]');
  await page.waitForFunction(() => window.axionTest.text().includes('from-snippet'));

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

  // Rename a tab, rebind a shortcut, add a profile.
  await page.dblclick('.tab.active .label');
  await page.fill('#f-name', 'Work');
  await page.click('button[type=submit]');
  await page.waitForFunction(() => document.querySelector('.tab.active .label').textContent === 'Work');
  await page.click('.rail-btn[data-panel="settings"]');
  await page.click('#open-shortcuts');
  await page.click('.shortcut .key[data-action="newTab"]');
  await page.keyboard.press('Control+Alt+KeyN');
  await page.waitForFunction(() => /N$/.test(document.querySelector('.shortcut .key[data-action="newTab"]').textContent));
  await shot('6-shortcuts.png');
  await page.click('text=Done');
  const tabsBefore = await page.evaluate(() => document.querySelectorAll('.tab').length);
  await page.keyboard.press('Control+Alt+KeyN');
  await page.waitForFunction((n) => document.querySelectorAll('.tab').length === n + 1, tabsBefore);
  await page.click('text=Add profile');
  await page.fill('#f-name', 'Project');
  await page.fill('#f-cwd', startDir);
  await page.selectOption('#f-color', '#34d399');
  await page.click('button[type=submit]');
  await page.click('.row .main:has-text("Project")');
  await page.waitForFunction((n) => document.querySelectorAll('.tab').length === n + 2, tabsBefore);
  if (process.platform !== 'win32') await page.waitForFunction((d) => window.axionTest.panes()[0].cwd === d, startDir);
  await shot('7-settings.png');
  await page.click('.rail-btn[data-panel="settings"]');
  await page.click('.tab:has-text("Work")');

  // A second launch hands its command to the running window as a new tab, then exits.
  if (process.platform !== 'win32') {
    const before = await page.evaluate(() => document.querySelectorAll('.tab').length);
    const second = require('child_process').spawn(executablePath, [...baseArgs, '-e', 'sh', '-c', 'echo from-second-launch; sleep 20'], { env, cwd: startDir, stdio: 'ignore' });
    const exited = new Promise((resolve) => second.on('exit', resolve));
    await page.waitForFunction((n) => document.querySelectorAll('.tab').length === n + 1, before, { timeout: 15000 });
    await page.waitForFunction(() => window.axionTest.text().includes('from-second-launch'));
    await exited;
    await shot('5-second-launch.png');
  }

  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'data.json'), 'utf8'));
  assert.strictEqual(saved.snippets.length, 1);
  assert.strictEqual(saved.hosts[0].host, '203.0.113.10');
  assert.strictEqual(saved.settings.theme, 'light');
  assert.deepStrictEqual(errors, [], 'no renderer errors');

  // Restart: tabs, splits, names and folders come back.
  const before = await page.evaluate(() => ({ tabs: document.querySelectorAll('.tab').length }));
  await page.waitForTimeout(1200);
  await app.close();
  const app2 = await electron.launch({ executablePath, args: baseArgs, env });
  const page2 = await app2.firstWindow();
  await page2.waitForFunction((n) => document.querySelectorAll('.tab').length === n, before.tabs, { timeout: 15000 });
  await page2.click('.tab:has-text("Work")');
  await page2.waitForFunction(() => document.querySelectorAll('.tab-view:not([hidden]) .pane').length === 2);
  if (process.platform !== 'win32') await page2.waitForFunction((d) => window.axionTest.panes().every((p) => p.cwd === d), startDir, { timeout: 10000 });
  await page2.screenshot({ path: path.join(out, '8-restored.png') });
  await app2.close();
  return console.log('smoke test passed');
  // eslint-disable-next-line no-unreachable
  await app.close();
  console.log('smoke test passed');
})().catch((err) => { console.error(err); process.exit(1); });
