const { app, BrowserWindow, ipcMain, Menu, dialog, shell, clipboard, safeStorage } = require('electron');
const path = require('path');
const { Store } = require('./store');
const { SessionManager, listShells } = require('./sessions');
const { parseArgs, parseSshUrl, fileCommand, isPlain } = require('./cli');
const integrate = require('./integrate');
const { readSshConfig } = require('./sshconfig');
const { Sync, SYNCED_KEYS } = require('./sync');

if (process.env.AIO_USER_DATA) app.setPath('userData', process.env.AIO_USER_DATA);

// One running copy: a second launch hands its arguments to the first and exits.
// In development the app folder is itself an argument ("electron ."); drop it.
const ownArgs = process.argv.slice(1).filter((a) => app.isPackaged || path.resolve(a) !== app.getAppPath());
if (!app.requestSingleInstanceLock({ argv: ownArgs, cwd: process.cwd() })) app.exit(0);

let win = null;
let store = null;
let sessions = null;
let sync = null;

// Saved passwords and passphrases, encrypted with the operating system's keychain.
const secrets = {
  available() {
    try { return safeStorage.isEncryptionAvailable() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'); }
    catch (_) { return false; }
  },
  get(hostId, kind) {
    try { const v = ((store.get('secrets') || {})[hostId] || {})[kind]; return v ? safeStorage.decryptString(Buffer.from(v, 'base64')) : null; }
    catch (_) { return null; }
  },
  set(hostId, kind, value) {
    if (!this.available()) return;
    const all = { ...(store.get('secrets') || {}) };
    all[hostId] = { ...(all[hostId] || {}), [kind]: safeStorage.encryptString(value).toString('base64') };
    store.set('secrets', all);
  },
  forget(hostId, kind) {
    const all = { ...(store.get('secrets') || {}) };
    if (!all[hostId]) return;
    if (kind) { all[hostId] = { ...all[hostId] }; delete all[hostId][kind]; } else delete all[hostId];
    store.set('secrets', all);
  },
};

// Launch requests: "open a tab in this folder / running this command / to this SSH host".
let nextLaunchId = 1;
let rendererReady = false;
const queued = [];
const commands = new Map(); // launch id -> command; the window only ever sees the id

function launch(req) {
  const id = nextLaunchId++;
  if (req.command) commands.set(id, req.command);
  const msg = { id, cwd: req.cwd, ssh: req.ssh, implicit: !!req.implicit, title: req.command ? path.basename(req.command[0]) : null, hasCommand: !!req.command };
  if (rendererReady && win && !win.isDestroyed()) {
    win.webContents.send('launch:open', msg);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else {
    queued.push(msg);
    if (app.isReady() && !win) createWindow();
  }
}

function launchPath(target) {
  let stat = null;
  try { stat = require('fs').statSync(target); } catch (_) { return; }
  if (stat.isDirectory()) launch({ cwd: target, command: null, ssh: null });
  else launch({ cwd: path.dirname(target), command: fileCommand(target), ssh: null });
}

app.on('second-instance', (_e, _argv, _cwd, data) => {
  const req = parseArgs((data && data.argv) || [], data && data.cwd);
  launch(req);
});
// macOS delivers opened files, folders and links as events, sometimes before the app is ready.
app.on('open-file', (e, file) => { e.preventDefault(); launchPath(file); });
app.on('open-url', (e, url) => { e.preventDefault(); const ssh = parseSshUrl(url); if (ssh) launch({ cwd: null, command: null, ssh }); });

function confirmHostKey({ host, fingerprint, previous }) {
  if (process.env.AIO_TEST_TRUST_HOSTS === '1') return Promise.resolve(true);
  const changed = !!previous;
  return dialog.showMessageBox(win, {
    type: changed ? 'warning' : 'question',
    buttons: changed ? ['Cancel', 'Trust new key'] : ['Cancel', 'Trust and connect'],
    defaultId: changed ? 0 : 1,
    cancelId: 0,
    title: changed ? 'Host key has changed' : 'Unknown host',
    message: changed
      ? `The host key for ${host} has CHANGED since you last connected.`
      : `The authenticity of ${host} can't be established.`,
    detail: changed
      ? `This can mean the server was reinstalled, or that someone is intercepting the connection.\n\nPrevious: ${previous}\nNew: ${fingerprint}`
      : `Key fingerprint:\n${fingerprint}\n\nTrust this host and continue connecting?`,
  }).then((r) => r.response === 1);
}

function buildMenu() {
  // The default menu binds Ctrl+W / Ctrl+R, which shells need. Windows and Linux get no menu;
  // macOS keeps a minimal one so the standard app, edit and window commands work.
  if (process.platform !== 'darwin') return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: 'Edit', submenu: [{ role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    { role: 'windowMenu' },
  ]));
}

function createWindow() {
  const settings = store.get('settings');
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 640, minHeight: 400,
    backgroundColor: settings.theme === 'light' ? '#eef0f4' : '#0f1115',
    title: 'Axion',
    icon: path.join(__dirname, '..', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    const busy = process.env.AIO_NO_CONFIRM ? 0 : sessions.busyCount();
    if (!busy) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Cancel', 'Close anyway'], defaultId: 0, cancelId: 0,
      message: `${busy} pane${busy === 1 ? ' is' : 's are'} still running something.`,
      detail: 'Closing Axion will stop running programs and disconnect SSH sessions.',
    });
    if (choice === 0) e.preventDefault();
  });
  win.on('closed', () => { win = null; rendererReady = false; });
}

app.whenReady().then(() => {
  store = new Store(app.getPath('userData'));
  sync = new Sync(store, () => { if (win && !win.isDestroyed()) win.webContents.send('store:changed'); });
  sync.start();
  sessions = new SessionManager({
    store,
    secrets,
    confirmHostKey,
    send: (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); },
  });

  const EDITABLE = new Set(['hosts', 'snippets', 'profiles', 'settings', 'layout']);
  ipcMain.handle('store:load', () => ({
    hosts: store.get('hosts'), snippets: store.get('snippets'), profiles: store.get('profiles') || [], settings: store.get('settings'),
    layout: store.get('layout'), canSaveSecrets: secrets.available(), home: app.getPath('home'),
  }));
  ipcMain.handle('store:set', (_e, key, value) => {
    if (!EDITABLE.has(key)) return;
    const oldDir = key === 'settings' ? sync.dir() : null;
    store.set(key, value);
    if (key === 'hosts') { // forget saved credentials of hosts that were deleted
      const ids = new Set(value.map((h) => h.id));
      for (const id of Object.keys(store.get('secrets') || {})) if (!ids.has(id)) secrets.forget(id);
    }
    if (key === 'settings' && sync.dir() !== oldDir) sync.start();
    else if (SYNCED_KEYS.includes(key)) sync.push();
  });
  ipcMain.handle('session:info', (_e, id) => sessions.info(id));
  ipcMain.handle('secret:has', (_e, hostId, kind) => !!secrets.get(hostId, kind));
  ipcMain.handle('secret:forget', (_e, hostId) => secrets.forget(hostId));
  ipcMain.handle('ssh:importConfig', () => readSshConfig());
  ipcMain.handle('dialog:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a folder', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('sftp:list', (_e, id, dir) => sessions.sftpList(id, dir));
  ipcMain.handle('sftp:download', async (_e, id, remotePath) => {
    const r = await dialog.showSaveDialog(win, { title: 'Save file', defaultPath: path.join(app.getPath('downloads'), path.posix.basename(remotePath)) });
    if (r.canceled) return null;
    await sessions.sftpDo(id, 'download', remotePath, r.filePath);
    return r.filePath;
  });
  ipcMain.handle('sftp:upload', async (_e, id, remoteDir) => {
    const r = await dialog.showOpenDialog(win, { title: 'Upload files', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return 0;
    for (const file of r.filePaths) await sessions.sftpDo(id, 'upload', file, path.posix.join(remoteDir, path.basename(file)));
    return r.filePaths.length;
  });
  ipcMain.handle('sftp:mkdir', (_e, id, dir) => sessions.sftpDo(id, 'mkdir', dir));
  ipcMain.handle('sftp:remove', (_e, id, target, isDir) => sessions.sftpDo(id, isDir ? 'rmdir' : 'remove', target));
  ipcMain.handle('shells:list', () => listShells());
  ipcMain.handle('session:create', (_e, opts) => {
    if (opts.type === 'ssh') return sessions.createSsh(opts);
    const command = commands.get(opts.launchId) || null;
    commands.delete(opts.launchId);
    return sessions.createLocal({ ...opts, command });
  });
  ipcMain.handle('launch:drain', () => { rendererReady = true; return queued.splice(0); });
  ipcMain.handle('integrate:run', async (_e, action) => {
    try {
      if (action === 'default-terminal' && process.platform === 'linux') {
        const exec = process.env.APPIMAGE || (require('fs').existsSync('/usr/bin/axion') ? 'axion' : process.execPath);
        return await integrate.makeDefaultLinux({ home: app.getPath('home'), exec });
      }
      if (action === 'explorer-menu' && process.platform === 'win32') return await integrate.addExplorerMenuWindows({ exe: process.execPath });
      if (action === 'ssh-links') {
        return [app.setAsDefaultProtocolClient('ssh') ? 'Axion will now open ssh:// links.' : 'The system did not accept Axion as the app for ssh:// links.'];
      }
      return ['That option is not available on this system.'];
    } catch (err) { return [`Something went wrong: ${err.message}`]; }
  });
  ipcMain.on('session:write', (_e, id, data) => sessions.write(id, data));
  ipcMain.on('session:resize', (_e, id, cols, rows) => sessions.resize(id, cols, rows));
  ipcMain.on('session:kill', (_e, id) => sessions.kill(id));
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('dialog:pickKey', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a private key', properties: ['openFile', 'showHiddenFiles'], defaultPath: path.join(app.getPath('home'), '.ssh') });
    return r.canceled ? null : r.filePaths[0];
  });

  const first = parseArgs(ownArgs, process.cwd());
  if (!isPlain(first) || !queued.length) launch(first);
  buildMenu();
  if (!win) createWindow();

  // Updates come from the project's GitHub releases; failures (offline, unsigned build) are ignored.
  if (app.isPackaged && store.get('settings').autoUpdate !== false) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.on('error', () => {});
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    } catch (_) { /* updater unavailable in this build */ }
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (sessions) sessions.killAll();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => { if (sessions) sessions.killAll(); });
