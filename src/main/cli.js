// Turns command-line arguments (and opened files, folders and ssh:// links) into launch requests.
const fs = require('fs');
const os = require('os');
const path = require('path');

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }

function parseSshUrl(text) {
  try {
    const u = new URL(text);
    if (u.protocol !== 'ssh:' || !u.hostname) return null;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!/^[A-Za-z0-9._:-]+$/.test(host) || host.startsWith('-')) return null;
    return { host, port: Number(u.port) || 22, username: decodeURIComponent(u.username) || os.userInfo().username };
  } catch (_) { return null; }
}

// The command that runs a file someone opened with Axion (a script or a program).
function fileCommand(file) {
  if (process.platform === 'win32') return /\.(bat|cmd)$/i.test(file) ? ['cmd.exe', '/c', file] : [file];
  let executable = true;
  try { fs.accessSync(file, fs.constants.X_OK); } catch (_) { executable = false; }
  return executable ? [file] : ['/bin/sh', file];
}

/**
 * argv: the arguments after the program name. invokedCwd: the folder the launcher ran in.
 * Returns { cwd, command, ssh }; all null means "open a normal tab".
 */
function parseArgs(argv, invokedCwd) {
  const req = { cwd: null, command: null, ssh: null, implicit: false };
  const base = invokedCwd || os.homedir();
  let dir = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' || a === '-x' || a === '--command' || a === '--') {
      const rest = argv.slice(i + 1);
      if (rest.length === 1 && /\s/.test(rest[0]) && !isFile(rest[0])) {
        // One string holding a whole command line: let a shell split it.
        req.command = process.platform === 'win32' ? ['cmd.exe', '/c', rest[0]] : [process.env.SHELL || '/bin/sh', '-c', rest[0]];
      } else if (rest.length) req.command = rest;
      break;
    }
    if (a === '--working-directory' || a === '--cwd' || a === '-d') { dir = argv[++i] || null; continue; }
    if (a.startsWith('--working-directory=')) { dir = a.slice('--working-directory='.length); continue; }
    if (a.startsWith('-')) continue; // Electron and Chromium switches
    if (/^ssh:\/\//i.test(a)) { req.ssh = parseSshUrl(a); continue; }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) continue;
    const target = path.resolve(base, a);
    if (isDir(target)) dir = target;
    else if (isFile(target)) { req.command = fileCommand(target); if (!dir) dir = path.dirname(target); }
  }
  if (dir) {
    const resolved = path.resolve(base, dir.replace(/^~(?=$|[\\/])/, os.homedir()));
    if (isDir(resolved)) req.cwd = resolved;
  }
  // File managers often set the folder as the launcher's working directory instead of passing a flag.
  if (!req.cwd && !req.ssh && process.platform !== 'win32' && invokedCwd && invokedCwd !== '/' && isDir(invokedCwd)) {
    req.cwd = invokedCwd;
    if (!req.command) req.implicit = true; // nothing was asked for: restoring the last session may replace this
  }
  return req;
}

const isPlain = (req) => !req.command && !req.ssh && !req.cwd;

module.exports = { parseArgs, parseSshUrl, fileCommand, isPlain };
