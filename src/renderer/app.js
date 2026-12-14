/* Renderer: tabs, split panes, sidebar panels, dialogs and the command palette. */
(() => {
  'use strict';
  const api = window.api;
  const isMac = api.platform === 'darwin';
  const $ = (sel, root = document) => root.querySelector(sel);

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null) node.append(c);
    return node;
  }

  const THEMES = {
    dark: {
      background: '#0b0d10', foreground: '#d7dae0', cursor: '#d7dae0', cursorAccent: '#0b0d10', selectionBackground: '#3b2f63',
      black: '#1b1f27', red: '#ff7b72', green: '#7ee787', yellow: '#e3b341', blue: '#79c0ff', magenta: '#d2a8ff', cyan: '#5eead4', white: '#d7dae0',
      brightBlack: '#6b7483', brightRed: '#ffa198', brightGreen: '#a5f0ae', brightYellow: '#f2cc60', brightBlue: '#a5d6ff', brightMagenta: '#e2c5ff', brightCyan: '#99f6e4', brightWhite: '#ffffff',
    },
    light: {
      background: '#ffffff', foreground: '#1f2430', cursor: '#1f2430', cursorAccent: '#ffffff', selectionBackground: '#ddd2fb',
      black: '#1f2430', red: '#cf222e', green: '#1a7f37', yellow: '#8a6100', blue: '#0550ae', magenta: '#8250df', cyan: '#0f766e', white: '#6b7280',
      brightBlack: '#4b5563', brightRed: '#a40e26', brightGreen: '#116329', brightYellow: '#6f4e00', brightBlue: '#0a3d91', brightMagenta: '#6639ba', brightCyan: '#115e59', brightWhite: '#374151',
    },
  };
  const FONT = '"JetBrains Mono", "Cascadia Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';

  const state = { hosts: [], snippets: [], settings: { theme: 'dark', fontSize: 13, defaultShell: '' }, shells: [] };
  const tabs = [];
  let activeTab = null;
  let openPanel = null;
  let uid = 1;
  const panesBySession = new Map();
  const pendingData = new Map();

  const workspace = $('#workspace');
  const tabsEl = $('#tabs');
  const panelEl = $('#panel');
  const overlay = $('#overlay');

  // ---------- sessions ----------

  api.onData((id, data) => {
    const pane = panesBySession.get(id);
    if (pane) pane.term.write(data);
    else (pendingData.get(id) || pendingData.set(id, []).get(id)).push(data);
  });
  api.onExit((id, info) => {
    const pane = panesBySession.get(id);
    if (!pane) return;
    panesBySession.delete(id);
    pane.sessionId = null;
    if (info && info.ssh) markDead(pane, 'Connection closed.');
    else closePane(pane);
  });

  function markDead(pane, message) {
    pane.dead = true;
    pane.term.write(`\r\n\x1b[2m[${message} Press Enter to reconnect.]\x1b[0m\r\n`);
  }

  function cleanError(err) {
    return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': /, '').replace(/^Error: /, '');
  }

  async function startSession(pane, secrets = {}) {
    const spec = pane.spec;
    pane.dead = false;
    if (spec.type === 'ssh') {
      const h = spec.host;
      if (h.auth === 'password' && secrets.password == null) {
        const r = await formDialog({ title: `Password for ${h.username}@${h.host}`, submit: 'Connect', fields: [{ key: 'password', label: 'Password', type: 'password' }] });
        if (!r) return markDead(pane, 'Cancelled.');
        secrets = { ...secrets, password: r.password };
      }
      pane.term.write(`\x1b[2mConnecting to ${h.username}@${h.host}:${h.port || 22}…\x1b[0m\r\n`);
    }
    try {
      const res = await api.createSession({ ...spec, ...secrets, cols: pane.term.cols, rows: pane.term.rows });
      delete spec.launchId;
      pane.sessionId = res.id;
      panesBySession.set(res.id, pane);
      setPaneTitle(pane, res.title);
      for (const chunk of pendingData.get(res.id) || []) pane.term.write(chunk);
      pendingData.delete(res.id);
      api.resize(res.id, pane.term.cols, pane.term.rows);
    } catch (err) {
      const msg = cleanError(err);
      if (spec.type === 'ssh' && spec.host.auth === 'key' && !secrets.passphrase && /passphrase|encrypted/i.test(msg)) {
        const r = await formDialog({ title: 'Key passphrase', submit: 'Unlock', fields: [{ key: 'passphrase', label: `Passphrase for ${spec.host.keyPath}`, type: 'password' }] });
        if (r) return startSession(pane, { ...secrets, passphrase: r.passphrase });
      }
      pane.term.write(`\x1b[31m${msg}\x1b[0m\r\n`);
      markDead(pane, 'Could not start the session.');
    }
  }

  // ---------- panes and split tree ----------

  function createPane(tab, spec) {
    const term = new Terminal({
      fontFamily: FONT, fontSize: state.settings.fontSize, theme: THEMES[state.settings.theme],
      cursorBlink: true, scrollback: 10000, allowProposedApi: true, macOptionIsMeta: true,
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon.WebLinksAddon());

    const titleEl = el('span', { class: 'title', text: spec.type === 'ssh' ? spec.host.name : 'shell' });
    const hostEl = el('div', { class: 'term-host' });
    const pane = { id: uid++, tab, spec, term, fit, hostEl, titleEl, sessionId: null, dead: false, opened: false, title: titleEl.textContent };
    pane.el = el('section', { class: 'pane', onmousedown: () => focusPane(pane) },
      el('div', { class: 'pane-head' }, titleEl,
        el('button', { 'aria-label': 'Close pane', title: 'Close pane', text: '×', onclick: (e) => { e.stopPropagation(); closePane(pane); } })),
      hostEl);

    term.onData((data) => {
      if (pane.dead) { if (data === '\r') startSession(pane); return; }
      if (pane.sessionId) api.write(pane.sessionId, data);
    });
    term.onTitleChange((t) => { if (t) setPaneTitle(pane, t); });
    term.onResize(({ cols, rows }) => { if (pane.sessionId) api.resize(pane.sessionId, cols, rows); updateStatus(); });
    pane.observer = new ResizeObserver(() => fitPane(pane));
    pane.observer.observe(hostEl);
    return pane;
  }

  function fitPane(pane) {
    if (!pane.opened || !pane.hostEl.clientWidth || !pane.hostEl.clientHeight) return;
    try { pane.fit.fit(); } catch (_) { /* not laid out yet */ }
  }

  function openPane(pane) {
    pane.term.open(pane.hostEl);
    pane.opened = true;
    fitPane(pane);
    startSession(pane);
  }

  function setPaneTitle(pane, title) {
    pane.title = title;
    pane.titleEl.textContent = title;
    renderTabs();
    updateStatus();
  }

  function panesOf(node, out = []) {
    if (!node) return out;
    if (node.split) { panesOf(node.a, out); panesOf(node.b, out); } else out.push(node);
    return out;
  }

  function findParent(node, target, parent = null) {
    if (node === target) return parent;
    if (!node.split) return undefined;
    const inA = findParent(node.a, target, node);
    return inA !== undefined ? inA : findParent(node.b, target, node);
  }

  function buildNode(node) {
    if (!node.split) return node.el;
    const a = el('div', { class: 'cell' }, buildNode(node.a));
    const b = el('div', { class: 'cell' }, buildNode(node.b));
    const apply = () => { a.style.flex = `${node.ratio} 1 0`; b.style.flex = `${1 - node.ratio} 1 0`; };
    apply();
    const divider = el('div', { class: 'divider', role: 'separator' });
    const box = el('div', { class: `split dir-${node.dir}` }, a, divider, b);
    divider.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const move = (ev) => {
        const r = box.getBoundingClientRect();
        const ratio = node.dir === 'row' ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
        node.ratio = Math.min(0.9, Math.max(0.1, ratio));
        apply();
      };
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    return box;
  }

  function renderTab(tab) {
    tab.view.replaceChildren(buildNode(tab.root));
  }

  function focusPane(pane) {
    if (!pane) return;
    pane.tab.activePane = pane;
    for (const p of panesOf(pane.tab.root)) p.el.classList.toggle('active', p === pane);
    if (pane.tab === activeTab && overlay.hidden) pane.term.focus();
    renderTabs();
    updateStatus();
  }

  function defaultSpec() {
    return { type: 'local', shellPath: state.settings.defaultShell || (state.shells[0] && state.shells[0].path) };
  }

  function newTab(spec = defaultSpec()) {
    const tab = { id: uid++, view: el('div', { class: 'tab-view' }) };
    const pane = createPane(tab, spec);
    tab.root = pane;
    tab.activePane = pane;
    tabs.push(tab);
    workspace.append(tab.view);
    renderTab(tab);
    activateTab(tab);
    openPane(pane);
    focusPane(pane);
    return tab;
  }

  function activateTab(tab) {
    activeTab = tab;
    for (const t of tabs) t.view.hidden = t !== tab;
    renderTabs();
    requestAnimationFrame(() => { panesOf(tab.root).forEach(fitPane); focusPane(tab.activePane); });
  }

  function splitActive(dir) {
    const tab = activeTab;
    if (!tab) return;
    const target = tab.activePane;
    const pane = createPane(tab, defaultSpec());
    const node = { split: true, dir, a: target, b: pane, ratio: 0.5 };
    const parent = findParent(tab.root, target);
    if (!parent) tab.root = node;
    else if (parent.a === target) parent.a = node;
    else parent.b = node;
    renderTab(tab);
    openPane(pane);
    focusPane(pane);
  }

  function closePane(pane) {
    const tab = pane.tab;
    if (!tabs.includes(tab) || !panesOf(tab.root).includes(pane)) return;
    if (pane.sessionId) { panesBySession.delete(pane.sessionId); api.kill(pane.sessionId); }
    pane.observer.disconnect();
    pane.term.dispose();
    const parent = findParent(tab.root, pane);
    if (!parent) return closeTab(tab, true);
    const sibling = parent.a === pane ? parent.b : parent.a;
    const grand = findParent(tab.root, parent);
    if (!grand) tab.root = sibling;
    else if (grand.a === parent) grand.a = sibling;
    else grand.b = sibling;
    renderTab(tab);
    if (tab.activePane === pane) focusPane(panesOf(sibling)[0]);
    else focusPane(tab.activePane);
  }

  function closeTab(tab, alreadyDisposed = false) {
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    if (!alreadyDisposed) {
      for (const p of panesOf(tab.root)) {
        if (p.sessionId) { panesBySession.delete(p.sessionId); api.kill(p.sessionId); }
        p.observer.disconnect();
        p.term.dispose();
      }
    }
    tabs.splice(index, 1);
    tab.view.remove();
    if (!tabs.length) return newTab();
    if (activeTab === tab) activateTab(tabs[Math.min(index, tabs.length - 1)]);
    else renderTabs();
  }

  function cycleTab(step) {
    if (tabs.length < 2) return;
    activateTab(tabs[(tabs.indexOf(activeTab) + step + tabs.length) % tabs.length]);
  }

  function cyclePane(step) {
    const panes = panesOf(activeTab.root);
    focusPane(panes[(panes.indexOf(activeTab.activePane) + step + panes.length) % panes.length]);
  }

  function renderTabs() {
    tabsEl.replaceChildren(...tabs.map((tab) => {
      const active = tab === activeTab;
      return el('button', { class: `tab${active ? ' active' : ''}`, role: 'tab', 'aria-selected': String(active), title: tab.activePane.title, onclick: () => activateTab(tab) },
        el('span', { class: 'dot' }),
        el('span', { class: 'label', text: tab.activePane.title }),
        el('span', { class: 'close', role: 'button', 'aria-label': 'Close tab', text: '×', onclick: (e) => { e.stopPropagation(); closeTab(tab); } }));
    }));
  }

  function updateStatus() {
    const pane = activeTab && activeTab.activePane;
    if (!pane) return;
    const count = panesOf(activeTab.root).length;
    $('#status-title').textContent = pane.spec.type === 'ssh' ? `ssh · ${pane.spec.host.username}@${pane.spec.host.host}` : `local · ${pane.title}`;
    $('#status-panes').textContent = `${count} pane${count === 1 ? '' : 's'}`;
    $('#status-size').textContent = `${pane.term.cols}×${pane.term.rows}`;
  }

  // ---------- dialogs ----------

  let closeDialog = null;
  function showDialog(node, onClose) {
    if (closeDialog) closeDialog();
    overlay.replaceChildren(node);
    overlay.hidden = false;
    closeDialog = () => {
      overlay.hidden = true;
      overlay.replaceChildren();
      closeDialog = null;
      if (onClose) onClose();
      if (activeTab) focusPane(activeTab.activePane);
    };
  }
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && closeDialog) closeDialog(); });

  function formDialog({ title, message, fields = [], submit = 'Save', error }) {
    return new Promise((resolve) => {
      let result = null;
      const inputs = {};
      const rows = fields.map((f) => {
        const id = `f-${f.key}`;
        let input;
        if (f.type === 'select') {
          input = el('select', { id }, f.options.map((o) => el('option', { value: o.value, text: o.label, selected: o.value === f.value })));
        } else if (f.type === 'textarea') {
          input = el('textarea', { id, placeholder: f.placeholder, spellcheck: 'false' });
          input.value = f.value || '';
        } else if (f.type === 'checkbox') {
          input = el('input', { id, type: 'checkbox' });
          input.checked = !!f.value;
          inputs[f.key] = input;
          return el('label', { class: 'check', for: id }, input, f.label);
        } else {
          input = el('input', { id, type: f.type === 'keyfile' ? 'text' : f.type || 'text', placeholder: f.placeholder, spellcheck: 'false', autocomplete: 'off' });
          input.value = f.value == null ? '' : f.value;
        }
        inputs[f.key] = input;
        const control = f.type === 'keyfile'
          ? el('div', { class: 'inline' }, input, el('button', { type: 'button', class: 'btn', text: 'Browse', onclick: async () => { const p = await api.pickKeyFile(); if (p) input.value = p; } }))
          : input;
        return el('div', { class: 'field' }, el('label', { for: id, text: f.label }), control);
      });
      const form = el('form', { class: 'dialog form' },
        el('h3', { text: title }),
        message ? el('p', { class: 'empty', text: message }) : null,
        error ? el('p', { class: 'error', text: error }) : null,
        rows,
        el('div', { class: 'actions' },
          el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => closeDialog() }),
          el('button', { type: 'submit', class: 'btn primary', text: submit })));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        result = {};
        for (const [k, input] of Object.entries(inputs)) result[k] = input.type === 'checkbox' ? input.checked : input.value;
        closeDialog();
      });
      showDialog(form, () => resolve(result));
      const first = form.querySelector('input, select, textarea, button[type=submit]');
      if (first) first.focus();
    });
  }

  // ---------- hosts and snippets ----------

  const save = (key) => api.saveStore(key, state[key]);

  async function editHost(host) {
    let draft = host ? { ...host } : { name: '', host: '', port: 22, username: '', group: '', auth: 'password', keyPath: '' };
    let error = null;
    for (;;) {
      const r = await formDialog({
        title: host ? 'Edit host' : 'Add SSH host', error,
        fields: [
          { key: 'name', label: 'Name', value: draft.name, placeholder: 'prod-web-01' },
          { key: 'host', label: 'Hostname or IP address', value: draft.host, placeholder: 'server.example.com' },
          { key: 'port', label: 'Port', type: 'number', value: draft.port },
          { key: 'username', label: 'Username', value: draft.username },
          { key: 'group', label: 'Group (optional)', value: draft.group, placeholder: 'Production' },
          { key: 'auth', label: 'Sign in with', type: 'select', value: draft.auth, options: [
            { value: 'password', label: 'Password (asked each time)' },
            { value: 'key', label: 'Private key file' },
            { value: 'agent', label: 'SSH agent' }] },
          { key: 'keyPath', label: 'Private key file (for key sign-in)', type: 'keyfile', value: draft.keyPath, placeholder: '~/.ssh/id_ed25519' },
        ],
      });
      if (!r) return;
      draft = { ...draft, ...r, name: r.name.trim(), host: r.host.trim(), username: r.username.trim(), group: r.group.trim(), port: Number(r.port) || 22, keyPath: r.keyPath.trim() };
      if (!draft.host || !draft.username) error = 'Hostname and username are required.';
      else if (draft.auth === 'key' && !draft.keyPath) error = 'Choose a private key file, or pick another sign-in method.';
      else break;
    }
    if (!draft.name) draft.name = `${draft.username}@${draft.host}`;
    if (host) Object.assign(host, draft);
    else state.hosts.push({ id: `h${Date.now()}`, ...draft });
    await save('hosts');
    renderPanel();
  }

  async function editSnippet(snippet) {
    let draft = snippet ? { ...snippet } : { name: '', command: '', run: true };
    let error = null;
    for (;;) {
      const r = await formDialog({
        title: snippet ? 'Edit snippet' : 'Add snippet', error,
        fields: [
          { key: 'name', label: 'Name', value: draft.name, placeholder: 'Deploy to staging' },
          { key: 'command', label: 'Command', type: 'textarea', value: draft.command, placeholder: './scripts/deploy.sh staging' },
          { key: 'run', label: 'Run immediately (press Enter for me)', type: 'checkbox', value: draft.run },
        ],
      });
      if (!r) return;
      draft = { ...draft, name: r.name.trim(), command: r.command, run: r.run };
      if (!draft.command.trim()) error = 'Enter a command.';
      else break;
    }
    if (!draft.name) draft.name = draft.command.trim().split('\n')[0].slice(0, 40);
    if (snippet) Object.assign(snippet, draft);
    else state.snippets.push({ id: `s${Date.now()}`, ...draft });
    await save('snippets');
    renderPanel();
  }

  async function removeItem(key, item, label) {
    const r = await formDialog({ title: `Delete ${label}?`, message: `"${item.name}" will be removed. This can't be undone.`, submit: 'Delete' });
    if (!r) return;
    state[key] = state[key].filter((x) => x !== item);
    await save(key);
    renderPanel();
  }

  // A launch request from the command line, an opened file or folder, or an ssh:// link.
  function openLaunch(req) {
    if (req.ssh) {
      const saved = state.hosts.find((h) => h.host === req.ssh.host && h.username === req.ssh.username && (Number(h.port) || 22) === req.ssh.port)
        || state.hosts.find((h) => h.host === req.ssh.host && (Number(h.port) || 22) === req.ssh.port);
      return connectHost(saved || { ...req.ssh, name: `${req.ssh.username}@${req.ssh.host}`, auth: 'password' });
    }
    const spec = defaultSpec();
    if (req.cwd) spec.cwd = req.cwd;
    if (req.hasCommand) spec.launchId = req.id;
    newTab(spec);
  }

  function connectHost(host) { newTab({ type: 'ssh', host: { ...host } }); }

  function runSnippet(snippet) {
    const pane = activeTab && activeTab.activePane;
    if (!pane || !pane.sessionId) return;
    pane.term.paste(snippet.command.replace(/\s+$/, ''));
    if (snippet.run) api.write(pane.sessionId, '\r');
    pane.term.focus();
  }

  // ---------- side panel ----------

  function row(title, subtitle, onMain, onEdit, onDelete) {
    return el('div', { class: 'row' },
      el('button', { class: 'main', onclick: onMain }, el('b', { text: title }), el('small', { text: subtitle })),
      el('button', { class: 'act', 'aria-label': `Edit ${title}`, title: 'Edit', text: '✎', onclick: onEdit }),
      el('button', { class: 'act', 'aria-label': `Delete ${title}`, title: 'Delete', text: '×', onclick: onDelete }));
  }

  function renderPanel() {
    for (const b of document.querySelectorAll('.rail-btn')) b.classList.toggle('active', b.dataset.panel === openPanel);
    panelEl.hidden = !openPanel;
    if (!openPanel) return;
    const head = (title, addLabel, onAdd) => el('div', { class: 'panel-head' }, el('h2', { text: title }),
      onAdd ? el('button', { class: 'btn small', text: addLabel, onclick: onAdd }) : null);
    const body = el('div', { class: 'panel-body' });

    if (openPanel === 'hosts') {
      const groups = new Map();
      for (const h of state.hosts) (groups.get(h.group || '') || groups.set(h.group || '', []).get(h.group || '')).push(h);
      for (const [group, hosts] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (group) body.append(el('div', { class: 'group-label', text: group }));
        for (const h of hosts) body.append(row(h.name, `${h.username}@${h.host}${h.port !== 22 ? ':' + h.port : ''}`, () => connectHost(h), () => editHost(h), () => removeItem('hosts', h, 'host')));
      }
      if (!state.hosts.length) body.append(el('div', { class: 'empty', text: 'No saved hosts yet. Add one to open SSH sessions in a click.' }));
      panelEl.replaceChildren(head('SSH hosts', 'Add host', () => editHost()), body);
    } else if (openPanel === 'snippets') {
      for (const s of state.snippets) body.append(row(s.name, s.command.split('\n')[0], () => runSnippet(s), () => editSnippet(s), () => removeItem('snippets', s, 'snippet')));
      if (!state.snippets.length) body.append(el('div', { class: 'empty', text: 'No snippets yet. Save commands you run often and send them to the active pane.' }));
      panelEl.replaceChildren(head('Snippets', 'Add snippet', () => editSnippet()), body);
    } else {
      const field = (label, control) => el('div', { class: 'field' }, el('label', { for: control.id, text: label }), control);
      const theme = el('select', { id: 'set-theme', onchange: (e) => setSetting('theme', e.target.value) },
        ['dark', 'light'].map((t) => el('option', { value: t, text: t[0].toUpperCase() + t.slice(1), selected: state.settings.theme === t })));
      const size = el('input', { id: 'set-size', type: 'number', min: '9', max: '28', value: String(state.settings.fontSize), onchange: (e) => setSetting('fontSize', Math.min(28, Math.max(9, Number(e.target.value) || 13))) });
      const current = state.settings.defaultShell || (state.shells[0] && state.shells[0].path);
      const shell = el('select', { id: 'set-shell', onchange: (e) => setSetting('defaultShell', e.target.value) },
        state.shells.map((s) => el('option', { value: s.path, text: s.name, selected: s.path === current })));
      body.style.padding = '4px 14px 12px';
      body.append(field('Theme', theme), field('Font size', size), field('Default shell', shell));
      const integration = [];
      if (api.platform === 'linux') integration.push(['Make Axion the default terminal', 'default-terminal']);
      if (api.platform === 'win32') integration.push(['Add "Open in Axion" to folder menus', 'explorer-menu']);
      integration.push(['Open ssh:// links with Axion', 'ssh-links']);
      body.append(el('div', { class: 'group-label', text: 'System', style: 'padding-left:0' }));
      for (const [label, action] of integration) {
        body.append(el('button', { class: 'btn', style: 'margin-bottom:8px;text-align:left', text: label, 'data-integrate': action, onclick: async () => {
          const lines = await api.integrate(action);
          formDialog({ title: label, message: lines.join('\n\n'), submit: 'OK' });
        } }));
      }
      panelEl.replaceChildren(head('Settings'), body);
    }
  }

  function togglePanel(name) {
    openPanel = openPanel === name ? null : name;
    renderPanel();
  }

  function setSetting(key, value) {
    state.settings[key] = value;
    save('settings');
    applySettings();
  }

  function applySettings() {
    document.documentElement.dataset.theme = state.settings.theme;
    for (const tab of tabs) for (const p of panesOf(tab.root)) {
      p.term.options.theme = THEMES[state.settings.theme];
      p.term.options.fontSize = state.settings.fontSize;
      fitPane(p);
    }
  }

  // ---------- command palette ----------

  const key = (win, mac) => (isMac ? mac : win);
  function paletteItems() {
    const items = [];
    for (const s of state.snippets) items.push({ group: 'Snippets', name: s.name, hint: s.command.split('\n')[0], run: () => runSnippet(s) });
    for (const h of state.hosts) items.push({ group: 'Hosts', name: `Connect to ${h.name}`, hint: `${h.username}@${h.host}`, run: () => connectHost(h) });
    const action = (name, hint, run) => items.push({ group: 'Actions', name, hint, run });
    action('New tab', key('Ctrl+Shift+T', '⌘T'), () => newTab());
    for (const s of state.shells) action(`New tab: ${s.name}`, s.path, () => newTab({ type: 'local', shellPath: s.path }));
    action('Split pane right', key('Ctrl+Shift+D', '⌘D'), () => splitActive('row'));
    action('Split pane down', key('Ctrl+Shift+E', '⇧⌘D'), () => splitActive('col'));
    action('Close pane', key('Ctrl+Shift+W', '⌘W'), () => closePane(activeTab.activePane));
    action('Next tab', 'Ctrl+Tab', () => cycleTab(1));
    action('Previous tab', 'Ctrl+Shift+Tab', () => cycleTab(-1));
    action('Focus next pane', key('Ctrl+Shift+→', '⌥⌘→'), () => cyclePane(1));
    action(`Switch to ${state.settings.theme === 'dark' ? 'light' : 'dark'} theme`, '', () => { setSetting('theme', state.settings.theme === 'dark' ? 'light' : 'dark'); renderPanel(); });
    action('Add SSH host', '', () => editHost());
    action('Add snippet', '', () => editSnippet());
    action('Show SSH hosts', '', () => togglePanel('hosts'));
    action('Show snippets', '', () => togglePanel('snippets'));
    action('Open settings', '', () => togglePanel('settings'));
    return items;
  }

  function fuzzyScore(query, text) {
    const q = query.toLowerCase();
    const t = text.toLowerCase();
    const at = t.indexOf(q);
    if (at >= 0) return 1000 - at;
    let i = 0;
    let score = 0;
    let last = -1;
    for (let j = 0; j < t.length && i < q.length; j++) {
      if (t[j] === q[i]) { score += last === j - 1 ? 5 : 1; last = j; i++; }
    }
    return i === q.length ? score : -1;
  }

  function openPalette() {
    const all = paletteItems();
    let shown = [];
    let selected = 0;
    const input = el('input', { id: 'palette-input', type: 'text', placeholder: 'Search commands, hosts, snippets', 'aria-label': 'Command palette', spellcheck: 'false', autocomplete: 'off' });
    const list = el('div', { id: 'palette-list', role: 'listbox' });
    const choose = (item) => { closeDialog(); item.run(); };
    const draw = () => {
      const q = input.value.trim();
      shown = q
        ? all.map((it) => ({ it, s: Math.max(fuzzyScore(q, it.name), fuzzyScore(q, it.hint) - 200) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s).map((x) => x.it)
        : all;
      selected = Math.min(selected, Math.max(0, shown.length - 1));
      const nodes = [];
      let group = null;
      shown.forEach((it, i) => {
        if (!q && it.group !== group) { group = it.group; nodes.push(el('div', { class: 'pal-group', text: group })); }
        nodes.push(el('button', { class: `pal-item${i === selected ? ' selected' : ''}`, role: 'option', 'aria-selected': String(i === selected), onclick: () => choose(it) },
          el('span', { class: 'name', text: it.name }), el('span', { class: 'hint', text: q ? it.hint || it.group : it.hint })));
      });
      if (!shown.length) nodes.push(el('div', { class: 'empty', text: 'Nothing matches.' }));
      list.replaceChildren(...nodes);
      const sel = list.querySelector('.selected');
      if (sel) sel.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => { selected = 0; draw(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { selected = Math.min(shown.length - 1, selected + 1); draw(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { selected = Math.max(0, selected - 1); draw(); e.preventDefault(); }
      else if (e.key === 'Enter' && shown[selected]) { e.preventDefault(); choose(shown[selected]); }
    });
    showDialog(el('div', { class: 'dialog' }, input, list));
    draw();
    input.focus();
  }

  // ---------- keyboard ----------

  function shortcut(e) {
    const code = e.code;
    if (e.ctrlKey && !e.metaKey && !e.altKey && code === 'Tab') return () => cycleTab(e.shiftKey ? -1 : 1);
    if (isMac) {
      if (!e.metaKey || e.ctrlKey) return null;
      if (e.altKey) return code === 'ArrowRight' ? () => cyclePane(1) : code === 'ArrowLeft' ? () => cyclePane(-1) : null;
      if (e.shiftKey) return code === 'KeyP' ? openPalette : code === 'KeyD' ? () => splitActive('col') : null;
      if (code === 'KeyT') return () => newTab();
      if (code === 'KeyD') return () => splitActive('row');
      if (code === 'KeyW') return () => closePane(activeTab.activePane);
      return null;
    }
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return null;
    switch (code) {
      case 'KeyP': return openPalette;
      case 'KeyT': return () => newTab();
      case 'KeyD': return () => splitActive('row');
      case 'KeyE': return () => splitActive('col');
      case 'KeyW': return () => closePane(activeTab.activePane);
      case 'ArrowRight': return () => cyclePane(1);
      case 'ArrowLeft': return () => cyclePane(-1);
      case 'KeyC': return () => { const sel = activeTab.activePane.term.getSelection(); if (sel) api.writeClipboard(sel); };
      case 'KeyV': return async () => { const text = await api.readClipboard(); if (text) activeTab.activePane.term.paste(text); };
      default: return null;
    }
  }

  // Capture phase, so shortcuts win before the terminal sees the key.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && closeDialog) { e.preventDefault(); e.stopPropagation(); return closeDialog(); }
    const run = shortcut(e);
    if (!run) return;
    e.preventDefault();
    e.stopPropagation();
    if (closeDialog && run !== openPalette) return;
    run();
  }, true);

  // ---------- start ----------

  $('#new-tab').addEventListener('click', () => newTab());
  $('#open-palette').addEventListener('click', openPalette);
  $('#palette-kbd').textContent = key('Ctrl+Shift+P', '⇧⌘P');
  for (const b of document.querySelectorAll('.rail-btn')) b.addEventListener('click', () => togglePanel(b.dataset.panel));

  Promise.all([api.loadStore(), api.listShells()]).then(([saved, shells]) => {
    state.hosts = saved.hosts || [];
    state.snippets = saved.snippets || [];
    state.settings = { ...state.settings, ...saved.settings };
    state.shells = shells;
    applySettings();
    api.onLaunch(openLaunch);
    return api.drainLaunches();
  }).then((launches) => {
    if (launches.length) launches.forEach(openLaunch);
    else newTab();
  });
})();
