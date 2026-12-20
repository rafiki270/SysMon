/* SysMon renderer. All remote values are written via textContent / SVG
   attributes only — never through innerHTML. */
'use strict';
(function () {
  const F = window.SysmonFmt;
  const board = document.getElementById('board');
  const LAYOUTS = ['radial', 'bars', 'numerals', 'accounts', 'settings'];
  const MACHINE_LAYOUTS = ['radial', 'bars', 'numerals'];
  const LAYOUT_NAMES = { radial: '1a', bars: '1b', numerals: '1c', accounts: 'AI', settings: 'SET' };
  const LAYOUT_TITLES = {
    radial: '1a · radial rows',
    bars: '1b · bar columns',
    numerals: '1c · big numerals',
    accounts: 'AI · accounts',
    settings: 'Settings',
  };
  const FLIP_PRESETS = [0, 3, 5, 10, 15, 30, 60];
  const VENDOR_LABELS = {
    Codex: 'Codex',
    Claude: 'Claude',
    Antigravity: 'Antigravity',
    Grok: 'Grok',
    Kimi: 'Kimi Code',
    GLM: 'Claude (GLM)',
    Muse: 'Muse Code',
  };
  const ACCOUNT_ORDER = {
    'dictator-Codex': 0,
    'minis-Codex': 1,
    'dictator-Claude': 2,
    'minis-Claude': 3,
    'dictator-Antigravity': 4,
    'dictator-Grok': 5,
    'dictator-Kimi': 6,
    'dictator-GLM': 7,
    'dictator-Muse': 8,
  };

  let settings = { layout: 'radial', machineLayout: 'radial', flipSeconds: 5, displayId: null, machineOrder: [] };
  let state = null;
  let layout = 'radial';
  let hovered = false;
  let lastFlipAt = Date.now();
  let customMachineOrder = [];
  let lastServerMachineOrderKey = '';
  let savingMachineOrder = 0;
  let draggingId = null;
  let pendingRebuild = false;
  let renderedMachineSignature = '';

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function mark(e, name) { e.dataset.f = name; return e; }
  function svgEl(tag, attrs) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function f(parent, name) { return parent.querySelector(`[data-f="${name}"]`); }
  function setText(parent, name, value) { const e = f(parent, name); if (e) e.textContent = value; }
  function setColor(parent, name, value) { const e = f(parent, name); if (e) e.style.color = value; }
  function icon(name, label, cls) {
    const img = el('img', `fa-icon ${cls}`);
    img.src = `./icons/${name}.svg`;
    img.alt = '';
    img.title = label;
    img.dataset.icon = name;
    img.draggable = false;
    return img;
  }
  function computerIcon(m) {
    if (m.os === 'UBUNTU' || (m.os === 'LINUX' && m.distro === 'ubuntu')) {
      return icon('ubuntu', 'Ubuntu', 'computer-icon');
    }
    return icon({ WINDOWS: 'windows', MAC: 'apple', LINUX: 'linux' }[m.os] || 'computer', m.os, 'computer-icon');
  }
  // Every machine is named beside its OS icon so multiple Macs / Linux / Windows hosts are unmistakable.
  function machineLabel(m) { return String(m.name || m.id).toUpperCase(); }
  function hostLine(m) { return m.address || m.name || m.id; }
  function providerIcon(a) {
    const name = {
      Codex: 'openai',
      Claude: 'claude',
      Antigravity: 'google',
      Grok: 'x-twitter',
      Kimi: 'k',
      GLM: 'z',
      Muse: 'meta',
    }[a.vendor] || 'computer';
    return icon(name, a.vendor, 'provider-icon');
  }
  function vendorDisplay(a) {
    return a.label || VENDOR_LABELS[a.vendor] || a.vendor;
  }

  /* ---------- skeleton builders ---------- */

  function header() {
    const h = el('header', 'hdr');
    const left = el('div', 'left');
    const title = layout === 'accounts' ? 'OPS · AI ACCOUNTS' : layout === 'settings' ? 'OPS · SETTINGS' : 'OPS · STAT BOARD';
    left.append(el('span', 'title', title));
    left.append(mark(el('span'), 'hostsCount'));
    left.append(mark(el('span'), 'accountsCount'));
    const right = el('div', 'right');
    const live = el('span', null, null);
    live.style.display = 'flex'; live.style.gap = '8px'; live.style.alignItems = 'center';
    live.append(mark(el('span', 'dot offline'), 'dot'));
    live.append(mark(el('span', null, 'offline'), 'dotLabel'));
    right.append(live, switcher());
    right.append(mark(el('span'), 'date'));
    right.append(mark(el('span', 'clock', '--:--:--'), 'clock'));
    h.append(left, right);
    return h;
  }

  function switcher() {
    const sw = el('nav', 'switch');
    sw.dataset.f = 'switch';
    for (const name of LAYOUTS) {
      const b = el('button', name === layout ? 'active' : '', LAYOUT_NAMES[name]);
      b.dataset.layout = name;
      b.dataset.testid = `layout-${name}`;
      b.title = LAYOUT_TITLES[name];
      b.setAttribute('aria-label', `Layout ${LAYOUT_TITLES[name]}`);
      b.addEventListener('click', async () => {
        if (name === layout) return;
        lastFlipAt = Date.now();
        if (name === 'settings') {
          applyLayout('settings');
          return;
        }
        settings = await window.sysmon.layout(name);
        applyLayout(settings.layout);
      });
      sw.append(b);
    }
    return sw;
  }

  function gauge(r, size, center = true, key = 'cpu') {
    const g = el('div', 'gauge');
    const svg = svgEl('svg', { width: size, height: size, viewBox: '0 0 100 100' });
    svg.append(svgEl('circle', { cx: 50, cy: 50, r, fill: 'none', stroke: 'var(--line)', 'stroke-width': r === 40 ? 7 : 9 }));
    const arc = svgEl('circle', { cx: 50, cy: 50, r, fill: 'none', stroke: 'var(--mute)', 'stroke-width': r === 40 ? 7 : 9, 'stroke-dasharray': `0 ${2 * Math.PI * r}` });
    arc.dataset.f = key === 'cpu' ? 'arc' : `${key}Arc`;
    arc.style.transition = 'stroke-dasharray .8s';
    svg.append(arc);
    if (!center) { g.append(svg); return g; }
    const gv = el('div', 'gv');
    gv.append(mark(el('div', 'n v', '—'), key === 'cpu' ? 'gaugeN' : `${key}GaugeN`));
    gv.append(el('div', 'u', key.toUpperCase()));
    g.append(svg, gv);
    return g;
  }

  function mstat(labelText) {
    const d = el('div', 'mstat');
    d.append(el('div', 'lbl', labelText));
    const n = el('div', 'n v', '—'); n.dataset.f = labelText.toLowerCase() + 'N';
    const unit = el('span', 'unit', '%');
    n.append(unit);
    d.append(n);
    const sub = el('div', 'sub', ''); sub.dataset.f = labelText.toLowerCase() + 'Sub';
    d.append(sub);
    if (labelText === 'mem') { // only filled where VRAM is reported
      const vram = el('div', 'sub vram');
      vram.append(mark(el('span', null, ''), 'vramPct'), mark(el('span', null, ''), 'vramGB'));
      d.append(vram);
    }
    return d;
  }

  function machineIdentity(m) {
    const id = el('div', 'm-id');
    const osRow = el('div', 'os');
    osRow.append(computerIcon(m), el('span', null, machineLabel(m)));
    id.append(osRow);
    id.append(mark(el('div', 'host', ''), 'host'));
    id.append(mark(el('div', 'up', ''), 'up'));
    const badge = el('div', null, null); badge.dataset.f = 'badge'; badge.style.marginTop = '4px';
    id.append(badge);
    return id;
  }

  function machineRowRadial(m) {
    const row = el('div', 'mrow');
    row.dataset.m = m.id; row.dataset.testid = `machine-${m.id}`;
    const id = machineIdentity(m);
    id.insertBefore(mark(el('div', 'up', ''), 'cores'), f(id, 'badge'));
    row.append(id);
    const gw = el('div', 'gauge-wrap');
    gw.append(gauge(40, 120), gauge(40, 120, true, 'gpu'));
    row.append(gw, mstat('mem'), mstat('disk'));
    return row;
  }

  function machineColBars(m) {
    const col = el('div', 'bcol');
    col.dataset.m = m.id; col.dataset.testid = `machine-${m.id}`;
    const head = el('div', 'head');
    const os = el('span', 'os'); os.append(computerIcon(m), el('span', null, machineLabel(m)));
    head.append(os);
    head.append(mark(el('span', 'host', ''), 'host'));
    col.append(head);
    const badge = el('div'); badge.dataset.f = 'badge'; col.append(badge);
    for (const key of ['cpu', 'gpu']) {
      const block = el('div');
      const lbl = el('div', 'cpu-lbl');
      const t = el('span', 't', key.toUpperCase());
      if (key === 'cpu') t.append(mark(el('span', 'meta', ''), 'cores'));
      lbl.append(t, mark(el('span', 'n v', '—'), `${key}N`));
      block.append(lbl);
      const bar = el('div', 'bar');
      const fill = el('div'); fill.dataset.f = `${key}Bar`; bar.append(fill);
      block.append(bar);
      col.append(block);
    }
    const md = el('div', 'md');
    md.append(mstat('mem'), mstat('disk'));
    col.append(md);
    const up = el('div', 'top-proc');
    up.append(mark(el('span', null, ''), 'topProc'));
    up.append(mark(el('span', null, ''), 'up'));
    col.append(up);
    return col;
  }

  function machineRowNumerals(m) {
    const row = el('div', 'nrow');
    row.dataset.m = m.id; row.dataset.testid = `machine-${m.id}`;
    row.append(machineIdentity(m));
    const cpu = el('div');
    const cpuTop = el('div', 'cpu-top');
    cpuTop.append(el('span', 'lbl', 'CPU'));
    const g = el('span', 'gpu-n');
    g.append(el('span', 'lbl gpu-key', 'GPU'), mark(el('span', 'v', '—'), 'gpuN'));
    const n = el('span', 'cpu-n v', '—'); n.dataset.f = 'cpuN';
    n.append(el('span', 'unit', '%'));
    cpuTop.append(g, n);
    cpu.append(cpuTop);
    const spark = svgEl('svg', { viewBox: '0 0 240 56', preserveAspectRatio: 'none', class: 'spark' });
    spark.setAttribute('class', 'spark');
    spark.append(svgEl('line', { x1: 0, y1: 55, x2: 240, y2: 55, stroke: 'var(--line)' }));
    const pl = svgEl('polyline', { fill: 'none', stroke: 'var(--accent)', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke', points: '' });
    pl.dataset.f = 'spark';
    const gl = svgEl('polyline', { fill: 'none', stroke: 'var(--gpu)', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke', points: '' });
    gl.dataset.f = 'gpuSpark';
    spark.append(gl, pl);
    cpu.append(spark);
    row.append(cpu, mstat('mem'), mstat('disk'));
    return row;
  }

  /* ---------- dedicated AI accounts screen ---------- */

  function accountCardFull(a) {
    const card = el('div', 'acard');
    card.dataset.a = a.id; card.dataset.testid = `account-${a.id}`;
    const top = el('div', 'top');
    const title = el('div', 'top-left');
    title.append(el('span', 'vendor', vendorDisplay(a)));
    title.append(mark(el('span', 'plan', ''), 'plan'));
    const meta = el('div', 'top-right');
    const linked = Array.isArray(a.hosts) && a.hosts.length > 1;
    const hostNames = linked
      ? a.hosts.map(id => state.machines.find(m => m.id === id)?.name || id)
      : [a.host];
    meta.append(el('span', 'who', hostNames.join(' · ')));
    const badge = el('span'); badge.dataset.f = 'badge';
    meta.append(badge);
    top.append(title, meta);
    card.append(top);

    const mid = el('div', 'mid');
    const g = gauge(42, 92, false);
    const logo = el('div', 'gauge-logo'); logo.append(providerIcon(a)); g.append(logo);
    mid.append(g);

    const info = el('div', 'info');
    const headline = el('div', 'headline-row');
    const used = el('div', 'used v', '—'); used.dataset.f = 'usedN';
    used.append(el('span', 'unit', '% left'));
    headline.append(used, mark(el('div', 'of', ''), 'win'));
    info.append(headline);
    const bar = el('div', 'abar'); const fill = el('div'); fill.dataset.f = 'usedBar'; bar.append(fill);
    info.append(bar);
    info.append(mark(el('div', 'sub-bars'), 'subBars'));
    info.append(mark(el('div', 'extras', ''), 'extras'));
    mid.append(info);
    card.append(mid);

    const foot = el('div', 'foot');
    foot.append(mark(el('div', 'msg', ''), 'msg'));
    const bot = el('div', 'bot');
    bot.append(el('span', 'lbl', 'RESET IN'));
    bot.append(mark(el('span', 'reset', '—'), 'reset'));
    foot.append(bot);
    card.append(foot);
    return card;
  }

  /* ---------- layout assembly ---------- */

  function syncServerMachineOrder(s) {
    if (!s || !Array.isArray(s.machineOrder) || !s.machineOrder.length) return;
    const key = JSON.stringify(s.machineOrder);
    if (savingMachineOrder > 0 || key === lastServerMachineOrderKey) return;
    lastServerMachineOrderKey = key;
    customMachineOrder = s.machineOrder.slice();
    settings.machineOrder = customMachineOrder.slice();
  }

  function orderedMachines(s = state, now = Date.now()) {
    return F.orderMachines(s ? s.machines : [], customMachineOrder, now);
  }

  function machineSignature(s = state, now = Date.now()) {
    const ordered = orderedMachines(s, now);
    return JSON.stringify(ordered.map(m => [m.id, m.os, m.distro, F.isMachineUnavailable(m, now)]));
  }

  function moveMachineToIndex(fromId, targetIndex) {
    if (!state || !fromId) return;
    const now = Date.now();
    const nextOrder = F.reorderMachineOrder(state.machines, customMachineOrder, fromId, targetIndex, now);
    if (JSON.stringify(nextOrder) === JSON.stringify(customMachineOrder)) return;
    customMachineOrder = nextOrder;
    settings.machineOrder = nextOrder;
    lastServerMachineOrderKey = JSON.stringify(nextOrder);
    lastFlipAt = now;
    applyLayout(layout);
    savingMachineOrder++;
    Promise.allSettled([
      window.sysmon.updateSettings({ machineOrder: nextOrder }),
      window.sysmon.changeAccount({ action: 'machineOrder', order: nextOrder }),
    ]).finally(() => {
      savingMachineOrder = Math.max(0, savingMachineOrder - 1);
    });
  }

  function clearDragFeedback(section) {
    for (const node of section.querySelectorAll('.dragging, .drag-over')) {
      node.classList.remove('dragging', 'drag-over');
    }
  }

  function attachMachineDrag(section, card, machine, index, ordered) {
    card.draggable = true;
    card.dataset.displayIndex = String(index);
    card.addEventListener('dragstart', (e) => {
      draggingId = machine.id;
      lastFlipAt = Date.now();
      card.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', machine.id);
      }
    });
    card.addEventListener('dragover', (e) => {
      if (!draggingId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const now = Date.now();
      const dragged = ordered.find(m => m.id === draggingId);
      if (!dragged) return;
      const bucket = F.isMachineUnavailable(dragged, now);
      const groupIndices = [];
      ordered.forEach((m, i) => {
        if (F.isMachineUnavailable(m, now) === bucket) groupIndices.push(i);
      });
      if (groupIndices.length < 2) return;
      const targetIdx = F.clamp(index, groupIndices[0], groupIndices[groupIndices.length - 1]);
      for (const node of section.querySelectorAll('.drag-over')) node.classList.remove('drag-over');
      const targetCard = section.querySelector(`[data-display-index="${targetIdx}"]`);
      if (targetCard && targetCard.dataset.m !== draggingId) targetCard.classList.add('drag-over');
    });
    card.addEventListener('dragleave', (e) => {
      if (!card.contains(e.relatedTarget)) card.classList.remove('drag-over');
    });
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      const sourceId = draggingId || e.dataTransfer?.getData('text/plain');
      clearDragFeedback(section);
      draggingId = null;
      pendingRebuild = false;
      if (sourceId && sourceId !== machine.id) moveMachineToIndex(sourceId, index);
    });
    card.addEventListener('dragend', () => {
      clearDragFeedback(section);
      draggingId = null;
      lastFlipAt = Date.now();
      if (pendingRebuild) {
        pendingRebuild = false;
        applyLayout(layout);
      }
    });
  }

  function machineGrid(className, columns, render) {
    const now = Date.now();
    const ordered = orderedMachines(state, now);
    renderedMachineSignature = machineSignature(state, now);
    const section = el('section', className);
    const rows = Math.max(1, Math.ceil(ordered.length / columns));
    section.style.setProperty('--machine-rows', rows);
    ordered.forEach((machine, index) => {
      const card = render(machine);
      card.classList.toggle('last-row', index >= (rows - 1) * columns);
      attachMachineDrag(section, card, machine, index, ordered);
      section.append(card);
    });
    board.append(section);
  }

  function buildRadial() {
    board.className = 'lay-radial';
    board.append(header());
    machineGrid('radial-machines', 2, machineRowRadial);
  }

  function buildBars() {
    board.className = 'lay-bars';
    board.append(header());
    machineGrid('bars-machines', 4, machineColBars);
  }

  function buildNumerals() {
    board.className = 'lay-numerals';
    board.append(header());
    machineGrid('num-machines', 2, machineRowNumerals);
  }

  function buildAccounts() {
    board.className = 'lay-accounts';
    board.append(header());
    const grid = el('section', 'accounts-grid');
    const ordered = [...state.accounts].sort((x, y) =>
      Number(x.status === 'auth') - Number(y.status === 'auth') ||
      (ACCOUNT_ORDER[x.id] ?? 99) - (ACCOUNT_ORDER[y.id] ?? 99));
    for (const a of ordered) grid.append(accountCardFull(a));
    board.append(grid);
    if (state.usage) {
      const usage = el('section', 'usage-summary');
      usage.dataset.f = 'usage';
      board.append(usage);
      showUsage(usage);
    }
  }

  function showUsage(node) {
    const usage = state.usage;
    if (!usage) return;
    const key = JSON.stringify(usage);
    if (node.usageKey === key) return;
    node.usageKey = key;
    node.replaceChildren(el('h2', 'scard-title', 'T3 CODE TOKEN USAGE'));
    if (usage.sinceDay) node.append(el('div', 'scard-desc', [usage.sinceDay + ' – ' + usage.untilDay, usage.status, usage.accessRequired ? usage.accessRequired + ' usage access requests' : null].filter(Boolean).join(' · ')));
    else node.append(el('div', 'scard-desc', 'Usage totals unavailable'));
    if (!usage.models.length) return;
    const table = el('table', 'usage-table');
    const header = el('tr');
    for (const text of ['Provider', 'Model', 'Input tokens', 'Output tokens', 'Priced cost']) header.append(el('th', null, text));
    table.append(header);
    for (const item of usage.models) {
      const row = el('tr');
      const cost = item.records === item.unpricedRecords ? '—' : '$' + item.costUsd.toFixed(2) + (item.unpricedRecords ? ' partial' : '');
      for (const text of [item.provider, item.model, item.inputTokens.toLocaleString(), item.outputTokens.toLocaleString(), cost]) row.append(el('td', null, text));
      table.append(row);
    }
    node.append(table);
  }

  function serverSettingsCard() {
    const card = mark(el('div', 'scard server-settings'), 'serverSettings');
    card.append(el('div', 'scard-title', 'SYSMON SERVER'));
    const message = el('div', 'scard-desc');
    message.setAttribute('role', 'status');
    const picker = el('select', 'sinput server-picker');
    picker.setAttribute('aria-label', 'SysMon server');
    const management = el('div', 'accounts-management');
    let connectionKey, listKey;
    const perform = async operation => {
      try {
        await operation();
        await load();
      } catch (error) { message.textContent = error.message.replace(/^Error invoking remote method .*?: Error: /, ''); }
    };
    picker.onchange = () => perform(() => window.sysmon.selectDashboard(picker.value));
    async function updatePicker() {
      const info = await window.sysmon.dashboardInfo();
      if (!board.contains(card)) return null;
      const key = JSON.stringify([info.selected, info.services]);
      if (key !== listKey) {
        listKey = key;
        const placeholder = el('option', null, 'Choose a server');
        placeholder.value = '';
        placeholder.disabled = true;
        picker.replaceChildren(placeholder);
        for (const server of info.services) {
          const suffix = server.url ? ' · ' + new URL(server.url).host : '';
          const option = el('option', null, server.name + suffix + (server.discovered === false ? ' · saved' : ''));
          option.value = server.key;
          picker.append(option);
        }
        picker.value = info.selected || '';
      }
      picker.disabled = info.services.length === 0;
      const selected = info.services.find(server => server.key === info.selected);
      message.textContent = selected
        ? (info.connected ? 'Connected' : 'Reconnecting to saved server')
        : info.searching ? 'Looking for SysMon servers…' : info.services.length ? 'Select a server to connect' : 'No SysMon servers found';
      return info;
    }
    async function load(current) {
      const info = current || await updatePicker();
      if (!info?.connected) { management.replaceChildren(); return; }
      const config = await window.sysmon.accountConfig();
      if (!board.contains(card)) return;
      management.replaceChildren();
      const toggles = el('div', 'custom-controls');
      for (const [field, label] of [['collecting', 'Account polling'], ['t3Enabled', 'Import T3 Code accounts and usage']]) {
        const wrap = el('label');
        const check = el('input'); check.type = 'checkbox'; check.checked = config[field];
        check.onchange = () => perform(() => window.sysmon.changeAccount({ action: 'service', [field]: check.checked }));
        wrap.append(check, document.createTextNode(' ' + label)); toggles.append(wrap);
      }
      const refresh = el('button', 'sbtn', 'Refresh readings');
      refresh.onclick = () => perform(() => window.sysmon.refreshAccounts());
      toggles.append(refresh); management.append(toggles);
      management.append(el('div', 'scard-desc', 'T3 Code · ' + (config.t3Enabled ? config.t3Status : 'disabled')));
      const rows = el('div', 'managed-accounts-list');
      for (const account of [...config.discovered, ...config.manual]) {
        const row = el('div', 'managed-account');
        const enabled = el('input'); enabled.type = 'checkbox'; enabled.checked = account.enabled;
        enabled.setAttribute('aria-label', 'Show ' + vendorDisplay(account) + ' on ' + account.host);
        enabled.onchange = () => perform(() => window.sysmon.changeAccount({ action: 'update', id: account.id, enabled: enabled.checked }));
        const label = el('input', 'sinput account-label'); label.value = account.label || '';
        label.placeholder = vendorDisplay(account);
        label.setAttribute('aria-label', 'Label for ' + account.vendor + ' on ' + account.host);
        label.onchange = () => perform(() => window.sysmon.changeAccount({ action: 'update', id: account.id, label: label.value }));
        row.append(enabled, label, el('span', 'scard-desc', account.host + ' · ' + (account.source || account.vendor)));
        if (!account.source) {
          const remove = el('button', 'sbtn', 'Remove');
          remove.onclick = () => perform(() => window.sysmon.changeAccount({ action: 'remove', id: account.id }));
          row.append(remove);
        }
        rows.append(row);
      }
      management.append(rows);
      const form = el('div', 'custom-controls');
      const select = (label, values) => {
        const control = el('select', 'sinput');
        control.setAttribute('aria-label', label);
        for (const [id, name] of values) { const opt = el('option', null, name); opt.value = id; control.append(opt); }
        return control;
      };
      const host = select('Host', config.hosts.map(h => [h.id, h.name]));
      const provider = select('Provider', config.vendors.map(v => [v, v]));
      const add = el('button', 'sbtn', 'Add account');
      add.onclick = () => perform(() => window.sysmon.changeAccount({ action: 'add', host: host.value, vendor: provider.value }));
      form.append(host, provider, add);
      management.append(form);
    }
    card.append(picker, message, management);
    card.syncServers = async () => {
      const info = await updatePicker();
      if (!info) return;
      const next = JSON.stringify([info.selected, info.connected]);
      if (next === connectionKey) return;
      connectionKey = next;
      await load(info);
    };
    queueMicrotask(() => card.syncServers().catch(error => { message.textContent = error.message; }));
    return card;
  }

  function flipSummaryText() {
    const sec = Number(settings.flipSeconds) || 0;
    const pref = LAYOUT_TITLES[settings.machineLayout] || LAYOUT_TITLES.radial;
    if (sec <= 0) return `Auto-flip is off. Staying on the selected screen.`;
    return `Flips between ${pref.toUpperCase()} and AI ACCOUNTS every ${sec}s. Pauses while hovering over the screen.`;
  }

  function syncSettingsScreen() {
    const root = board.querySelector('.settings-grid');
    if (!root) return;
    const sec = Number(settings.flipSeconds) || 0;
    for (const b of root.querySelectorAll('[data-flip-preset]')) {
      b.classList.toggle('active', Number(b.dataset.flipPreset) === sec);
    }
    const input = f(root, 'flipInput');
    if (input && document.activeElement !== input) input.value = String(sec);
    setText(root, 'flipSummary', flipSummaryText());
    for (const b of root.querySelectorAll('[data-pref-layout]')) {
      b.classList.toggle('active', b.dataset.prefLayout === (settings.machineLayout || 'radial'));
    }
  }

  function buildSettings() {
    board.className = 'lay-settings';
    board.append(header());
    const grid = el('section', 'settings-grid');

    // Card 1: Auto-flip rotation speed
    const flipCard = el('div', 'scard');
    flipCard.append(el('div', 'scard-title', 'AUTO-FLIP ROTATION'));
    flipCard.append(el('div', 'scard-desc', 'Alternate between performance and AI usage automatically. Hovering over the board pauses rotation.'));
    const presets = el('div', 'preset-row');
    for (const sec of FLIP_PRESETS) {
      const b = el('button', 'sbtn', sec === 0 ? 'OFF' : `${sec}s`);
      b.dataset.flipPreset = String(sec);
      b.dataset.testid = `flip-preset-${sec}`;
      b.addEventListener('click', async () => {
        settings = await window.sysmon.updateSettings({ flipSeconds: sec });
        lastFlipAt = Date.now();
        syncSettingsScreen();
      });
      presets.append(b);
    }
    flipCard.append(presets);

    const custom = el('div', 'custom-row');
    custom.append(el('label', 'custom-lbl', 'CUSTOM INTERVAL (SECONDS, 0 = OFF)'));
    const controls = el('div', 'custom-controls');
    const input = el('input', 'sinput');
    input.type = 'number';
    input.min = '0';
    input.max = '300';
    input.step = '1';
    input.value = String(settings.flipSeconds ?? 5);
    input.dataset.f = 'flipInput';
    input.dataset.testid = 'flip-input';
    const applyCustom = async () => {
      const val = Number(input.value);
      if (!Number.isFinite(val) || val < 0) return;
      settings = await window.sysmon.updateSettings({ flipSeconds: val });
      lastFlipAt = Date.now();
      syncSettingsScreen();
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyCustom(); });
    const applyBtn = el('button', 'sbtn apply', 'APPLY');
    applyBtn.dataset.testid = 'flip-apply';
    applyBtn.addEventListener('click', applyCustom);
    controls.append(input, applyBtn);
    custom.append(controls);
    flipCard.append(custom);
    flipCard.append(mark(el('div', 'scard-note', ''), 'flipSummary'));

    // Card 2: Performance layout preference + Display selection
    const prefCard = el('div', 'scard');
    prefCard.append(el('div', 'scard-title', 'PERFORMANCE SCREEN'));
    prefCard.append(el('div', 'scard-desc', 'When auto-flip returns from AI usage, it always restores your chosen performance layout.'));
    const prefRow = el('div', 'pref-row');
    for (const name of MACHINE_LAYOUTS) {
      const b = el('button', 'sbtn', LAYOUT_TITLES[name]);
      b.dataset.prefLayout = name;
      b.dataset.testid = `pref-layout-${name}`;
      b.addEventListener('click', async () => {
        settings = await window.sysmon.updateSettings({ machineLayout: name });
        syncSettingsScreen();
      });
      prefRow.append(b);
    }
    prefCard.append(prefRow);

    const dispTitle = el('div', 'scard-title sub-title', 'DISPLAY');
    prefCard.append(dispTitle);
    const dispList = mark(el('div', 'preset-row'), 'displayList');
    prefCard.append(dispList);
    window.sysmon.displays().then((ds) => {
      if (!board.contains(dispList)) return;
      dispList.textContent = '';
      for (let i = 0; i < ds.length; i++) {
        const d = ds[i];
        const b = el('button', d.id === settings.displayId ? 'sbtn active' : 'sbtn', `DISPLAY ${i + 1} · ${d.bounds.width}×${d.bounds.height}${d.primary ? ' · PRIMARY' : ''}`);
        b.dataset.testid = `settings-display-${d.id}`;
        b.addEventListener('click', async () => {
          settings = await window.sysmon.selectDisplay(d.id);
          for (const btn of dispList.querySelectorAll('button')) btn.classList.toggle('active', btn === b);
        });
        dispList.append(b);
      }
    }).catch(() => {});

    const backRow = el('div', 'back-row');
    const backBtn = el('button', 'sbtn active', 'BACK TO BOARD');
    backBtn.dataset.testid = 'settings-back';
    backBtn.addEventListener('click', () => {
      lastFlipAt = Date.now();
      applyLayout(settings.machineLayout || 'radial');
    });
    backRow.append(backBtn);
    prefCard.append(backRow);

    grid.append(flipCard, prefCard, serverSettingsCard());
    board.append(grid);
    syncSettingsScreen();
  }

  function applyLayout(next) {
    layout = LAYOUTS.includes(next) ? next : 'radial';
    board.dataset.layout = layout;
    board.textContent = '';
    ({ radial: buildRadial, bars: buildBars, numerals: buildNumerals, accounts: buildAccounts, settings: buildSettings })[layout]();
    patch();
    tick();
  }

  /* ---------- patching ---------- */

  const STATUS_BADGE = {
    stale: ['stale', (x) => `stale ${F.fmtAgo(Date.now() - (x.lastSuccessAt || x.sampledAt)) || ''}`.trim()],
    offline: ['offline', () => 'offline'],
    connecting: ['connecting', () => 'connecting'],
    auth: ['auth', () => 'sign in'],
    unavailable: ['unavailable', () => 'unavailable'],
  };

  function patchBadge(parent, status, entity) {
    const b = f(parent, 'badge');
    if (!b) return;
    b.textContent = '';
    b.className = '';
    if (status === 'live') return;
    const def = STATUS_BADGE[status] || STATUS_BADGE.unavailable;
    b.className = `badge ${def[0]}`;
    b.textContent = def[1](entity);
  }

  function patchMachine(m) {
    const row = board.querySelector(`[data-m="${m.id}"]`);
    if (!row) return;
    const now = Date.now();
    const greyed = F.isMachineGreyedOut(m, now);
    row.classList.toggle('unavailable', greyed);
    row.classList.toggle('dimmed', !greyed && m.status === 'stale');
    row.dataset.unavailable = F.isMachineUnavailable(m, now) ? '1' : '0';
    setText(row, 'host', hostLine(m));
    const upNow = m.uptime != null && m.status === 'live' ? m.uptime + (Date.now() - m.sampledAt) / 1000 : m.uptime;
    setText(row, 'up', m.uptime != null ? `up ${F.fmtUptime(upNow)}` : 'up —');
    patchBadge(row, m.status, m);
    const cpu = F.pct(m.cpu);
    const gaugeN = f(row, 'gaugeN');
    if (gaugeN) gaugeN.textContent = cpu == null ? '—' : String(cpu);
    setText(row, 'cpuN', cpu == null ? '—' : `${cpu}%`);
    setColor(row, 'cpuN', F.colorFor(cpu));
    const arc = f(row, 'arc');
    if (arc) { arc.setAttribute('stroke-dasharray', F.dashFor(cpu, 40)); arc.setAttribute('stroke', F.colorFor(cpu)); }
    const gpu = F.pct(m.gpu);
    setText(row, 'gpuGaugeN', gpu == null ? '—' : String(gpu));
    setText(row, 'gpuN', gpu == null ? '—' : `${gpu}%`);
    setColor(row, 'gpuN', F.colorFor(gpu));
    const gpuArc = f(row, 'gpuArc');
    if (gpuArc) { gpuArc.setAttribute('stroke-dasharray', F.dashFor(gpu, 40)); gpuArc.setAttribute('stroke', F.colorFor(gpu)); }
    const gpuBar = f(row, 'gpuBar');
    if (gpuBar) { gpuBar.style.width = `${F.clamp(gpu ?? 0)}%`; gpuBar.style.background = F.colorFor(gpu); }
    const gpuSpark = f(row, 'gpuSpark');
    if (gpuSpark) gpuSpark.setAttribute('points', F.sparkPoints(m.history, 240, 56, 'gpu'));
    const hasVram = m.vram != null && m.vramTotal > 0;
    setText(row, 'vramPct', hasVram ? `VRAM ${F.pct(m.vram)}%` : '');
    setColor(row, 'vramPct', hasVram ? F.colorFor(m.vram) : '');
    setText(row, 'vramGB', hasVram ? `${F.fmtGB(m.vramUsed)} / ${F.fmtGB(m.vramTotal)} GB` : '');
    const cores = f(row, 'cores');
    if (cores) {
      const load = m.load != null ? ` · load ${Number(m.load).toFixed(1)}` : '';
      if (m.cores) cores.replaceChildren(el('strong', 'core-count', m.cores), ' cores' + load);
      else cores.replaceChildren();
    }
    const bar = f(row, 'cpuBar');
    if (bar) { bar.style.width = `${F.clamp(cpu ?? 0)}%`; bar.style.background = F.colorFor(cpu); }
    const mem = F.pct(m.mem), disk = F.pct(m.disk);
    const memN = f(row, 'memN'); if (memN) { memN.textContent = mem == null ? '—' : `${mem}`; memN.append(el('span', 'unit', '%')); memN.style.color = F.colorFor(mem); }
    const diskN = f(row, 'diskN'); if (diskN) { diskN.textContent = disk == null ? '—' : `${disk}`; diskN.append(el('span', 'unit', '%')); diskN.style.color = F.colorFor(disk); }
    setText(row, 'memSub', m.memUsed != null ? `${F.fmtGB(m.memUsed)} / ${F.fmtGB(m.memTotal)} GB` : '');
    setText(row, 'diskSub', m.diskFree != null ? `${F.fmtGB(m.diskFree)} GB free` : '');
    setText(row, 'topProc', m.topProc ? `${m.topProc}${m.topPct != null ? ` · ${Math.round(m.topPct)}% cpu` : ''}` : '');
    const spark = f(row, 'spark');
    if (spark) { spark.setAttribute('points', F.sparkPoints(m.history)); spark.setAttribute('stroke', F.colorFor(cpu)); }
  }

  function windowShort(label) {
    const parts = String(label || '').split('·');
    return (parts[1] || parts[0]).trim().replaceAll('_', ' ');
  }

  function claudeSigninButton(a, msg) {
    const b = el('button', 'link', a.status === 'auth' ? 'Sign in' : 'Renew sign-in');
    b.dataset.testid = `connect-claude-${a.host}`;
    b.addEventListener('click', async () => {
      b.disabled = true;
      const show = (text, retry) => {
        msg.textContent = text;
        if (retry) { msg.append(b); b.disabled = false; }
      };
      try {
        const r = await window.sysmon.connectClaude(a.host);
        if (r && r.ok === false) { show(r.message || 'Sign-in could not be started', true); return; }
        show((r && r.message) || 'Sign-in opened — finish it in the terminal window', false);
      } catch {
        show('Sign-in could not be started', true);
      }
    });
    return b;
  }

  function patchAccount(a) {
    const card = board.querySelector(`[data-a="${a.id}"]`);
    if (!card) return;
    card.classList.toggle('dimmed', a.status === 'stale');
    patchBadge(card, a.status, a);
    setText(card, 'plan', a.plan ? String(a.plan) : '');
    const { primary, extras } = F.primaryWindow(a.windows);
    const canShow = primary && (a.status === 'live' || a.status === 'stale');
    // Cards headline remaining quota ("N% left"); bars/gauges fill with what
    // is left and scarcity colors invert (green plenty, red little). Raw
    // `used` stays untouched in state for MCP consumers.
    const left = canShow ? F.remaining(primary) : null;
    const usedN = f(card, 'usedN');
    if (usedN) {
      usedN.textContent = left == null ? '—' : `${Math.round(left)}`;
      if (left != null) usedN.append(el('span', 'unit', '% left'));
      usedN.style.color = left == null ? 'var(--mute)' : F.remainingColor(left);
    }
    setText(card, 'win', canShow ? `of ${windowShort(primary.label)} window` : '');
    const arc = f(card, 'arc');
    if (arc) { arc.setAttribute('stroke-dasharray', F.dashFor(left, 42)); arc.setAttribute('stroke', left == null ? 'var(--mute)' : F.remainingColor(left)); }
    const bar = f(card, 'usedBar');
    if (bar) { bar.style.width = `${left ?? 0}%`; bar.style.background = left == null ? 'var(--mute)' : F.remainingColor(left); }
    const { bars: subBars, remainingExtras } = canShow ? F.secondaryBars(a.vendor, primary, extras) : { bars: [], remainingExtras: [] };
    const subWrap = f(card, 'subBars');
    if (subWrap) {
      subWrap.textContent = '';
      for (const b of subBars) {
        const subLeft = F.remaining(b.window);
        const subColor = subLeft == null ? 'var(--mute)' : F.remainingColor(subLeft);
        const row = el('div', 'sub-bar');
        row.dataset.subBar = b.key;
        row.dataset.testid = `sub-bar-${a.id}-${b.key}`;
        row._resetAt = b.window.resetAt ?? null;
        const head = el('div', 'sub-head');
        head.append(el('span', 'sub-lbl', b.label));
        const right = el('span', 'sub-meta');
        const val = el('span', 'sub-val v', subLeft == null ? '—' : `${Math.round(subLeft)}% left`);
        val.style.color = subColor;
        right.append(val);
        if (b.window.resetAt != null) {
          const rst = mark(el('span', 'sub-reset', ''), 'subReset');
          const cd = F.fmtCountdown(b.window.resetAt - Date.now());
          rst.textContent = cd ? `· ${cd}` : '';
          right.append(rst);
        }
        head.append(right);
        const sbar = el('div', 'abar sub');
        const sfill = el('div');
        sfill.dataset.f = 'subFill';
        sfill.style.width = `${subLeft ?? 0}%`;
        sfill.style.background = subColor;
        sbar.append(sfill);
        row.append(head, sbar);
        subWrap.append(row);
      }
    }
    const extrasText = canShow && remainingExtras.length ? remainingExtras.map((w) => `${w.label} ${Math.round(F.remaining(w))}% left`).join(' · ') : '';
    setText(card, 'extras', extrasText);
    const extrasEl = f(card, 'extras');
    if (extrasEl) extrasEl.title = extrasText;
    const msg = f(card, 'msg');
    if (msg) {
      msg.textContent = '';
      if (a.status === 'auth' || a.status === 'unavailable' || a.status === 'stale') msg.textContent = a.message || '';
      if (a.vendor === 'Claude' && !a.id.startsWith('t3-') && (a.status === 'auth' || a.status === 'stale')) {
        msg.append(claudeSigninButton(a, msg));
      }
    }
    card._resetAt = canShow ? primary.resetAt : null;
    card._hasData = !!canShow;
  }

  function patch() {
    if (!state) return;
    setText(board, 'hostsCount', `${state.machines.length} hosts`);
    setText(board, 'accountsCount', `${state.accounts.length} accounts`);
    const bs = F.boardStatus(state.machines);
    const dot = f(board, 'dot');
    if (dot) dot.className = `dot ${bs}`;
    setText(board, 'dotLabel', state.connectionError || bs);
    for (const m of state.machines) patchMachine(m);
    for (const a of state.accounts) patchAccount(a);
    const usage = f(board, 'usage');
    if (usage) showUsage(usage);
  }

  function tick() {
    const d = new Date();
    setText(board, 'clock', d.toLocaleTimeString('en-GB', { hour12: false }));
    setText(board, 'date', d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' }).toUpperCase());
    if (state) {
      for (const a of state.accounts) {
        const card = board.querySelector(`[data-a="${a.id}"]`);
        if (!card) continue;
        const reset = f(card, 'reset');
        if (!reset) continue;
        if (!card._hasData) { reset.textContent = '—'; continue; }
        const cd = F.fmtCountdown(card._resetAt == null ? null : card._resetAt - Date.now());
        reset.textContent = cd == null ? 'unknown' : cd;
        for (const sub of card.querySelectorAll('.sub-bar')) {
          const rst = f(sub, 'subReset');
          if (!rst || sub._resetAt == null) continue;
          const scd = F.fmtCountdown(sub._resetAt - Date.now());
          rst.textContent = scd ? `· ${scd}` : '';
        }
      }
      const now = Date.now();
      if (MACHINE_LAYOUTS.includes(layout) && !draggingId && machineSignature(state, now) !== renderedMachineSignature) {
        applyLayout(layout);
        return;
      }
      for (const m of state.machines) {
        const row = board.querySelector(`[data-m="${m.id}"]`);
        if (!row) continue;
        if (m.uptime != null) {
          const upNow = m.status === 'live' ? m.uptime + (now - m.sampledAt) / 1000 : m.uptime;
          setText(row, 'up', `up ${F.fmtUptime(upNow)}`);
        }
        if (m.status === 'stale') patchBadge(row, 'stale', m);
        const greyed = F.isMachineGreyedOut(m, now);
        row.classList.toggle('unavailable', greyed);
        row.classList.toggle('dimmed', !greyed && m.status === 'stale');
      }
    }
  }

  function checkAutoFlip() {
    const sec = Number(settings.flipSeconds) || 0;
    if (hovered || draggingId || layout === 'settings' || sec <= 0 || !state) {
      lastFlipAt = Date.now();
      return;
    }
    if (Date.now() - lastFlipAt >= sec * 1000) {
      lastFlipAt = Date.now();
      const target = layout === 'accounts' ? (settings.machineLayout || 'radial') : 'accounts';
      applyLayout(target);
    }
  }

  function bindHoverTracking() {
    const enter = () => { hovered = true; lastFlipAt = Date.now(); };
    const leave = () => { hovered = false; lastFlipAt = Date.now(); };
    document.documentElement.addEventListener('pointerenter', enter);
    document.documentElement.addEventListener('mouseenter', enter);
    document.documentElement.addEventListener('mousemove', enter);
    document.documentElement.addEventListener('pointerleave', leave);
    document.documentElement.addEventListener('mouseleave', leave);
    window.addEventListener('blur', leave);
  }

  /* ---------- boot ---------- */

  async function boot() {
    bindHoverTracking();
    [settings, state] = await Promise.all([window.sysmon.settings(), window.sysmon.snapshot()]);
    customMachineOrder = Array.isArray(settings.machineOrder) ? settings.machineOrder.slice() : [];
    syncServerMachineOrder(state);
    window.sysmon.onUpdate(s => {
      syncServerMachineOrder(s);
      const accountSignature = v => JSON.stringify([v.accounts.map(a => [a.id, a.label, a.host, a.hosts, a.status === 'auth']), !!v.usage]);
      const rebuild = layout === 'accounts'
        ? accountSignature(state) !== accountSignature(s)
        : MACHINE_LAYOUTS.includes(layout) && renderedMachineSignature !== machineSignature(s);
      state = s;
      if (rebuild) {
        if (draggingId) pendingRebuild = true;
        else applyLayout(layout);
      } else {
        patch();
      }
      f(board, 'serverSettings')?.syncServers().catch(() => {});
    });
    lastFlipAt = Date.now();
    applyLayout(settings.layout);
    setInterval(tick, 1000);
    setInterval(checkAutoFlip, 250);
  }
  boot();
})();
