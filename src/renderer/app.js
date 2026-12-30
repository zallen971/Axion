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
  const FONT_CHOICES = ['JetBrains Mono', 'Cascadia Code', 'Cascadia Mono', 'Fira Code', 'Source Code Pro', 'Hack', 'Menlo', 'SF Mono', 'Consolas', 'DejaVu Sans Mono', 'Ubuntu Mono'];
  const TAB_COLORS = { '': 'None', '#a78bfa': 'Purple', '#60a5fa': 'Blue', '#34d399': 'Green', '#fbbf24': 'Amber', '#f87171': 'Red' };

  const state = {
    hosts: [], snippets: [], profiles: [], shells: [], canSaveSecrets: false,
    settings: { theme: 'dark', fontSize: 13, fontFamily: '', defaultShell: '', gpu: true, restore: true, shellIntegration: true, keybindings: {}, syncDir: '' },
  };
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
  const activePane = () => activeTab && activeTab.activePane;
  const allPanes = () => tabs.flatMap((t) => panesOf(t.root));
  const fontFor = (family) => (family ? `"${family.replace(/"/g, '')}", ${FONT}` : FONT);

  let noteTimer = null;
  function note(text) {
    $('#status-note').textContent = text;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { $('#status-note').textContent = ''; }, 4000);
  }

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
    pane.running = null;
    if (info && info.ssh) markDead(pane, 'Connection closed.');
    else closePane(pane, true);
    if (openPanel === 'files') renderPanel();
  });

  function markDead(pane, message, verb = 'reconnect') {
    pane.dead = true;
    pane.term.write(`\r\n\x1b[2m[${message} Press Enter to ${verb}.]\x1b[0m\r\n`);
  }

  function cleanError(err) {
    return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': /, '').replace(/^Error: /, '');
  }

  async function askSecret(host, kind) {
    const fields = [{ key: 'value', label: kind === 'password' ? 'Password' : `Passphrase for ${host.keyPath}`, type: 'password' }];
    if (state.canSaveSecrets && host.id) fields.push({ key: 'remember', label: 'Remember in the system keychain', type: 'checkbox', value: false });
    const r = await formDialog({ title: `${kind === 'password' ? 'Password' : 'Key passphrase'} for ${host.username}@${host.host}`, submit: 'Connect', fields });
    return r ? { [kind]: r.value, remember: !!r.remember } : null;
  }

  // Builds the connection request for an SSH pane, asking for any secret that is not saved.
  async function sshRequest(pane, extra) {
    const { host, shareWith } = pane.spec;
    const req = { type: 'ssh', host, ...extra.main };
    if (shareWith && shareWith.sessionId && !shareWith.dead) return { ...req, shareWith: shareWith.sessionId };
    const needsPassword = async (h, given) => h.auth === 'password' && given == null && !(h.id && await api.hasSecret(h.id, 'password'));
    const jump = host.jumpId && state.hosts.find((h) => h.id === host.jumpId);
    if (jump) {
      req.jump = { host: jump, ...extra.jump };
      if (await needsPassword(jump, req.jump.password)) {
        const r = await askSecret(jump, 'password');
        if (!r) return null;
        Object.assign(req.jump, r);
      }
    }
    if (await needsPassword(host, req.password)) {
      const r = await askSecret(host, 'password');
      if (!r) return null;
      Object.assign(req, r);
    }
    return req;
  }

  async function startSession(pane, extra = { main: {}, jump: {} }) {
    const spec = pane.spec;
    pane.dead = false;
    let request = { ...spec, shareWith: undefined };
    if (spec.type === 'ssh') {
      request = await sshRequest(pane, extra);
      if (!request) return markDead(pane, 'Cancelled.', 'connect');
      const h = spec.host;
      pane.term.write(`\x1b[2mConnecting to ${h.username}@${h.host}:${h.port || 22}${request.jump ? ` through ${request.jump.host.name}` : ''}…\x1b[0m\r\n`);
    }
    try {
      const res = await api.createSession({ ...request, cols: pane.term.cols, rows: pane.term.rows });
      delete spec.launchId;
      pane.sessionId = res.id;
      panesBySession.set(res.id, pane);
      setPaneTitle(pane, res.title);
      for (const chunk of pendingData.get(res.id) || []) pane.term.write(chunk);
      pendingData.delete(res.id);
      api.resize(res.id, pane.term.cols, pane.term.rows);
      if (openPanel === 'files') renderPanel();
    } catch (err) {
      const msg = cleanError(err);
      if (spec.type === 'ssh' && /passphrase|encrypted/i.test(msg)) {
        const who = msg.startsWith('[jump]') ? 'jump' : 'main';
        const target = who === 'jump' ? request.jump.host : spec.host;
        if (target.auth === 'key' && !extra[who].passphrase) {
          const r = await askSecret(target, 'passphrase');
          if (r) return startSession(pane, { ...extra, [who]: { ...extra[who], ...r } });
        }
      }
      pane.term.write(`\x1b[31m${msg}\x1b[0m\r\n`);
      markDead(pane, 'Could not start the session.', 'try again');
    }
  }

  async function paneBusy(pane) {
    if (!pane.sessionId || pane.dead) return null;
    if (pane.spec.type === 'ssh') return `SSH session to ${pane.spec.host.name}`;
    if (pane.integrated) return pane.running ? pane.running.text || 'a command' : null;
    const info = await api.sessionInfo(pane.sessionId);
    return info && info.busy;
  }

  // ---------- command tracking (shell integration marks) ----------

  function handleMark(pane, data) {
    const term = pane.term;
    const kind = data[0];
    if (kind === 'A') {
      pane.integrated = true;
      pane.prompt = term.registerMarker(0);
    } else if (kind === 'C') {
      pane.running = { text: data.slice(2), prompt: pane.prompt, out: term.registerMarker(0) };
    } else if (kind === 'D' && pane.running) {
      const cmd = { ...pane.running, exit: Number(data.slice(2)) || 0, end: term.registerMarker(0) };
      pane.running = null;
      pane.commands.push(cmd);
      if (pane.commands.length > 500) pane.commands.shift();
      if (cmd.prompt && !cmd.prompt.isDisposed) {
        const failed = cmd.exit !== 0;
        const deco = term.registerDecoration({ marker: cmd.prompt, x: 0, width: 1, overviewRulerOptions: failed ? { color: '#ff7b72', position: 'right' } : undefined });
        if (deco) deco.onRender((node) => { node.classList.add('cmd-mark'); node.classList.toggle('failed', failed); node.title = failed ? `Exit code ${cmd.exit}` : 'Succeeded'; });
      }
    }
    return true;
  }

  function jumpCommand(step) {
    const pane = activePane();
    if (!pane) return;
    const lines = pane.commands.map((c) => c.prompt).concat(pane.prompt || []).filter((m) => m && !m.isDisposed).map((m) => m.line).sort((a, b) => a - b);
    const top = pane.term.buffer.active.viewportY;
    const target = step < 0 ? lines.filter((l) => l < top).pop() : lines.find((l) => l > top);
    if (target == null) return note(pane.integrated ? 'No more commands in that direction.' : 'Command tracking needs bash or zsh with shell integration on.');
    pane.term.scrollToLine(target);
  }

  function copyLastOutput() {
    const pane = activePane();
    const cmd = pane && [...pane.commands].reverse().find((c) => !c.out.isDisposed && !c.end.isDisposed);
    if (!cmd) return note('No finished command to copy from.');
    const lines = [];
    const buffer = pane.term.buffer.active;
    for (let i = cmd.out.line; i < cmd.end.line; i++) { const line = buffer.getLine(i); if (line) lines.push(line.translateToString(true)); }
    api.writeClipboard(lines.join('\n'));
    note(`Copied ${lines.length} line${lines.length === 1 ? '' : 's'} of output from "${cmd.text}".`);
  }

  // ---------- panes and split tree ----------

  function createPane(tab, spec) {
    const profile = spec.profileId && state.profiles.find((p) => p.id === spec.profileId);
    const term = new Terminal({
      fontFamily: fontFor((profile && profile.fontFamily) || state.settings.fontFamily),
      fontSize: (profile && Number(profile.fontSize)) || state.settings.fontSize,
      theme: THEMES[state.settings.theme],
      cursorBlink: true, scrollback: 10000, allowProposedApi: true, macOptionIsMeta: true, overviewRulerWidth: 8,
    });
    const fit = new FitAddon.FitAddon();
    const search = new SearchAddon.SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon.WebLinksAddon());

    const titleEl = el('span', { class: 'title', text: spec.type === 'ssh' ? spec.host.name : 'shell' });
    const hostEl = el('div', { class: 'term-host' });
    const pane = {
      id: uid++, tab, spec, profile, term, fit, search, hostEl, titleEl, sessionId: null, dead: false, opened: false,
      title: titleEl.textContent, cwd: spec.cwd || null, commands: [], running: null, prompt: null, integrated: false,
    };

    const searchInput = el('input', { type: 'text', placeholder: 'Find', 'aria-label': 'Find in this pane', spellcheck: 'false' });
    const find = (back) => {
      const options = { decorations: { matchBackground: '#6d28d966', activeMatchBackground: '#fbbf24', matchOverviewRuler: '#a78bfa', activeMatchColorOverviewRuler: '#fbbf24' } };
      if (!searchInput.value) return search.clearDecorations();
      const found = back ? search.findPrevious(searchInput.value, options) : search.findNext(searchInput.value, options);
      searchInput.classList.toggle('missing', !found);
    };
    pane.closeSearch = () => { pane.searchEl.hidden = true; search.clearDecorations(); term.focus(); };
    pane.openSearch = () => { pane.searchEl.hidden = false; searchInput.focus(); searchInput.select(); };
    searchInput.addEventListener('input', () => find(false));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); find(e.shiftKey); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); pane.closeSearch(); }
    });
    pane.searchEl = el('div', { class: 'search-bar', hidden: true }, searchInput,
      el('button', { 'aria-label': 'Previous match', title: 'Previous match', text: '↑', onclick: () => find(true) }),
      el('button', { 'aria-label': 'Next match', title: 'Next match', text: '↓', onclick: () => find(false) }),
      el('button', { 'aria-label': 'Close find', title: 'Close', text: '×', onclick: () => pane.closeSearch() }));

    pane.el = el('section', { class: 'pane', onmousedown: () => focusPane(pane) },
      el('div', { class: 'pane-head' }, titleEl,
        el('button', { 'aria-label': 'Close pane', title: 'Close pane', text: '×', onclick: (e) => { e.stopPropagation(); closePane(pane); } })),
      pane.searchEl, hostEl);

    term.onData((data) => {
      if (pane.dead) { if (data === '\r') startSession(pane); return; }
      const targets = tab.broadcast ? panesOf(tab.root).filter((p) => p.sessionId && !p.dead) : [pane];
      for (const p of targets) if (p.sessionId) api.write(p.sessionId, data);
    });
    term.onTitleChange((t) => { if (t) setPaneTitle(pane, t); });
    term.onResize(({ cols, rows }) => { if (pane.sessionId) api.resize(pane.sessionId, cols, rows); updateStatus(); });
    term.parser.registerOscHandler(133, (data) => handleMark(pane, data));
    term.parser.registerOscHandler(7, (data) => {
      const raw = data.replace(/^file:\/\/[^/]*/, '');
      try { pane.cwd = decodeURIComponent(raw); } catch (_) { pane.cwd = raw; }
      scheduleSave();
      return true;
    });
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
    // Right-click: copy the selection if there is one, otherwise paste.
    pane.hostEl.addEventListener('contextmenu', async (event) => {
      event.preventDefault();
      const sel = pane.term.getSelection();
      if (sel) { api.writeClipboard(sel); pane.term.clearSelection(); return; }
      const text = await api.readClipboard();
      if (text) pane.term.paste(text);
    });
    pane.opened = true;
    if (state.settings.gpu !== false) {
      try {
        const gl = new WebglAddon.WebglAddon();
        gl.onContextLoss(() => gl.dispose()); // falls back to the standard renderer
        pane.term.loadAddon(gl);
      } catch (_) { /* no GPU available: the standard renderer stays */ }
    }
    fitPane(pane);
    if (pane.spec.deferred) { delete pane.spec.deferred; markDead(pane, 'Restored from your last session.', 'connect'); } else startSession(pane);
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
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); scheduleSave(); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    return box;
  }

  function renderTab(tab) {
    tab.view.replaceChildren(buildNode(tab.root));
    for (const p of panesOf(tab.root)) p.el.classList.toggle('broadcast', !!tab.broadcast);
  }

  function focusPane(pane) {
    if (!pane) return;
    const changed = pane.tab.activePane !== pane;
    pane.tab.activePane = pane;
    for (const p of panesOf(pane.tab.root)) p.el.classList.toggle('active', p === pane);
    if (pane.tab === activeTab && overlay.hidden && !pane.searchEl.contains(document.activeElement)) pane.term.focus();
    renderTabs();
    updateStatus();
    if (changed && openPanel === 'files') renderPanel();
  }

  function defaultSpec() {
    return { type: 'local', shellPath: state.settings.defaultShell || (state.shells[0] && state.shells[0].path) };
  }
  function profileSpec(profile) {
    return { type: 'local', shellPath: profile.shellPath || defaultSpec().shellPath, cwd: profile.cwd || null, profileId: profile.id };
  }

  // A tab is built from a tree whose leaves are pane specs.
  function addTab(tree, options = {}) {
    const tab = { id: uid++, view: el('div', { class: 'tab-view' }), customTitle: options.customTitle || null, broadcast: false };
    const build = (node) => (node.split ? { split: true, dir: node.dir, ratio: node.ratio, a: build(node.a), b: build(node.b) } : createPane(tab, node));
    tab.root = build(tree);
    const panes = panesOf(tab.root);
    tab.activePane = panes[0];
    tabs.push(tab);
    workspace.append(tab.view);
    renderTab(tab);
    activateTab(tab);
    panes.forEach(openPane);
    focusPane(tab.activePane);
    scheduleSave();
    return tab;
  }
  const newTab = (spec = defaultSpec()) => addTab(spec);

  function activateTab(tab) {
    activeTab = tab;
    for (const t of tabs) t.view.hidden = t !== tab;
    renderTabs();
    requestAnimationFrame(() => { panesOf(tab.root).forEach(fitPane); focusPane(tab.activePane); });
    if (openPanel === 'files') renderPanel();
    scheduleSave();
  }

  async function splitActive(dir) {
    const tab = activeTab;
    if (!tab) return;
    const target = tab.activePane;
    let spec;
    if (target.spec.type === 'ssh') spec = { type: 'ssh', host: target.spec.host, shareWith: target }; // same host, same connection
    else {
      let cwd = target.cwd;
      if (!target.integrated && target.sessionId) { const info = await api.sessionInfo(target.sessionId); cwd = (info && info.cwd) || cwd; }
      spec = { ...defaultSpec(), shellPath: target.spec.shellPath || defaultSpec().shellPath, profileId: target.spec.profileId, cwd };
    }
    if (!panesOf(tab.root).includes(target)) return;
    const pane = createPane(tab, spec);
    const node = { split: true, dir, a: target, b: pane, ratio: 0.5 };
    const parent = findParent(tab.root, target);
    if (!parent) tab.root = node;
    else if (parent.a === target) parent.a = node;
    else parent.b = node;
    renderTab(tab);
    openPane(pane);
    focusPane(pane);
    scheduleSave();
  }

  function disposePane(pane) {
    if (pane.sessionId) { panesBySession.delete(pane.sessionId); api.kill(pane.sessionId); pane.sessionId = null; }
    pane.observer.disconnect();
    pane.term.dispose();
  }

  async function closePane(pane, force = false) {
    const tab = pane.tab;
    if (!tabs.includes(tab) || !panesOf(tab.root).includes(pane)) return;
    if (!force) {
      const busy = await paneBusy(pane);
      if (busy && !(await confirmDialog('Close this pane?', `It is still running: ${busy}`, 'Close pane'))) return;
      if (!tabs.includes(tab) || !panesOf(tab.root).includes(pane)) return;
    }
    const parent = findParent(tab.root, pane);
    if (!parent) return closeTab(tab, true);
    disposePane(pane);
    const sibling = parent.a === pane ? parent.b : parent.a;
    const grand = findParent(tab.root, parent);
    if (!grand) tab.root = sibling;
    else if (grand.a === parent) grand.a = sibling;
    else grand.b = sibling;
    renderTab(tab);
    if (tab.activePane === pane) focusPane(panesOf(sibling)[0]);
    else focusPane(tab.activePane);
    scheduleSave();
  }

  async function closeTab(tab, force = false) {
    if (!tabs.includes(tab)) return;
    if (!force) {
      const busy = (await Promise.all(panesOf(tab.root).map(paneBusy))).filter(Boolean);
      if (busy.length && !(await confirmDialog('Close this tab?', `Still running:\n${busy.join('\n')}`, 'Close tab'))) return;
    }
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    panesOf(tab.root).forEach(disposePane);
    tabs.splice(index, 1);
    tab.view.remove();
    scheduleSave();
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

  async function renameTab(tab = activeTab) {
    const r = await formDialog({ title: 'Rename tab', submit: 'Rename', fields: [{ key: 'name', label: 'Tab name (leave empty to follow the shell)', value: tab.customTitle || '' }] });
    if (!r) return;
    tab.customTitle = r.name.trim() || null;
    renderTabs();
    scheduleSave();
  }

  function toggleBroadcast() {
    const tab = activeTab;
    tab.broadcast = !tab.broadcast;
    renderTab(tab);
    focusPane(tab.activePane);
    note(tab.broadcast ? 'Broadcast on: typing goes to every pane in this tab.' : 'Broadcast off.');
  }

  let dragTab = null;
  function renderTabs() {
    tabsEl.replaceChildren(...tabs.map((tab) => {
      const active = tab === activeTab;
      const title = tab.customTitle || tab.activePane.title;
      const color = tab.activePane.profile && tab.activePane.profile.color;
      const dot = el('span', { class: 'dot' });
      if (color) { dot.style.borderColor = color; dot.style.background = color; }
      return el('div', {
        class: `tab${active ? ' active' : ''}`, role: 'tab', tabindex: '0', draggable: 'true', 'aria-selected': String(active), title,
        onclick: () => activateTab(tab),
        ondblclick: () => renameTab(tab),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') activateTab(tab); },
        ondragstart: (e) => { dragTab = tab; e.dataTransfer.effectAllowed = 'move'; },
        ondragover: (e) => { if (dragTab && dragTab !== tab) e.preventDefault(); },
        ondrop: (e) => {
          e.preventDefault();
          if (!dragTab || dragTab === tab) return;
          tabs.splice(tabs.indexOf(dragTab), 1);
          tabs.splice(tabs.indexOf(tab) + (e.offsetX > e.currentTarget.offsetWidth / 2 ? 1 : 0), 0, dragTab);
          dragTab = null;
          renderTabs();
          scheduleSave();
        },
      },
      dot,
      el('span', { class: 'label', text: title }),
      tab.broadcast ? el('span', { class: 'badge', text: 'ALL', title: 'Broadcast input is on' }) : null,
      el('button', { class: 'close', 'aria-label': `Close tab ${title}`, text: '×', onclick: (e) => { e.stopPropagation(); closeTab(tab); } }));
    }));
  }

  function updateStatus() {
    const pane = activePane();
    if (!pane) return;
    const count = panesOf(activeTab.root).length;
    $('#status-title').textContent = pane.spec.type === 'ssh' ? `ssh · ${pane.spec.host.username}@${pane.spec.host.host}` : `local · ${pane.title}`;
    $('#status-panes').textContent = `${activeTab.broadcast ? 'broadcast · ' : ''}${count} pane${count === 1 ? '' : 's'}`;
    $('#status-size').textContent = `${pane.term.cols}×${pane.term.rows}`;
  }

  // ---------- restore on restart ----------

  function serialize() {
    if (state.settings.restore === false) return null;
    const leaf = (pane) => {
      if (pane.spec.type === 'ssh') return pane.spec.host.id ? { type: 'ssh', hostId: pane.spec.host.id } : { type: 'local' };
      return { type: 'local', shellPath: pane.spec.shellPath, profileId: pane.spec.profileId, cwd: pane.cwd };
    };
    const walk = (node) => (node.split ? { split: true, dir: node.dir, ratio: node.ratio, a: walk(node.a), b: walk(node.b) } : leaf(node));
    return { tabs: tabs.map((t) => ({ customTitle: t.customTitle, tree: walk(t.root) })), active: tabs.indexOf(activeTab) };
  }

  let saveTimer = null;
  let started = false;
  function scheduleSave() {
    if (!started) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => api.saveStore('layout', serialize()), 600);
  }
  window.addEventListener('beforeunload', () => { if (started) api.saveStore('layout', serialize()); });
  // Shells without integration do not report their folder, so ask the system now and then.
  setInterval(async () => {
    for (const pane of allPanes()) {
      if (pane.integrated || pane.spec.type !== 'local' || !pane.sessionId) continue;
      const info = await api.sessionInfo(pane.sessionId);
      if (info && info.cwd && info.cwd !== pane.cwd) { pane.cwd = info.cwd; scheduleSave(); }
    }
  }, 5000);

  function restoreLayout(layout) {
    if (!layout || !Array.isArray(layout.tabs) || !layout.tabs.length) return false;
    const leaf = (node) => {
      if (node.type === 'ssh') {
        const host = state.hosts.find((h) => h.id === node.hostId);
        if (host) return { type: 'ssh', host: { ...host }, deferred: true };
      }
      const profile = node.profileId && state.profiles.find((p) => p.id === node.profileId);
      return { ...defaultSpec(), ...(node.shellPath ? { shellPath: node.shellPath } : {}), profileId: profile ? profile.id : undefined, cwd: node.cwd || null };
    };
    const walk = (node) => (node && node.split ? { split: true, dir: node.dir === 'col' ? 'col' : 'row', ratio: Math.min(0.9, Math.max(0.1, Number(node.ratio) || 0.5)), a: walk(node.a), b: walk(node.b) } : leaf(node || {}));
    for (const t of layout.tabs) addTab(walk(t.tree), { customTitle: t.customTitle });
    if (tabs[layout.active]) activateTab(tabs[layout.active]);
    return true;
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
      recording = null;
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
          input = el('select', { id }, f.options.map((o) => el('option', { value: o.value, text: o.label, selected: o.value === (f.value || '') })));
        } else if (f.type === 'textarea') {
          input = el('textarea', { id, placeholder: f.placeholder, spellcheck: 'false' });
          input.value = f.value || '';
        } else if (f.type === 'checkbox') {
          input = el('input', { id, type: 'checkbox' });
          input.checked = !!f.value;
          inputs[f.key] = input;
          return el('label', { class: 'check', for: id }, input, f.label);
        } else {
          const picker = f.type === 'keyfile' || f.type === 'folder';
          input = el('input', { id, type: picker ? 'text' : f.type || 'text', placeholder: f.placeholder, spellcheck: 'false', autocomplete: 'off', list: f.list });
          input.value = f.value == null ? '' : f.value;
        }
        inputs[f.key] = input;
        const pick = f.type === 'keyfile' ? api.pickKeyFile : f.type === 'folder' ? api.pickFolder : null;
        const control = pick
          ? el('div', { class: 'inline' }, input, el('button', { type: 'button', class: 'btn', text: 'Browse', onclick: async () => { const p = await pick(); if (p) input.value = p; } }))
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
  const confirmDialog = async (title, message, submit) => !!(await formDialog({ title, message, submit }));
  const infoDialog = (title, message) => formDialog({ title, message, submit: 'OK' });

  // ---------- hosts, snippets, profiles ----------

  const save = (key) => api.saveStore(key, state[key]);

  async function editHost(host) {
    let draft = host ? { ...host } : { name: '', host: '', port: 22, username: '', group: '', auth: 'password', keyPath: '', jumpId: '', forwards: '' };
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
            { value: 'password', label: state.canSaveSecrets ? 'Password' : 'Password (asked each time)' },
            { value: 'key', label: 'Private key file' },
            { value: 'agent', label: 'SSH agent' }] },
          { key: 'keyPath', label: 'Private key file (for key sign-in)', type: 'keyfile', value: draft.keyPath, placeholder: '~/.ssh/id_ed25519' },
          { key: 'jumpId', label: 'Connect through (jump host)', type: 'select', value: draft.jumpId || '', options: [{ value: '', label: 'Directly' },
            ...state.hosts.filter((h) => h !== host).map((h) => ({ value: h.id, label: h.name }))] },
          { key: 'forwards', label: 'Port forwards, one per line (optional)', type: 'textarea', value: draft.forwards, placeholder: 'L 8080 localhost:80\nR 9000 localhost:3000' },
        ],
      });
      if (!r) return;
      draft = { ...draft, ...r, name: r.name.trim(), host: r.host.trim(), username: r.username.trim(), group: r.group.trim(), port: Number(r.port) || 22, keyPath: r.keyPath.trim() };
      const badForward = draft.forwards.split('\n').map((l) => l.trim()).find((l) => l && !/^[LR]\s+(?:[\w.*-]+:)?\d+\s+\S+:\d+$/i.test(l));
      if (!draft.host || !draft.username) error = 'Hostname and username are required.';
      else if (draft.auth === 'key' && !draft.keyPath) error = 'Choose a private key file, or pick another sign-in method.';
      else if (badForward) error = `This port forward is not understood: "${badForward}". Use "L 8080 localhost:80" or "R 9000 localhost:3000".`;
      else break;
    }
    if (!draft.name) draft.name = `${draft.username}@${draft.host}`;
    if (host) { Object.assign(host, draft); api.forgetSecret(host.id); } else state.hosts.push({ id: `h${Date.now()}`, ...draft });
    await save('hosts');
    renderPanel();
  }

  async function importHosts() {
    const found = await api.importSshConfig();
    if (!found) return infoDialog('Import from SSH config', 'No SSH config file was found at ~/.ssh/config.');
    const names = new Set(state.hosts.map((h) => h.name));
    const added = found.filter((h) => !names.has(h.name)).map((h, i) => ({ id: `h${Date.now()}${i}`, group: 'Imported', ...h }));
    state.hosts.push(...added);
    for (const h of added) {
      const jump = h.jumpAlias && state.hosts.find((x) => x.name === h.jumpAlias);
      h.jumpId = jump ? jump.id : '';
      delete h.jumpAlias;
    }
    await save('hosts');
    renderPanel();
    return infoDialog('Import from SSH config', `${added.length} host${added.length === 1 ? '' : 's'} added${found.length - added.length ? `, ${found.length - added.length} already in your list` : ''}.`);
  }

  async function editSnippet(snippet) {
    let draft = snippet ? { ...snippet } : { name: '', command: '', run: true };
    let error = null;
    for (;;) {
      const r = await formDialog({
        title: snippet ? 'Edit snippet' : 'Add snippet', error,
        fields: [
          { key: 'name', label: 'Name', value: draft.name, placeholder: 'Deploy to staging' },
          { key: 'command', label: 'Command. Use {{name}} for a value to ask for each time.', type: 'textarea', value: draft.command, placeholder: './scripts/deploy.sh {{environment}}' },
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

  async function editProfile(profile) {
    const draft = profile ? { ...profile } : { name: '', shellPath: '', cwd: '', fontFamily: '', fontSize: '', color: '' };
    const r = await formDialog({
      title: profile ? 'Edit profile' : 'Add profile',
      fields: [
        { key: 'name', label: 'Name', value: draft.name, placeholder: 'API project' },
        { key: 'shellPath', label: 'Shell', type: 'select', value: draft.shellPath, options: [{ value: '', label: 'Default shell' }, ...state.shells.map((s) => ({ value: s.path, label: s.name }))] },
        { key: 'cwd', label: 'Start folder (optional)', type: 'folder', value: draft.cwd },
        { key: 'fontFamily', label: 'Font (optional)', value: draft.fontFamily, list: 'font-choices' },
        { key: 'fontSize', label: 'Font size (optional)', type: 'number', value: draft.fontSize },
        { key: 'color', label: 'Tab colour', type: 'select', value: draft.color, options: Object.entries(TAB_COLORS).map(([value, label]) => ({ value, label })) },
      ],
    });
    if (!r) return;
    Object.assign(draft, r, { name: r.name.trim() || 'Profile', cwd: r.cwd.trim(), fontFamily: r.fontFamily.trim() });
    if (profile) Object.assign(profile, draft);
    else state.profiles.push({ id: `p${Date.now()}`, ...draft });
    await save('profiles');
    renderPanel();
  }

  async function removeItem(key, item, label) {
    if (!(await confirmDialog(`Delete ${label}?`, `"${item.name}" will be removed. This can't be undone.`, 'Delete'))) return;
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

  async function runSnippet(snippet) {
    const pane = activePane();
    if (!pane || !pane.sessionId) return;
    let command = snippet.command.replace(/\s+$/, '');
    const names = [...new Set([...command.matchAll(/\{\{\s*([\w .-]+?)\s*\}\}/g)].map((m) => m[1]))];
    if (names.length) {
      const r = await formDialog({ title: snippet.name, submit: snippet.run ? 'Run' : 'Insert', fields: names.map((n, i) => ({ key: `v${i}`, label: n })) });
      if (!r) return;
      command = command.replace(/\{\{\s*([\w .-]+?)\s*\}\}/g, (_m, n) => r[`v${names.indexOf(n)}`]);
    }
    if (!pane.sessionId) return;
    pane.term.paste(command);
    if (snippet.run) {
      const targets = pane.tab.broadcast ? panesOf(pane.tab.root).filter((p) => p.sessionId && !p.dead) : [pane];
      for (const p of targets) api.write(p.sessionId, '\r');
    }
    pane.term.focus();
  }

  // ---------- side panel ----------

  function row(title, subtitle, onMain, onEdit, onDelete) {
    return el('div', { class: 'row' },
      el('button', { class: 'main', onclick: onMain }, el('b', { text: title }), subtitle != null ? el('small', { text: subtitle }) : null),
      onEdit ? el('button', { class: 'act', 'aria-label': `Edit ${title}`, title: 'Edit', text: '✎', onclick: onEdit }) : null,
      onDelete ? el('button', { class: 'act', 'aria-label': `Delete ${title}`, title: 'Delete', text: '×', onclick: onDelete }) : null);
  }

  const sftp = { paneId: null, path: '', entries: [], error: '', loading: false };
  async function loadFiles(pane, dir) {
    sftp.paneId = pane.id; sftp.loading = true; sftp.error = '';
    renderPanel();
    try {
      const res = await api.sftpList(pane.sessionId, dir);
      if (sftp.paneId !== pane.id) return;
      sftp.path = res.path; sftp.entries = res.entries;
    } catch (err) { sftp.error = cleanError(err); }
    sftp.loading = false;
    renderPanel();
  }
  const formatSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`);

  function renderFiles(head, body) {
    const pane = activePane();
    if (!pane || pane.spec.type !== 'ssh' || !pane.sessionId) {
      body.append(el('div', { class: 'empty', text: 'Select a connected SSH pane to browse the files on that server.' }));
      return panelEl.replaceChildren(head('Remote files'), body);
    }
    if (sftp.paneId !== pane.id) { loadFiles(pane, ''); return; }
    const join = (name) => (sftp.path === '/' ? `/${name}` : `${sftp.path}/${name}`);
    const attempt = async (fn) => { try { await fn(); } catch (err) { await infoDialog('Remote files', cleanError(err)); } loadFiles(pane, sftp.path); };
    const tools = el('div', { class: 'file-tools' },
      el('button', { class: 'btn small', text: 'Up', disabled: sftp.path === '/', onclick: () => loadFiles(pane, sftp.path.replace(/\/[^/]*$/, '') || '/') }),
      el('button', { class: 'btn small', text: 'Upload', onclick: () => attempt(async () => { const n = await api.sftpUpload(pane.sessionId, sftp.path); if (n) note(`Uploaded ${n} file${n === 1 ? '' : 's'}.`); }) }),
      el('button', { class: 'btn small', text: 'New folder', onclick: async () => {
        const r = await formDialog({ title: 'New folder', submit: 'Create', fields: [{ key: 'name', label: 'Folder name' }] });
        if (r && r.name.trim()) attempt(() => api.sftpMkdir(pane.sessionId, join(r.name.trim())));
      } }));
    body.append(el('div', { class: 'file-path', text: sftp.path, title: sftp.path }), tools);
    if (sftp.error) body.append(el('div', { class: 'empty', text: sftp.error }));
    else if (sftp.loading) body.append(el('div', { class: 'empty', text: 'Loading…' }));
    else if (!sftp.entries.length) body.append(el('div', { class: 'empty', text: 'This folder is empty.' }));
    for (const e of sftp.error || sftp.loading ? [] : sftp.entries) {
      body.append(row(e.dir ? `${e.name}/` : e.name, e.dir ? 'folder' : formatSize(e.size),
        e.dir ? () => loadFiles(pane, join(e.name)) : () => attempt(async () => { const p = await api.sftpDownload(pane.sessionId, join(e.name)); if (p) note(`Saved to ${p}`); }),
        null,
        async () => { if (await confirmDialog(`Delete ${e.name}?`, `This removes it from ${pane.spec.host.name}. It can't be undone.`, 'Delete')) attempt(() => api.sftpRemove(pane.sessionId, join(e.name), e.dir)); }));
    }
    panelEl.replaceChildren(head('Remote files'), body);
  }

  function renderPanel() {
    for (const b of document.querySelectorAll('.rail-btn')) b.classList.toggle('active', b.dataset.panel === openPanel);
    panelEl.hidden = !openPanel;
    if (!openPanel) return;
    const head = (title, ...buttons) => el('div', { class: 'panel-head' }, el('h2', { text: title }),
      buttons.map(([label, fn]) => el('button', { class: 'btn small', text: label, onclick: fn })));
    const body = el('div', { class: 'panel-body' });

    if (openPanel === 'hosts') {
      const groups = new Map();
      for (const h of state.hosts) (groups.get(h.group || '') || groups.set(h.group || '', []).get(h.group || '')).push(h);
      for (const [group, hosts] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (group) body.append(el('div', { class: 'group-label', text: group }));
        for (const h of hosts) body.append(row(h.name, `${h.username}@${h.host}${h.port !== 22 ? ':' + h.port : ''}`, () => connectHost(h), () => editHost(h), () => removeItem('hosts', h, 'host')));
      }
      if (!state.hosts.length) body.append(el('div', { class: 'empty', text: 'No saved hosts yet. Add one, or import the hosts from your SSH config file.' }));
      panelEl.replaceChildren(head('SSH hosts', ['Import', importHosts], ['Add host', () => editHost()]), body);
    } else if (openPanel === 'snippets') {
      for (const s of state.snippets) body.append(row(s.name, s.command.split('\n')[0], () => runSnippet(s), () => editSnippet(s), () => removeItem('snippets', s, 'snippet')));
      if (!state.snippets.length) body.append(el('div', { class: 'empty', text: 'No snippets yet. Save commands you run often and send them to the active pane.' }));
      panelEl.replaceChildren(head('Snippets', ['Add snippet', () => editSnippet()]), body);
    } else if (openPanel === 'files') {
      renderFiles(head, body);
    } else {
      const field = (label, control) => el('div', { class: 'field' }, el('label', { for: control.id, text: label }), control);
      const check = (label, key) => {
        const input = el('input', { type: 'checkbox', id: `set-${key}`, onchange: (e) => setSetting(key, e.target.checked) });
        input.checked = state.settings[key] !== false;
        return el('label', { class: 'check', for: input.id }, input, label);
      };
      const theme = el('select', { id: 'set-theme', onchange: (e) => setSetting('theme', e.target.value) },
        ['dark', 'light'].map((t) => el('option', { value: t, text: t[0].toUpperCase() + t.slice(1), selected: state.settings.theme === t })));
      const size = el('input', { id: 'set-size', type: 'number', min: '9', max: '28', value: String(state.settings.fontSize), onchange: (e) => setSetting('fontSize', Math.min(28, Math.max(9, Number(e.target.value) || 13))) });
      const font = el('input', { id: 'set-font', type: 'text', list: 'font-choices', placeholder: 'Default', value: state.settings.fontFamily || '', spellcheck: 'false', onchange: (e) => setSetting('fontFamily', e.target.value.trim()) });
      const current = state.settings.defaultShell || (state.shells[0] && state.shells[0].path);
      const shell = el('select', { id: 'set-shell', onchange: (e) => setSetting('defaultShell', e.target.value) },
        state.shells.map((s) => el('option', { value: s.path, text: s.name, selected: s.path === current })));
      const wide = (label, fn, attrs = {}) => el('button', { class: 'btn wide', text: label, onclick: fn, ...attrs });
      const settingsBox = el('div', { class: 'settings' },
        field('Theme', theme), field('Font size', size), field('Font', font), field('Default shell', shell),
        check('Reopen tabs and folders on restart', 'restore'),
        check('GPU rendering (new panes)', 'gpu'),
        check('Shell integration for bash and zsh (new panes)', 'shellIntegration'),
        wide('Keyboard shortcuts…', openShortcuts, { id: 'open-shortcuts' }),
        el('div', { class: 'group-label', text: 'Sync' }),
        el('div', { class: 'empty', text: state.settings.syncDir ? `Hosts, snippets, profiles and settings are shared through:\n${state.settings.syncDir}` : 'Share hosts, snippets, profiles and settings between your computers through a folder that a cloud drive keeps in step. Passwords are never included.' }),
        wide(state.settings.syncDir ? 'Change sync folder…' : 'Choose sync folder…', async () => { const dir = await api.pickFolder(); if (dir) { await setSetting('syncDir', dir); await reloadStore(); } }),
        state.settings.syncDir ? wide('Turn sync off', () => { setSetting('syncDir', ''); renderPanel(); }) : null,
        el('div', { class: 'group-label', text: 'System' }));
      const integration = [];
      if (api.platform === 'linux') integration.push(['Make Axion the default terminal', 'default-terminal']);
      if (api.platform === 'win32') integration.push(['Add "Open in Axion" to folder menus', 'explorer-menu']);
      integration.push(['Open ssh:// links with Axion', 'ssh-links']);
      for (const [label, action] of integration) settingsBox.append(wide(label, async () => infoDialog(label, (await api.integrate(action)).join('\n\n')), { 'data-integrate': action }));
      for (const p of state.profiles) body.append(row(p.name, [state.shells.find((s) => s.path === p.shellPath)?.name || 'Default shell', p.cwd].filter(Boolean).join(' · '), () => newTab(profileSpec(p)), () => editProfile(p), () => removeItem('profiles', p, 'profile')));
      if (!state.profiles.length) body.append(el('div', { class: 'empty', text: 'A profile is a named setup: a shell, a start folder, a font and a tab colour.' }));
      panelEl.replaceChildren(head('Settings'), settingsBox, head('Profiles', ['Add profile', () => editProfile()]), body);
    }
  }

  function togglePanel(name) {
    openPanel = openPanel === name ? null : name;
    renderPanel();
  }

  function setSetting(key, value) {
    state.settings[key] = value;
    applySettings();
    return save('settings');
  }

  function applySettings() {
    document.documentElement.dataset.theme = state.settings.theme;
    for (const p of allPanes()) {
      p.term.options.theme = THEMES[state.settings.theme];
      p.term.options.fontSize = (p.profile && Number(p.profile.fontSize)) || state.settings.fontSize;
      p.term.options.fontFamily = fontFor((p.profile && p.profile.fontFamily) || state.settings.fontFamily);
      fitPane(p);
    }
  }

  async function reloadStore() {
    const saved = await api.loadStore();
    state.hosts = saved.hosts || [];
    state.snippets = saved.snippets || [];
    state.profiles = saved.profiles || [];
    state.settings = { ...state.settings, ...saved.settings };
    state.canSaveSecrets = !!saved.canSaveSecrets;
    applySettings();
    renderPanel();
    return saved;
  }
  api.onStoreChanged(() => { reloadStore().then(() => note('Settings updated from your sync folder.')); });

  // ---------- actions and keyboard shortcuts ----------

  const ACTIONS = [
    { id: 'palette', label: 'Command palette', win: 'Ctrl+Shift+KeyP', mac: 'Meta+Shift+KeyP', run: () => openPalette(), inPalette: false },
    { id: 'newTab', label: 'New tab', win: 'Ctrl+Shift+KeyT', mac: 'Meta+KeyT', run: () => newTab() },
    { id: 'splitRight', label: 'Split pane right', win: 'Ctrl+Shift+KeyD', mac: 'Meta+KeyD', run: () => splitActive('row') },
    { id: 'splitDown', label: 'Split pane down', win: 'Ctrl+Shift+KeyE', mac: 'Meta+Shift+KeyD', run: () => splitActive('col') },
    { id: 'closePane', label: 'Close pane', win: 'Ctrl+Shift+KeyW', mac: 'Meta+KeyW', run: () => closePane(activePane()) },
    { id: 'nextTab', label: 'Next tab', win: 'Ctrl+Tab', mac: 'Ctrl+Tab', run: () => cycleTab(1) },
    { id: 'prevTab', label: 'Previous tab', win: 'Ctrl+Shift+Tab', mac: 'Ctrl+Shift+Tab', run: () => cycleTab(-1) },
    { id: 'nextPane', label: 'Focus next pane', win: 'Ctrl+Shift+ArrowRight', mac: 'Alt+Meta+ArrowRight', run: () => cyclePane(1) },
    { id: 'prevPane', label: 'Focus previous pane', win: 'Ctrl+Shift+ArrowLeft', mac: 'Alt+Meta+ArrowLeft', run: () => cyclePane(-1) },
    { id: 'find', label: 'Find in pane', win: 'Ctrl+Shift+KeyF', mac: 'Meta+KeyF', run: () => activePane().openSearch() },
    { id: 'copy', label: 'Copy selection', win: 'Ctrl+Shift+KeyC', mac: '', run: () => { const sel = activePane().term.getSelection(); if (sel) api.writeClipboard(sel); } },
    { id: 'paste', label: 'Paste', win: 'Ctrl+Shift+KeyV', mac: '', run: async () => { const text = await api.readClipboard(); if (text) activePane().term.paste(text); } },
    { id: 'prevCommand', label: 'Scroll to previous command', win: 'Ctrl+Shift+ArrowUp', mac: 'Meta+ArrowUp', run: () => jumpCommand(-1) },
    { id: 'nextCommand', label: 'Scroll to next command', win: 'Ctrl+Shift+ArrowDown', mac: 'Meta+ArrowDown', run: () => jumpCommand(1) },
    { id: 'copyOutput', label: 'Copy output of last command', win: 'Ctrl+Shift+KeyO', mac: 'Meta+Shift+KeyO', run: copyLastOutput },
    { id: 'broadcast', label: 'Toggle broadcast input to all panes', win: 'Ctrl+Shift+KeyB', mac: 'Meta+Shift+KeyB', run: toggleBroadcast },
    { id: 'renameTab', label: 'Rename tab', win: '', mac: '', run: () => renameTab() },
    { id: 'files', label: 'Show remote files', win: '', mac: '', run: () => togglePanel('files') },
    { id: 'theme', label: 'Switch between dark and light theme', win: '', mac: '', run: () => { setSetting('theme', state.settings.theme === 'dark' ? 'light' : 'dark'); renderPanel(); } },
    { id: 'addHost', label: 'Add SSH host', win: '', mac: '', run: () => editHost() },
    { id: 'addSnippet', label: 'Add snippet', win: '', mac: '', run: () => editSnippet() },
    { id: 'hosts', label: 'Show SSH hosts', win: '', mac: '', run: () => togglePanel('hosts') },
    { id: 'snippets', label: 'Show snippets', win: '', mac: '', run: () => togglePanel('snippets') },
    { id: 'settings', label: 'Open settings', win: '', mac: '', run: () => togglePanel('settings') },
  ];
  const platformKey = isMac ? 'mac' : 'win';
  const bindingOf = (action) => {
    const custom = (state.settings.keybindings || {})[platformKey] || {};
    return custom[action.id] !== undefined ? custom[action.id] : action[platformKey];
  };
  function comboOf(e) {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return '';
    return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', e.code].filter(Boolean).join('+');
  }
  function pretty(combo) {
    if (!combo) return '';
    const names = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
    const mods = isMac ? { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' } : { Meta: 'Win' };
    const parts = combo.split('+').map((p) => mods[p] || names[p] || p.replace(/^(Key|Digit)/, ''));
    return isMac ? parts.join('') : parts.join('+');
  }

  let recording = null;
  function openShortcuts() {
    const list = el('div', { class: 'shortcut-list' });
    const draw = () => list.replaceChildren(...ACTIONS.map((a) => {
      const isRec = recording === a.id;
      const changed = bindingOf(a) !== a[platformKey];
      return el('div', { class: 'shortcut' }, el('span', { text: a.label }),
        changed ? el('button', { class: 'btn small', text: 'Reset', onclick: () => setBinding(a, undefined) }) : null,
        el('button', { class: `btn small key${isRec ? ' primary' : ''}`, 'data-action': a.id, text: isRec ? 'Press keys…' : pretty(bindingOf(a)) || 'None', onclick: () => { recording = isRec ? null : a.id; draw(); } }));
    }));
    const setBinding = (action, combo) => {
      const all = { ...(state.settings.keybindings || {}) };
      const mine = { ...(all[platformKey] || {}) };
      if (combo === undefined) delete mine[action.id];
      else {
        for (const other of ACTIONS) if (other !== action && bindingOf(other) === combo) mine[other.id] = ''; // a shortcut belongs to one action
        mine[action.id] = combo;
      }
      all[platformKey] = mine;
      recording = null;
      setSetting('keybindings', all);
      $('#palette-kbd').textContent = pretty(bindingOf(ACTIONS[0]));
      draw();
    };
    openShortcuts.capture = (e) => {
      const action = ACTIONS.find((a) => a.id === recording);
      if (e.key === 'Escape') { recording = null; return draw(); }
      if (e.key === 'Backspace' || e.key === 'Delete') return setBinding(action, '');
      const combo = comboOf(e);
      if (!combo) return undefined;
      // A bare letter would stop you typing it, so a shortcut needs Ctrl, Alt or Cmd (function keys excepted).
      if (!(e.ctrlKey || e.altKey || e.metaKey) && !/^F\d+$/.test(e.code)) return note('Shortcuts need Ctrl, Alt or Cmd.');
      return setBinding(action, combo);
    };
    draw();
    showDialog(el('div', { class: 'dialog form' }, el('h3', { text: 'Keyboard shortcuts' }),
      el('p', { class: 'empty', text: 'Click a shortcut, then press the new keys. Backspace clears it.' }), list,
      el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'Done', onclick: () => closeDialog() }))));
  }

  // Capture phase, so shortcuts win before the terminal sees the key.
  window.addEventListener('keydown', (e) => {
    if (recording) { e.preventDefault(); e.stopPropagation(); return openShortcuts.capture(e); }
    if (e.key === 'Escape' && closeDialog) { e.preventDefault(); e.stopPropagation(); return closeDialog(); }
    const combo = comboOf(e);
    const action = combo && ACTIONS.find((a) => bindingOf(a) === combo);
    if (!action || !activeTab) return;
    e.preventDefault();
    e.stopPropagation();
    if (closeDialog && action.id !== 'palette') return;
    action.run();
  }, true);

  // ---------- command palette ----------

  function paletteItems() {
    const items = [];
    for (const s of state.snippets) items.push({ group: 'Snippets', name: s.name, hint: s.command.split('\n')[0], run: () => runSnippet(s) });
    for (const h of state.hosts) items.push({ group: 'Hosts', name: `Connect to ${h.name}`, hint: `${h.username}@${h.host}`, run: () => connectHost(h) });
    for (const p of state.profiles) items.push({ group: 'Profiles', name: `New tab: ${p.name}`, hint: p.cwd || 'profile', run: () => newTab(profileSpec(p)) });
    for (const a of ACTIONS) {
      if (a.inPalette === false) continue;
      items.push({ group: 'Actions', name: a.label, hint: pretty(bindingOf(a)), run: a.run });
      if (a.id === 'newTab') for (const s of state.shells) items.push({ group: 'Actions', name: `New tab: ${s.name}`, hint: s.path, run: () => newTab({ type: 'local', shellPath: s.path }) });
    }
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

  function openPalette(initial = '') {
    const all = paletteItems();
    let shown = [];
    let selected = 0;
    const input = el('input', { id: 'palette-input', type: 'text', placeholder: 'Search commands, hosts, snippets', 'aria-label': 'Command palette', spellcheck: 'false', autocomplete: 'off' });
    input.value = initial;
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

  // ---------- start ----------

  $('#new-tab').addEventListener('click', () => newTab());
  $('#new-tab-menu').addEventListener('click', () => openPalette('New tab'));
  $('#open-palette').addEventListener('click', () => openPalette());
  for (const b of document.querySelectorAll('.rail-btn')) b.addEventListener('click', () => togglePanel(b.dataset.panel));
  document.body.append(el('datalist', { id: 'font-choices' }, FONT_CHOICES.map((f) => el('option', { value: f }))));

  // Read-only hooks for automated tests: the GPU renderer draws to a canvas, so text is read from the buffer.
  const bufferText = (pane) => {
    const buffer = pane.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i).translateToString(true));
    return lines.join('\n');
  };
  window.axionTest = {
    text: () => (activePane() ? bufferText(activePane()) : ''),
    allText: () => allPanes().map(bufferText).join('\n'),
    panes: () => (activeTab ? panesOf(activeTab.root).map((p) => ({ title: p.title, cwd: p.cwd, integrated: p.integrated, commands: p.commands.map((c) => ({ text: c.text, exit: c.exit })) })) : []),
  };

  let savedLayout = null;
  Promise.all([reloadStore(), api.listShells()]).then(([saved, shells]) => {
    state.shells = shells;
    savedLayout = saved.layout;
    $('#palette-kbd').textContent = pretty(bindingOf(ACTIONS[0]));
    api.onLaunch(openLaunch);
    return api.drainLaunches();
  }).then((launches) => {
    const restored = state.settings.restore !== false && restoreLayout(savedLayout);
    const asked = launches.filter((l) => !(restored && (l.implicit || (!l.cwd && !l.ssh && !l.hasCommand))));
    asked.forEach(openLaunch);
    if (!tabs.length) newTab();
    started = true;
    scheduleSave();
  });
})();
