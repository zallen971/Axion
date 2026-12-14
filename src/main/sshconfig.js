// Reads hosts from an OpenSSH client config file (~/.ssh/config).
const fs = require('fs');
const os = require('os');
const path = require('path');

function parseSshConfig(text) {
  const hosts = [];
  let current = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"(.*)"$/, '$1');
    if (key === 'host') {
      current = value.split(/\s+/).filter((a) => !/[*?!]/.test(a)).map((alias) => ({ alias }));
      hosts.push(...current);
    } else if (key === 'match') current = [];
    else for (const h of current) if (h[key] === undefined) h[key] = value;
  }
  return hosts.map((h) => {
    const key = h.identityfile ? h.identityfile.replace(/^~(?=$|\/)/, os.homedir()) : '';
    return {
      name: h.alias,
      host: (h.hostname || h.alias).replace(/%h/g, h.alias),
      port: Number(h.port) || 22,
      username: h.user || os.userInfo().username,
      auth: key ? 'key' : (process.env.SSH_AUTH_SOCK ? 'agent' : 'password'),
      keyPath: key,
      jumpAlias: h.proxyjump && h.proxyjump !== 'none' ? h.proxyjump.split(',')[0].replace(/^.*@/, '').replace(/:\d+$/, '') : '',
      forwards: [h.localforward && `L ${h.localforward.replace(/\s+/, ' ')}`, h.remoteforward && `R ${h.remoteforward.replace(/\s+/, ' ')}`].filter(Boolean).join('\n'),
    };
  });
}

function readSshConfig(file = path.join(os.homedir(), '.ssh', 'config')) {
  try { return parseSshConfig(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

module.exports = { parseSshConfig, readSshConfig };
