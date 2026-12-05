const state = {
  config: null,
  status: null,
  meta: null,
  nodes: [],
  orders: [],
  waGroups: [],
  selectedCurrenciesInModal: new Set()
};

const $ = (id) => document.getElementById(id);

function toast(message, isError = false) {
  const stack = $('toast-stack');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// Theme toggle (dark default matching Mostro App)
function initTheme() {
  const saved = localStorage.getItem('mostrifier-theme') || 'dark';
  applyTheme(saved);
  $('theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    localStorage.setItem('mostrifier-theme', next);
    applyTheme(next);
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  $('theme-toggle').textContent = theme === 'dark' ? '☀️ Light' : '🌙 Dark';
}

// Navigation
const TAB_TITLES = {
  overview: 'Overview',
  channels: 'Notification Channels',
  routes: 'Routes & Alerts',
  nodes: 'Mostro Nodes & Relays',
  summary: 'Daily Summary',
  settings: 'Settings & Maintenance'
};

function initNavigation() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${tab}`).classList.add('active');
      $('page-title').textContent = TAB_TITLES[tab] || tab;
      $('sidebar').classList.remove('open');

      if (tab === 'summary') refreshSummaryPreview();
      if (tab === 'nodes') loadNodes();
      if (tab === 'overview') loadOrders();
    });
  });

  $('mobile-menu-btn').addEventListener('click', () => {
    $('sidebar').classList.toggle('open');
  });
}

function formatCountdown(targetMs) {
  if (!targetMs) return '—';
  const diff = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}m ${s}s`;
}

function formatExpiry(expiresAt) {
  if (!expiresAt) return '—';
  const diffMs = expiresAt - Date.now();
  if (diffMs <= 0) return 'Expired';
  const mins = Math.floor(diffMs / 60000);
  const hrs = Math.floor(mins / 60);
  if (hrs >= 24) return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
  if (hrs > 0) return `${hrs}h ${mins % 60}m`;
  return `${Math.max(1, mins)}m`;
}

function renderStatus() {
  const st = state.status;
  if (!st) return;

  if (st.version) {
    $('app-version').textContent = `⚡ v${st.version}`;
  }

  const connectedRelays = st.relays.filter((r) => r.connected).length;
  const relayDot = connectedRelays > 0 ? 'ok' : 'err';
  $('relay-pill').innerHTML = `<span class="status-dot ${relayDot}"></span> Relays: ${connectedRelays}/${st.relays.length}`;

  const botPill = $('bot-status-pill');
  const toggleBtn = $('bot-toggle-btn');
  if (st.botEnabled) {
    botPill.className = 'chip chip-lime';
    botPill.innerHTML = `<span class="status-dot ok"></span> Active`;
    toggleBtn.textContent = '⏸ Pause Bot';
    toggleBtn.className = 'btn btn-secondary btn-sm';
  } else {
    botPill.className = 'chip chip-yellow';
    botPill.innerHTML = `<span class="status-dot warn"></span> Paused`;
    toggleBtn.textContent = '▶ Start Bot';
    toggleBtn.className = 'btn btn-primary btn-sm';
  }

  $('stat-pending').textContent = st.counts.pendingOrders;
  $('stat-24h').textContent = st.counts.offers24h;
  $('stat-nodes').textContent = st.counts.discoveredNodes;
  $('stat-routes').textContent = st.counts.activeRoutes;
  $('stat-reconcile').textContent = st.isReconciling
    ? 'Reconciling now...'
    : `Next reconcile: ${formatCountdown(st.nextReconcileTime)}`;

  $('nav-orders-count').textContent = st.counts.pendingOrders;
  $('nav-nodes-count').textContent = st.counts.discoveredNodes;
  $('nav-routes-count').textContent = st.counts.activeRoutes;
  const retryDeletionsBtn = $('retry-deletions-btn');
  retryDeletionsBtn.disabled = !st.counts.failedDeletions;
  retryDeletionsBtn.textContent = st.counts.failedDeletions
    ? `Retry Failed Deletions (${st.counts.failedDeletions})`
    : 'Retry Failed Deletions';

  const connectedChannels = st.channels.filter((c) => c.state === 'connected').length;
  $('nav-channels-count').textContent = `${connectedChannels}/${st.channels.length}`;

  renderChannelCards(st.channels);
  renderRelayStatuses(st.relays);
}

function channelChipClass(channelState) {
  if (channelState === 'connected') return 'chip chip-lime';
  if (channelState === 'qr_required' || channelState === 'connecting' || channelState === 'disconnected') {
    return 'chip chip-yellow';
  }
  if (channelState === 'error') return 'chip chip-red';
  return 'chip';
}

function renderChannelCards(channels) {
  const wa = channels.find((c) => c.id === 'whatsapp');
  if (wa) {
    const chip = $('wa-state-chip');
    chip.className = channelChipClass(wa.state);
    chip.textContent = wa.state.replace('_', ' ');

    if (wa.accountInfo?.id) {
      $('wa-account-info').textContent = `Connected device: +${wa.accountInfo.id}${wa.accountInfo.name ? ` (${wa.accountInfo.name})` : ''}`;
    } else {
      $('wa-account-info').textContent = wa.detail || '';
    }

    if (wa.qrDataUrl && wa.state === 'qr_required') {
      $('wa-qr-img').src = wa.qrDataUrl;
      $('wa-qr-box').style.display = 'flex';
    } else {
      $('wa-qr-box').style.display = 'none';
    }
  }

  const tg = channels.find((c) => c.id === 'telegram');
  if (tg) {
    const chip = $('tg-state-chip');
    chip.className = channelChipClass(tg.state);
    chip.textContent = tg.state;
    $('tg-account-info').textContent = tg.accountInfo?.username
      ? `Connected bot: ${tg.accountInfo.username}`
      : tg.detail || '';
  }
}

function renderRelayStatuses(relays) {
  const container = $('relays-status-list');
  if (!relays || relays.length === 0) {
    container.innerHTML = '<div class="empty-state">No relays configured</div>';
    return;
  }
  container.innerHTML = relays
    .map(
      (r) => `
      <div class="item-card">
        <div class="item-main">
          <div class="item-title mono">
            <span class="status-dot ${r.connected ? 'ok' : 'err'}"></span>
            ${escapeHtml(r.url)}
          </div>
          <div class="item-meta">
            <span>Source: ${escapeHtml(r.source)}</span>
            ${r.lastError ? `<span style="color: var(--sell)">${escapeHtml(r.lastError)}</span>` : ''}
          </div>
        </div>
        <span class="chip ${r.connected ? 'chip-lime' : 'chip-red'}">${r.connected ? 'Connected' : 'Disconnected'}</span>
      </div>`
    )
    .join('');
}

function renderConfig() {
  const cfg = state.config;
  if (!cfg) return;

  $('wa-enabled').checked = Boolean(cfg.channels.whatsapp.enabled);
  $('tg-enabled').checked = Boolean(cfg.channels.telegram.enabled);
  $('tg-token-hint').textContent = cfg.channels.telegram.hasBotToken
    ? 'A bot token is saved. Leave the field empty to keep it.'
    : 'Create a bot with @BotFather and paste its token here.';

  $('node-monitor-mode').value = cfg.nodeMonitorMode || 'all';
  $('stat-monitor-mode').textContent =
    cfg.nodeMonitorMode === 'selected'
      ? `Pinned ${cfg.selectedNodes.length} node(s)`
      : 'Monitoring all discovered nodes';

  $('relays-textarea').value = (cfg.relays || []).join('\n');
  $('allow-local-relays').checked = Boolean(cfg.allowLocalRelays);

  $('set-reconcile').value = cfg.reconcileIntervalMinutes || 5;
  $('set-link-template').value = cfg.orderLinkTemplate || '';

  // Daily summary
  const ds = cfg.dailySummary;
  $('ds-enabled').checked = Boolean(ds.enabled);
  $('ds-time').value = ds.time || '09:00';
  $('ds-timezone').value = ds.timezone || 'UTC';
  $('ds-max-currencies').value = ds.maxCurrencies || 3;
  $('ds-sec-price').checked = Boolean(ds.sections.btcPrice);
  $('ds-sec-move').checked = Boolean(ds.sections.priceMovement);
  $('ds-sec-offers').checked = Boolean(ds.sections.offerStats);
  $('ds-sec-premium').checked = Boolean(ds.sections.premiumAnalysis);
  $('ds-sec-health').checked = Boolean(ds.sections.nodeHealth);
  $('ds-closing-mode').value = ds.closingMode || 'none';
  $('ds-closing-msg').value = ds.closingMessage || '';
  $('ds-random-msgs').value =
    ds.randomMessages && ds.randomMessages.length > 0
      ? ds.randomMessages.join('\n')
      : (state.meta?.defaultClosingMessages || []).join('\n');
  toggleClosingFields();

  renderRoutes();
}

function toggleClosingFields() {
  const mode = $('ds-closing-mode').value;
  $('ds-fixed-group').style.display = mode === 'fixed' ? 'flex' : 'none';
  $('ds-random-group').style.display = mode === 'random' ? 'flex' : 'none';
}

function renderRoutes() {
  const list = $('routes-list');
  const routes = state.config?.routes || [];
  if (routes.length === 0) {
    list.innerHTML =
      '<div class="empty-state">No routes configured yet. Click "+ Add Route" to send alerts to WhatsApp or Telegram.</div>';
    return;
  }

  list.innerHTML = routes
    .map((r) => {
      const targetDesc =
        r.channel === 'whatsapp'
          ? r.whatsappTarget?.kind === 'contact'
            ? `Contact: ${r.whatsappTarget.countryCode || ''} ${r.whatsappTarget.phoneNumber || ''}`
            : `Group: ${r.whatsappTarget?.groupName || r.whatsappTarget?.groupJid || '—'}`
          : `Chat: ${r.telegramTarget?.chatId || '—'}`;
      const curDesc = r.currencies.length > 0 ? r.currencies.join(', ') : 'ALL currencies';
      return `
        <div class="item-card">
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(r.name)}</span>
              <span class="chip ${r.enabled ? 'chip-lime' : ''}">${r.enabled ? 'Enabled' : 'Disabled'}</span>
              <span class="chip">${r.channel === 'whatsapp' ? 'WhatsApp' : 'Telegram'}</span>
              <span class="chip">${r.language}</span>
            </div>
            <div class="item-meta">
              <span>${escapeHtml(targetDesc)}</span>
              <span>•</span>
              <span>${escapeHtml(curDesc)}</span>
              <span>•</span>
              <span>Side: ${r.side.toUpperCase()}</span>
              ${r.deleteInactive ? '<span>• Auto-delete</span>' : ''}
            </div>
          </div>
          <div class="item-actions">
            <button class="btn btn-secondary btn-sm" data-action="test-route" data-id="${escapeHtml(r.id)}">Test</button>
            <button class="btn btn-secondary btn-sm" data-action="edit-route" data-id="${escapeHtml(r.id)}">Edit</button>
            <button class="btn btn-danger btn-sm" data-action="delete-route" data-id="${escapeHtml(r.id)}">Delete</button>
          </div>
        </div>`;
    })
    .join('');

  list.querySelectorAll('button[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const route = state.config.routes.find((x) => x.id === id);
      if (!route) return;
      if (btn.dataset.action === 'edit-route') {
        openRouteModal(route);
      } else if (btn.dataset.action === 'delete-route') {
        const nextRoutes = state.config.routes.filter((x) => x.id !== id);
        await saveConfigPatch({ routes: nextRoutes }, 'Route deleted');
      } else if (btn.dataset.action === 'test-route') {
        try {
          const res = await api('/api/routes/test', { method: 'POST', body: JSON.stringify(route) });
          toast(res.message);
        } catch (err) {
          toast(err.message, true);
        }
      }
    });
  });
}

function renderNodes() {
  const list = $('nodes-list');
  if (!state.nodes || state.nodes.length === 0) {
    list.innerHTML = '<div class="empty-state">No Mostro nodes discovered yet. Ensure relays are connected or pin a node npub above.</div>';
    return;
  }

  list.innerHTML = state.nodes
    .map((n) => {
      const feeStr = typeof n.fee === 'number' ? `Fee ${(n.fee * 100).toFixed(2)}%` : '';
      const currencies = n.fiatCurrencies?.length ? n.fiatCurrencies.slice(0, 8).join(', ') : 'All currencies';
      const healthChip = n.maintenanceMode
        ? '<span class="chip chip-yellow">Maintenance</span>'
        : n.healthStatus === 'unhealthy'
          ? '<span class="chip chip-red">Unhealthy</span>'
          : '<span class="chip chip-lime">Healthy</span>';

      return `
        <div class="item-card">
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(n.name || 'Unnamed Mostro Node')}</span>
              ${healthChip}
              ${n.version ? `<span class="chip">v${escapeHtml(n.version)}</span>` : ''}
              ${n.escrowMode ? `<span class="chip">${escapeHtml(n.escrowMode)}</span>` : ''}
            </div>
            <div class="item-meta">
              <span class="mono">${escapeHtml(n.npub.slice(0, 22))}…</span>
              ${feeStr ? `<span>• ${feeStr}</span>` : ''}
              <span>• ${escapeHtml(currencies)}</span>
            </div>
          </div>
          <div class="item-actions">
            <button class="btn ${n.selected ? 'btn-primary' : 'btn-secondary'} btn-sm" data-toggle-node="${escapeHtml(n.pubkey)}">
              ${n.selected ? '✓ Selected' : 'Select'}
            </button>
          </div>
        </div>`;
    })
    .join('');

  list.querySelectorAll('button[data-toggle-node]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pubkey = btn.dataset.toggleNode;
      const cur = new Set(state.config.selectedNodes || []);
      if (cur.has(pubkey)) cur.delete(pubkey);
      else cur.add(pubkey);
      await saveConfigPatch({ selectedNodes: Array.from(cur) }, 'Node selection updated');
      await loadNodes();
    });
  });
}

function renderOrders() {
  const tbody = $('orders-tbody');
  if (!state.orders || state.orders.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No active pending orders right now.</td></tr>';
    return;
  }

  tbody.innerHTML = state.orders
    .slice(0, 40)
    .map((o) => {
      const amt =
        o.minAmount !== null && o.maxAmount !== null
          ? `${o.minAmount.toLocaleString()} - ${o.maxAmount.toLocaleString()} ${o.fiatCode}`
          : o.fiatAmount !== null
            ? `${o.fiatAmount.toLocaleString()} ${o.fiatCode}`
            : `${(o.satsAmount || 0).toLocaleString()} sats`;
      const prem = o.premium !== null ? `${o.premium > 0 ? '+' : ''}${o.premium}%` : '0%';
      return `
        <tr>
          <td class="${o.kind === 'buy' ? 'side-buy' : 'side-sell'}">${o.kind.toUpperCase()}</td>
          <td><strong>${escapeHtml(amt)}</strong></td>
          <td>${escapeHtml(prem)}</td>
          <td>${escapeHtml((o.paymentMethods || []).join(', ') || '—')}</td>
          <td>${escapeHtml(o.nodeName)}</td>
          <td>${escapeHtml(formatExpiry(o.expiresAt))}</td>
        </tr>`;
    })
    .join('');
}

function appendLog(entry) {
  const box = $('logs-console');
  const line = document.createElement('div');
  line.className = 'log-line';
  const lvlClass = entry.level === 'error' ? 'log-error' : entry.level === 'warn' ? 'log-warn' : '';
  const ts = entry.timestamp ? entry.timestamp.slice(11, 19) : '';
  line.innerHTML = `<span class="log-ts">${escapeHtml(ts)}</span><span class="log-scope">[${escapeHtml(entry.scope)}]</span><span class="${lvlClass}">${escapeHtml(entry.message)}</span>`;
  box.appendChild(line);
  while (box.children.length > 140) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

// Route Modal
async function openRouteModal(route = null) {
  $('route-modal-title').textContent = route ? 'Edit Notification Route' : 'Add Notification Route';
  $('rm-id').value = route?.id || `route-${Date.now()}`;
  $('rm-name').value = route?.name || '';
  $('rm-channel').value = route?.channel || 'whatsapp';
  $('rm-side').value = route?.side || 'all';
  $('rm-lang').value = route?.language || 'EN';
  $('rm-link-override').value = route?.orderLinkTemplate || '';
  $('rm-delete-inactive').checked = route ? Boolean(route.deleteInactive) : true;
  $('rm-daily-summary').checked = route ? Boolean(route.dailySummary) : true;
  $('rm-enabled').checked = route ? Boolean(route.enabled) : true;

  // WhatsApp fields
  $('rm-wa-kind').value = route?.whatsappTarget?.kind || 'group';
  $('rm-wa-group-name').value = route?.whatsappTarget?.groupName || route?.whatsappTarget?.groupJid || '';
  $('rm-wa-cc').value = route?.whatsappTarget?.countryCode || '+1';
  $('rm-wa-phone').value = route?.whatsappTarget?.phoneNumber || '';

  // Telegram fields
  $('rm-tg-chat').value = route?.telegramTarget?.chatId || '';

  // Currencies picker
  state.selectedCurrenciesInModal = new Set(route?.currencies || []);
  renderCurrencyPicker();
  toggleRouteModalFields();

  // Refresh WhatsApp groups if connected
  try {
    state.waGroups = await api('/api/channels/whatsapp/groups');
    const sel = $('rm-wa-group-select');
    sel.innerHTML =
      '<option value="">-- Select a WhatsApp group --</option>' +
      state.waGroups
        .map((g) => `<option value="${escapeHtml(g.jid)}" data-name="${escapeHtml(g.name)}">${escapeHtml(g.name)} (${g.participantsCount})</option>`)
        .join('');
    if (route?.whatsappTarget?.groupJid) {
      sel.value = route.whatsappTarget.groupJid;
    }
  } catch {
    // ignore if WA not connected
  }

  $('route-modal').classList.add('open');
}

function renderCurrencyPicker() {
  const picker = $('rm-currencies');
  const currencies = state.meta?.currencies || ['USD', 'EUR', 'GBP', 'ARS', 'VES', 'USDT'];
  picker.innerHTML = currencies
    .map(
      (c) =>
        `<span class="pill-option ${state.selectedCurrenciesInModal.has(c) ? 'selected' : ''}" data-cur="${c}">${c}</span>`
    )
    .join('');

  picker.querySelectorAll('.pill-option').forEach((el) => {
    el.addEventListener('click', () => {
      const c = el.dataset.cur;
      if (state.selectedCurrenciesInModal.has(c)) {
        state.selectedCurrenciesInModal.delete(c);
        el.classList.remove('selected');
      } else {
        state.selectedCurrenciesInModal.add(c);
        el.classList.add('selected');
      }
    });
  });
}

function toggleRouteModalFields() {
  const ch = $('rm-channel').value;
  $('rm-wa-section').style.display = ch === 'whatsapp' ? 'flex' : 'none';
  $('rm-tg-section').style.display = ch === 'telegram' ? 'block' : 'none';

  const waKind = $('rm-wa-kind').value;
  $('rm-wa-group-fields').style.display = waKind === 'group' ? 'grid' : 'none';
  $('rm-wa-contact-fields').style.display = waKind === 'contact' ? 'grid' : 'none';
}

function buildRouteFromModal() {
  const channel = $('rm-channel').value;
  const route = {
    id: $('rm-id').value || `route-${Date.now()}`,
    name: $('rm-name').value.trim(),
    enabled: $('rm-enabled').checked,
    channel,
    currencies: Array.from(state.selectedCurrenciesInModal),
    nodes: [],
    side: $('rm-side').value,
    language: $('rm-lang').value,
    deleteInactive: $('rm-delete-inactive').checked,
    dailySummary: $('rm-daily-summary').checked,
    orderLinkTemplate: $('rm-link-override').value.trim() || undefined
  };

  if (!route.name) throw new Error('Route name is required');

  if (channel === 'whatsapp') {
    const kind = $('rm-wa-kind').value;
    if (kind === 'group') {
      const sel = $('rm-wa-group-select');
      const selectedJid = sel.value;
      const selectedName = sel.selectedOptions[0]?.dataset?.name || '';
      const manual = $('rm-wa-group-name').value.trim();
      const groupJid = selectedJid || (manual.endsWith('@g.us') ? manual : undefined);
      const groupName = manual && !manual.endsWith('@g.us') ? manual : selectedName || undefined;
      if (!groupJid && !groupName) throw new Error('Select a WhatsApp group or enter its name');
      route.whatsappTarget = { kind: 'group', groupJid, groupName };
    } else {
      const phoneNumber = $('rm-wa-phone').value.replace(/\D/g, '');
      if (phoneNumber.length < 6) throw new Error('Enter a valid phone number (at least 6 digits)');
      route.whatsappTarget = {
        kind: 'contact',
        countryCode: $('rm-wa-cc').value,
        phoneNumber
      };
    }
  } else {
    const chatId = $('rm-tg-chat').value.trim();
    if (!chatId) throw new Error('Telegram channel or chat ID is required');
    route.telegramTarget = { chatId };
  }

  return route;
}

async function saveConfigPatch(patch, successMsg = 'Settings saved') {
  try {
    const res = await api('/api/config', { method: 'PATCH', body: JSON.stringify(patch) });
    state.config = res.config;
    renderConfig();
    await loadStatus();
    toast(successMsg);
  } catch (err) {
    toast(err.message, true);
  }
}

async function refreshSummaryPreview() {
  try {
    const summaryDraft = readDailySummaryForm();
    const lang = $('ds-preview-lang').value;
    const res = await api('/api/summary/preview', {
      method: 'POST',
      body: JSON.stringify({ dailySummary: summaryDraft, language: lang })
    });
    $('ds-preview-box').textContent = res.whatsappText;
  } catch (err) {
    $('ds-preview-box').textContent = `Preview error: ${err.message}`;
  }
}

function readDailySummaryForm() {
  return {
    enabled: $('ds-enabled').checked,
    time: $('ds-time').value || '09:00',
    timezone: $('ds-timezone').value || 'UTC',
    maxCurrencies: Math.min(10, Math.max(1, parseInt($('ds-max-currencies').value, 10) || 3)),
    sections: {
      btcPrice: $('ds-sec-price').checked,
      priceMovement: $('ds-sec-move').checked,
      offerStats: $('ds-sec-offers').checked,
      offerCount: $('ds-sec-offers').checked,
      premiumAnalysis: $('ds-sec-premium').checked,
      nodeHealth: $('ds-sec-health').checked
    },
    closingMode: $('ds-closing-mode').value,
    closingMessage: $('ds-closing-msg').value.trim(),
    randomMessages: $('ds-random-msgs')
      .value.split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  };
}

// Loaders
async function loadStatus() {
  state.status = await api('/api/status');
  renderStatus();
}

async function loadNodes() {
  state.nodes = await api('/api/nodes');
  renderNodes();
}

async function loadOrders() {
  state.orders = await api('/api/orders');
  renderOrders();
}

function initSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('channel', (ev) => {
    const updated = JSON.parse(ev.data);
    if (!state.status) return;
    state.status.channels = state.status.channels.map((c) => (c.id === updated.id ? updated : c));
    renderStatus();
  });
  es.addEventListener('qr', (ev) => {
    const { channel, qrDataUrl } = JSON.parse(ev.data);
    if (channel === 'whatsapp' && qrDataUrl) {
      $('wa-qr-img').src = qrDataUrl;
      $('wa-qr-box').style.display = 'flex';
    }
  });
  es.addEventListener('relays', (ev) => {
    const relays = JSON.parse(ev.data);
    if (state.status) {
      state.status.relays = relays;
      renderStatus();
    }
  });
  es.addEventListener('log', (ev) => {
    appendLog(JSON.parse(ev.data));
  });
}

function bindEvents() {
  $('bot-toggle-btn').addEventListener('click', async () => {
    const next = !state.status?.botEnabled;
    try {
      await api('/api/bot/toggle', { method: 'POST', body: JSON.stringify({ enabled: next }) });
      await loadStatus();
      toast(next ? 'Bot started — listening for Mostro orders' : 'Bot paused');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('reconcile-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/reconcile', { method: 'POST' });
      toast(res.message);
      await Promise.all([loadStatus(), loadOrders()]);
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Channels
  $('save-wa-btn').addEventListener('click', () => {
    saveConfigPatch(
      { channels: { whatsapp: { enabled: $('wa-enabled').checked } } },
      'WhatsApp settings saved'
    );
  });

  $('wa-logout-btn').addEventListener('click', async () => {
    if (!confirm('Disconnect WhatsApp session and generate a new QR code?')) return;
    try {
      const res = await api('/api/channels/whatsapp/logout', { method: 'POST' });
      toast(res.message);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('save-tg-btn').addEventListener('click', () => {
    const token = $('tg-token').value.trim();
    const tgPatch = { enabled: $('tg-enabled').checked };
    if (token) tgPatch.botToken = token;
    $('tg-token').value = '';
    saveConfigPatch({ channels: { telegram: tgPatch } }, 'Telegram settings saved');
  });

  // Routes modal
  $('add-route-btn').addEventListener('click', () => openRouteModal(null));
  $('close-route-modal').addEventListener('click', () => $('route-modal').classList.remove('open'));
  $('route-modal').addEventListener('click', (e) => {
    if (e.target === $('route-modal')) $('route-modal').classList.remove('open');
  });
  $('rm-channel').addEventListener('change', toggleRouteModalFields);
  $('rm-wa-kind').addEventListener('change', toggleRouteModalFields);
  $('rm-wa-group-select').addEventListener('change', () => {
    const sel = $('rm-wa-group-select');
    const name = sel.selectedOptions[0]?.dataset?.name;
    if (name) $('rm-wa-group-name').value = name;
  });

  $('rm-test-btn').addEventListener('click', async () => {
    try {
      const route = buildRouteFromModal();
      const res = await api('/api/routes/test', { method: 'POST', body: JSON.stringify(route) });
      toast(res.message);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('rm-save-btn').addEventListener('click', async () => {
    try {
      const route = buildRouteFromModal();
      const existing = state.config.routes || [];
      const idx = existing.findIndex((r) => r.id === route.id);
      const nextRoutes = idx >= 0 ? existing.map((r, i) => (i === idx ? route : r)) : [...existing, route];
      await saveConfigPatch({ routes: nextRoutes }, 'Route saved');
      $('route-modal').classList.remove('open');
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Nodes & Relays
  $('save-node-mode-btn').addEventListener('click', () => {
    saveConfigPatch({ nodeMonitorMode: $('node-monitor-mode').value }, 'Node monitoring mode updated');
  });

  $('add-node-btn').addEventListener('click', async () => {
    const pubkeyOrNpub = $('custom-node-npub').value.trim();
    const name = $('custom-node-name').value.trim();
    if (!pubkeyOrNpub) return toast('Enter an npub or hex pubkey', true);
    try {
      await api('/api/nodes', { method: 'POST', body: JSON.stringify({ pubkeyOrNpub, name }) });
      $('custom-node-npub').value = '';
      $('custom-node-name').value = '';
      state.config = await api('/api/config');
      renderConfig();
      await loadNodes();
      toast('Mostro node pinned');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('save-relays-btn').addEventListener('click', () => {
    const relays = $('relays-textarea')
      .value.split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    saveConfigPatch(
      { relays, allowLocalRelays: $('allow-local-relays').checked },
      'Relays updated and reconnecting'
    );
  });

  // Daily summary
  ['ds-sec-price', 'ds-sec-move', 'ds-sec-offers', 'ds-sec-premium', 'ds-sec-health', 'ds-closing-mode', 'ds-preview-lang', 'ds-max-currencies'].forEach((id) => {
    $(id).addEventListener('change', () => {
      if (id === 'ds-closing-mode') toggleClosingFields();
      refreshSummaryPreview();
    });
  });
  $('ds-closing-msg').addEventListener('input', refreshSummaryPreview);

  $('save-summary-btn').addEventListener('click', () => {
    saveConfigPatch({ dailySummary: readDailySummaryForm() }, 'Daily summary settings saved');
  });

  $('test-summary-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/summary/test', { method: 'POST', body: JSON.stringify({}) });
      toast(res.message);
    } catch (err) {
      toast(err.message, true);
    }
  });

  // General & Maintenance
  $('save-general-btn').addEventListener('click', () => {
    const reconcileIntervalMinutes = Math.max(1, parseInt($('set-reconcile').value, 10) || 5);
    const orderLinkTemplate = $('set-link-template').value.trim();
    saveConfigPatch({ reconcileIntervalMinutes, orderLinkTemplate }, 'General settings saved');
  });

  $('clear-orders-btn').addEventListener('click', async () => {
    if (!confirm('Clear all tracked order history? Existing active orders may be re-notified on next sync.')) return;
    try {
      const res = await api('/api/maintenance/clear-orders', { method: 'POST' });
      toast(res.message);
      await Promise.all([loadStatus(), loadOrders()]);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('reset-stats-btn').addEventListener('click', async () => {
    if (!confirm('Reset all 24h order and node health statistics?')) return;
    try {
      const res = await api('/api/maintenance/reset-stats', { method: 'POST' });
      toast(res.message);
      await loadStatus();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('retry-deletions-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/maintenance/retry-deletions', { method: 'POST' });
      toast(res.message);
      await loadStatus();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function bootstrap() {
  initTheme();
  initNavigation();
  bindEvents();

  try {
    const [meta, config, status, logs] = await Promise.all([
      api('/api/meta'),
      api('/api/config'),
      api('/api/status'),
      api('/api/logs')
    ]);
    state.meta = meta;
    state.config = config;
    state.status = status;

    // Populate dropdowns
    $('ds-timezone').innerHTML = meta.timezones
      .map((t) => `<option value="${escapeHtml(t.value)}">${escapeHtml(t.label)}</option>`)
      .join('');
    $('rm-wa-cc').innerHTML = meta.countries
      .map((c) => `<option value="${escapeHtml(c.dialCode)}">${c.flag} ${escapeHtml(c.name)} (${escapeHtml(c.dialCode)})</option>`)
      .join('');

    renderConfig();
    renderStatus();
    logs.forEach(appendLog);
    await Promise.all([loadOrders(), loadNodes()]);
    initSSE();

    setInterval(() => {
      loadStatus().catch(() => {});
      loadOrders().catch(() => {});
    }, 15000);
  } catch (err) {
    toast(`Initialization error: ${err.message}`, true);
  }
}

bootstrap();
