// Optional system integration: default terminal on Linux, Explorer menu on Windows.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function run(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 8000, windowsHide: true }, (err) => resolve(!err)));
}

const DESKTOP_ID = 'axion.desktop';

/** Makes Axion the user's default terminal where the desktop has a per-user setting. Returns report lines. */
async function makeDefaultLinux({ home, env = process.env, exec, runner = run }) {
  const lines = [];
  const systemInstall = fs.existsSync('/usr/share/applications/' + DESKTOP_ID);
  if (!systemInstall) {
    // AppImage or unpacked build: give the desktop a launcher entry to point at.
    const dir = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'applications');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, DESKTOP_ID), [
      '[Desktop Entry]', 'Type=Application', 'Name=Axion', 'Comment=Terminal',
      `Exec="${exec.replace(/(["\\$`])/g, '\\$1')}" %U`, 'Terminal=false',
      'Categories=System;TerminalEmulator;', 'MimeType=x-scheme-handler/ssh;',
      'X-TerminalArgExec=-e', 'X-TerminalArgDir=--working-directory', '',
    ].join('\n'));
    lines.push('Added an Axion launcher entry for your user account.');
  }

  const configDir = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const listFile = path.join(configDir, 'xdg-terminals.list');
  let existing = [];
  try { existing = fs.readFileSync(listFile, 'utf8').split('\n').filter((l) => l.trim() && l.trim() !== DESKTOP_ID); } catch (_) {}
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(listFile, [DESKTOP_ID, ...existing, ''].join('\n'));
  lines.push('Set as first choice for apps that use the cross-desktop terminal setting (xdg-terminal-exec).');

  for (const [name, schema] of [['GNOME', 'org.gnome.desktop.default-applications.terminal'], ['Cinnamon', 'org.cinnamon.desktop.default-applications.terminal']]) {
    if (await runner('gsettings', ['set', schema, 'exec', exec]) && await runner('gsettings', ['set', schema, 'exec-arg', '-e'])) lines.push(`Set as the ${name} default terminal.`);
  }
  if (/KDE/i.test(env.XDG_CURRENT_DESKTOP || '')) {
    for (const tool of ['kwriteconfig6', 'kwriteconfig5']) {
      const args = (key, value) => ['--file', 'kdeglobals', '--group', 'General', '--key', key, value];
      if (await runner(tool, args('TerminalApplication', exec)) && await runner(tool, args('TerminalService', DESKTOP_ID))) { lines.push('Set as the KDE default terminal.'); break; }
    }
  }
  if (fs.existsSync('/usr/bin/axion')) {
    lines.push('For programs that use x-terminal-emulator (Debian, Ubuntu), an administrator also needs to run: sudo update-alternatives --set x-terminal-emulator /usr/bin/axion');
  }
  return lines;
}

/** Adds "Open in Axion" to the right-click menu for folders, for the current user. */
async function addExplorerMenuWindows({ exe, runner = run }) {
  let ok = true;
  for (const where of ['Directory\\shell\\Axion', 'Directory\\Background\\shell\\Axion']) {
    const key = `HKCU\\Software\\Classes\\${where}`;
    // "%V." rather than "%V": a drive root ends in a backslash, which would swallow the closing quote.
    ok = await runner('reg', ['add', key, '/ve', '/d', 'Open in Axion', '/f']) && ok;
    ok = await runner('reg', ['add', key, '/v', 'Icon', '/d', exe, '/f']) && ok;
    ok = await runner('reg', ['add', `${key}\\command`, '/ve', '/d', `"${exe}" --working-directory "%V."`, '/f']) && ok;
  }
  return ok
    ? ['"Open in Axion" was added to the right-click menu for folders. On Windows 11 it appears under "Show more options".']
    : ['Could not update the right-click menu. Windows refused the registry change.'];
}

module.exports = { makeDefaultLinux, addExplorerMenuWindows };
