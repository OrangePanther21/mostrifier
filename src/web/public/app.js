const state = {
  config: null,
  status: null,
  meta: null,
  nodes: [],
  orders: [],
  waGroups: [],
  signalGroups: [],
  selectedCurrenciesInModal: new Set(),
  appInitialized: false,
  sse: null,
  pollTimer: null,
  authSetupRequired: false,
  canChangePassword: false,
  activeSummarySubtab: 'daily',
  lastPeriodicPreviewDataUrl: null,
  lastPeriodicPeriodKey: 'report',
  periodicPreviewTimer: null,
  activeTab: 'overview',
  statsData: null,
  statsRange: '7d',
  statsFrom: '',
  statsTo: '',
  statsNode: 'monitored',
  statsSide: 'all',
  statsCurrencies: new Set(),
  statsPriceCurrency: 'USD',
  statsTimezone: '',
  statsChartMetric: 'volume',
  statsShowBtcPrice: true,
  statsHeatmapMode: 'trades',
  statsCurrencySort: { key: 'volumeSats', dir: 'desc' },
  statsRefreshTimer: null,
  statsPollTimer: null,
  statsAbortController: null,
  statsRequestId: 0,
  statsInFlight: false,
  statsPendingSilentRefresh: false,
  sseConnectedOnce: false
};

const $ = (id) => document.getElementById(id);

function evaluatePassword(password) {
  const checks = {
    length: password.length >= 12,
    letter: /[A-Za-z]/.test(password),
    number: /\d/.test(password),
    special: /[^A-Za-z0-9]/.test(password)
  };
  const valid = checks.length && checks.letter && checks.number && checks.special;

  if (!password) {
    return { checks, valid: false, percent: 0, level: '', label: 'Enter a password' };
  }

  let score = 0;
  if (password.length >= 8) score += 1;
  if (checks.length) score += 2;
  if (password.length >= 16) score += 1;
  if (checks.letter) score += 1;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score += 1;
  if (checks.number) score += 1;
  if (checks.special) score += 1;

  if (!valid && score <= 3) {
    return { checks, valid, percent: 25, level: 'weak', label: 'Weak' };
  }
  if (!valid || score <= 5) {
    return { checks, valid, percent: 55, level: 'fair', label: 'Fair' };
  }
  if (score <= 7) {
    return { checks, valid, percent: 80, level: 'good', label: 'Good' };
  }
  return { checks, valid, percent: 100, level: 'strong', label: 'Strong' };
}

function updatePasswordStrengthUI(prefix, password, confirmValue) {
  const result = evaluatePassword(password);
  const labelEl = $(`${prefix}-strength-label`);
  const fillEl = $(`${prefix}-strength-fill`);
  const checksEl = $(`${prefix}-strength-checks`);
  const matchEl = $(`${prefix}-match-hint`);

  if (labelEl) {
    labelEl.textContent = password ? result.label : (prefix === 'set' ? 'Enter a new password' : 'Enter a password');
    if (result.level) labelEl.dataset.level = result.level;
    else delete labelEl.dataset.level;
  }
  if (fillEl) {
    fillEl.style.width = `${result.percent}%`;
    if (result.level) fillEl.dataset.level = result.level;
    else delete fillEl.dataset.level;
  }
  if (checksEl) {
    checksEl.querySelectorAll('li[data-check]').forEach((item) => {
      item.classList.toggle('met', Boolean(result.checks[item.dataset.check]));
    });
  }
  if (matchEl) {
    if (!confirmValue) {
      matchEl.textContent = '';
      matchEl.className = 'form-hint';
    } else if (password === confirmValue) {
      matchEl.textContent = 'Passwords match';
      matchEl.className = 'form-hint match-ok';
    } else {
      matchEl.textContent = 'Passwords do not match';
      matchEl.className = 'form-hint match-err';
    }
  }
  return result;
}

function renderPasswordSettingsCard() {
  const form = $('change-password-form');
  const notice = $('password-env-notice');
  const chip = $('password-source-chip');
  if (!form || !notice || !chip) return;

  if (state.canChangePassword) {
    form.hidden = false;
    notice.hidden = true;
    chip.textContent = 'Managed in app';
    chip.className = 'chip chip-lime';
  } else {
    form.hidden = true;
    notice.hidden = false;
    chip.textContent = 'Managed by environment';
    chip.className = 'chip';
  }
}

function toast(message, isError = false) {
  const stack = $('toast-stack');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function stopLiveUpdates() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.statsRefreshTimer) {
    clearTimeout(state.statsRefreshTimer);
    state.statsRefreshTimer = null;
  }
  if (state.statsPollTimer) {
    clearInterval(state.statsPollTimer);
    state.statsPollTimer = null;
  }
  if (state.statsAbortController) {
    state.statsAbortController.abort();
    state.statsAbortController = null;
  }
  state.statsInFlight = false;
  state.statsPendingSilentRefresh = false;
  state.sseConnectedOnce = false;
}

function showAuthGate(errorMessage = '', setupRequired = state.authSetupRequired) {
  stopLiveUpdates();
  state.authSetupRequired = Boolean(setupRequired);
  $('app-shell').hidden = true;
  $('auth-gate').hidden = false;

  const isSetup = state.authSetupRequired;
  $('auth-setup-banner').hidden = !isSetup;
  $('auth-setup-fields').hidden = !isSetup;
  $('auth-password-label').textContent = isSetup ? 'Create Password' : 'Password';
  $('auth-copy').textContent = isSetup
    ? 'Set a strong password to protect your Mostrifier dashboard. You can change it later in Settings.'
    : 'Enter your password to unlock Mostrifier.';
  $('auth-submit-btn').textContent = isSetup ? 'Create Password & Continue' : 'Unlock Mostrifier';

  const input = $('auth-password-input');
  const confirmInput = $('auth-password-confirm');
  if (input) {
    input.value = '';
    input.type = 'password';
    input.autocomplete = isSetup ? 'new-password' : 'current-password';
    input.placeholder = isSetup ? 'At least 12 characters' : 'Enter your password';
    $('auth-reveal-btn').textContent = 'Show';
    $('auth-reveal-btn').setAttribute('aria-label', 'Show password');
  }
  if (confirmInput) {
    confirmInput.value = '';
    confirmInput.type = 'password';
    confirmInput.required = isSetup;
    $('auth-confirm-reveal-btn').textContent = 'Show';
    $('auth-confirm-reveal-btn').setAttribute('aria-label', 'Show confirmation password');
  }
  updatePasswordStrengthUI('auth', '', '');

  const errEl = $('auth-error');
  if (errorMessage) {
    errEl.textContent = errorMessage;
    errEl.hidden = false;
  } else {
    errEl.textContent = '';
    errEl.hidden = true;
  }

  if (input) input.focus();
}

function showAppShell() {
  $('auth-gate').hidden = true;
  $('app-shell').hidden = false;
  renderPasswordSettingsCard();
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    showAuthGate('Your session expired. Sign in again.', false);
    throw new Error(data.error || 'Authentication required');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// Theme toggle (dark default matching Mostro App)
function initTheme() {
  const saved = localStorage.getItem('mostrifier-theme') || 'dark';
  applyTheme(saved);
  const toggleTheme = () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    localStorage.setItem('mostrifier-theme', next);
    applyTheme(next);
  };
  $('theme-toggle').addEventListener('click', toggleTheme);
  $('auth-theme-toggle').addEventListener('click', toggleTheme);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const label = theme === 'dark' ? '☀️ Light' : '🌙 Dark';
  $('theme-toggle').textContent = label;
  $('auth-theme-toggle').textContent = label;
  if (state.statsData && state.activeTab === 'stats') {
    renderStatsCharts();
  }
}

// Navigation
const TAB_TITLES = {
  overview: 'Overview',
  channels: 'Notification Channels',
  routes: 'Routes & Alerts',
  nodes: 'Mostro Nodes & Relays',
  stats: 'Statistics',
  summary: 'Summaries',
  settings: 'Settings & Maintenance'
};

function initNavigation() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${tab}`).classList.add('active');
      $('page-title').textContent = TAB_TITLES[tab] || tab;
      $('sidebar').classList.remove('open');

      if (tab === 'stats') loadStatsDashboard();
      if (tab === 'summary') {
        if (state.activeSummarySubtab === 'periodic') refreshPeriodicPreview();
        else refreshSummaryPreview();
      }
      if (tab === 'nodes') loadNodes();
      if (tab === 'overview') loadOrders();
    });
  });

  document.querySelectorAll('[data-summary-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sub = btn.dataset.summarySubtab;
      state.activeSummarySubtab = sub;
      document.querySelectorAll('[data-summary-subtab]').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.subtab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`summary-subtab-${sub}`).classList.add('active');
      if (sub === 'periodic') refreshPeriodicPreview();
      else refreshSummaryPreview();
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

    const waLogoutBtn = $('wa-logout-btn');
    if (waLogoutBtn) {
      const showWaUnlink =
        wa.state === 'connected' ||
        Boolean(wa.accountInfo?.id) ||
        Boolean(wa.hasSavedSession) ||
        (wa.enabled && (wa.state === 'disconnected' || wa.state === 'error'));
      waLogoutBtn.style.display = showWaUnlink ? '' : 'none';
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

  const sig = channels.find((c) => c.id === 'signal');
  if (sig) {
    const chip = $('sig-state-chip');
    chip.className = channelChipClass(sig.state);
    chip.textContent = sig.state.replace('_', ' ');

    if (sig.accountInfo?.id) {
      $('sig-account-info').textContent = `Connected Signal account: ${sig.accountInfo.id}`;
    } else {
      $('sig-account-info').textContent = sig.detail || '';
    }

    if (sig.qrDataUrl && sig.state === 'qr_required') {
      $('sig-qr-img').src = sig.qrDataUrl;
      $('sig-qr-box').style.display = 'flex';
    } else {
      $('sig-qr-box').style.display = 'none';
    }

    const sigConnected = sig.state === 'connected';
    const sigLinkBtn = $('sig-link-qr-btn');
    if (sigLinkBtn) {
      sigLinkBtn.style.display = sigConnected ? 'none' : '';
    }
    const sigUnlinkHint = $('sig-unlink-hint');
    if (sigUnlinkHint) {
      sigUnlinkHint.style.display = sigConnected ? 'block' : 'none';
    }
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
  if (cfg.channels.signal) {
    $('sig-enabled').checked = Boolean(cfg.channels.signal.enabled);
    $('sig-api-url').value = cfg.channels.signal.apiUrl || 'http://signal-api:8080';
    $('sig-phone').value = cfg.channels.signal.phoneNumber || '';
  }
  if (cfg.tor) {
    $('tor-enabled').checked = Boolean(cfg.tor.enabled);
    $('tor-proxy-url').value = cfg.tor.proxyUrl || 'socks5h://127.0.0.1:9050';
    $('tor-route-nostr').checked = cfg.tor.routeNostr !== false;
    $('tor-route-prices').checked = cfg.tor.routePrices !== false;
    $('tor-route-telegram').checked = cfg.tor.routeTelegram !== false;
    $('tor-route-whatsapp').checked = Boolean(cfg.tor.routeWhatsApp);
    const chip = $('tor-status-chip');
    if (chip) {
      if (cfg.tor.enabled) {
        chip.className = 'chip chip-lime';
        chip.textContent = 'Enabled';
      } else {
        chip.className = 'chip';
        chip.textContent = 'Disabled';
      }
    }
  }

  $('node-monitor-mode').value = cfg.nodeMonitorMode || 'selected';
  const noSelectedNodes = cfg.nodeMonitorMode === 'selected' && (!cfg.selectedNodes || cfg.selectedNodes.length === 0);
  $('stat-monitor-mode').textContent =
    cfg.nodeMonitorMode === 'selected'
      ? noSelectedNodes
        ? 'No nodes selected (monitoring paused)'
        : `Monitoring ${cfg.selectedNodes.length} selected node(s)`
      : 'Monitoring all discovered nodes';

  const overviewBanner = $('no-nodes-banner');
  if (overviewBanner) overviewBanner.hidden = !noSelectedNodes;
  const nodesBanner = $('nodes-selection-banner');
  if (nodesBanner) nodesBanner.hidden = !noSelectedNodes;

  $('relays-textarea').value = (cfg.relays || []).join('\n');
  $('allow-local-relays').checked = Boolean(cfg.allowLocalRelays);

  $('set-reconcile').value = cfg.reconcileIntervalMinutes || 5;
  $('set-link-template').value = cfg.orderLinkTemplate || '';

  // Link Shortener
  const ls = cfg.linkShortener || {
    mode: 'none',
    builtinBaseUrl: '',
    builtinTtlDays: 7,
    externalProvider: 'shlink',
    externalApiUrl: '',
    externalDomain: '',
    hasExternalApiKey: false,
    privacyWarningAccepted: false
  };
  $('ls-mode').value = ls.mode || 'none';
  $('ls-builtin-base-url').value = ls.builtinBaseUrl || '';
  $('ls-builtin-ttl').value = ls.builtinTtlDays || 7;
  $('ls-ext-provider').value = ls.externalProvider || 'shlink';
  $('ls-ext-api-url').value = ls.externalApiUrl || '';
  $('ls-ext-domain').value = ls.externalDomain || '';
  $('ls-ext-api-key').value = '';
  state.clearShortenerApiKey = false;
  updateShortenerKeyControls();
  $('ls-privacy-ack').checked = Boolean(ls.privacyWarningAccepted);
  toggleShortenerFields();
  const lsChip = $('shortener-status-chip');
  if (lsChip) {
    if (ls.mode === 'builtin') {
      lsChip.className = 'chip chip-lime';
      lsChip.textContent = 'Built-in (/o/:code)';
    } else if (ls.mode === 'external') {
      lsChip.className = 'chip chip-yellow';
      lsChip.textContent = `External (${ls.externalProvider})`;
    } else {
      lsChip.className = 'chip';
      lsChip.textContent = 'Disabled';
    }
  }

  // Daily summary
  const ds = cfg.dailySummary;
  $('ds-enabled').checked = Boolean(ds.enabled);
  $('ds-time').value = ds.time || '09:00';
  // A saved timezone outside the curated list must stay selectable; otherwise the
  // <select> falls back to its first option and the next save silently rewrites it.
  const tzSelect = $('ds-timezone');
  const savedTz = ds.timezone || 'UTC';
  if (!Array.from(tzSelect.options).some((o) => o.value === savedTz)) {
    const opt = document.createElement('option');
    opt.value = savedTz;
    opt.textContent = savedTz;
    tzSelect.appendChild(opt);
  }
  tzSelect.value = savedTz;
  $('ds-max-currencies').value = ds.maxCurrencies || 3;
  $('ds-sec-price').checked = Boolean(ds.sections.btcPrice);
  $('ds-sec-move').checked = Boolean(ds.sections.priceMovement);
  $('ds-sec-offers').checked = Boolean(ds.sections.offerStats);
  $('ds-sec-premium').checked = Boolean(ds.sections.premiumAnalysis);
  $('ds-premium-source').value = ds.premiumSource || 'completed_fallback';
  $('ds-sec-health').checked = Boolean(ds.sections.nodeHealth);
  $('ds-closing-mode').value = ds.closingMode || 'none';
  $('ds-closing-msg').value = ds.closingMessage || '';
  $('ds-random-msgs').value =
    ds.randomMessages && ds.randomMessages.length > 0
      ? ds.randomMessages.join('\n')
      : (state.meta?.defaultClosingMessages || []).join('\n');
  toggleClosingFields();
  togglePremiumSourceField();

  // Periodic summary
  const ps = cfg.periodicSummary || {};
  const psPeriods = ps.periods || {};
  const psBranding = ps.branding || {};
  const psMetrics = ps.metrics || {};
  $('ps-weekly').checked = Boolean(psPeriods.weekly);
  $('ps-monthly').checked = Boolean(psPeriods.monthly);
  $('ps-quarterly').checked = Boolean(psPeriods.quarterly);
  $('ps-time').value = ps.time || '10:00';
  const psTzSelect = $('ps-timezone');
  const psSavedTz = ps.timezone || ds.timezone || 'UTC';
  if (!Array.from(psTzSelect.options).some((o) => o.value === psSavedTz)) {
    const opt = document.createElement('option');
    opt.value = psSavedTz;
    opt.textContent = psSavedTz;
    psTzSelect.appendChild(opt);
  }
  psTzSelect.value = psSavedTz;
  $('ps-format').value = ps.format || 'infographic';
  $('ps-max-currencies').value = ps.maxCurrencies || 3;
  $('ps-node-scope').value = ps.nodeScope || 'route';
  populatePeriodicNodeSelect(ps.specificNode || '');
  $('ps-brand-title').value = psBranding.title || '';
  $('ps-brand-subtitle').value = psBranding.subtitle || '';
  $('ps-brand-footer').value = psBranding.footer !== undefined ? psBranding.footer : 'Powered by Mostrifier';
  $('ps-brand-theme').value = psBranding.theme === 'light' ? 'light' : 'dark';
  $('ps-icon-mode').value = psBranding.iconMode || 'auto';
  updatePeriodicIconControls(Boolean(ps.hasCustomIcon));

  $('ps-m-volume').checked = psMetrics.totalVolume !== false;
  $('ps-m-trades').checked = psMetrics.totalTrades !== false;
  $('ps-m-avg-size').checked = psMetrics.averageTradeAmount !== false;
  $('ps-m-med-size').checked = Boolean(psMetrics.medianTradeAmount);
  $('ps-m-per-day').checked = psMetrics.averageTradesPerDay !== false;
  $('ps-m-premium').checked = psMetrics.averagePremium !== false;
  $('ps-m-completion').checked = psMetrics.completionRate !== false;
  $('ps-m-fill').checked = Boolean(psMetrics.fillRate);
  $('ps-m-comparison').checked = psMetrics.periodComparison !== false;
  $('ps-m-chart').checked = psMetrics.volumeChart !== false;
  $('ps-m-split').checked = psMetrics.buySellSplit !== false;
  $('ps-m-health').checked = psMetrics.nodeHealth !== false;
  $('ps-m-alltime').checked = psMetrics.allTimeVolume !== false;

  $('ps-premium-stat').value = ps.premiumStat || 'median';
  $('ps-closing-mode').value = ps.closingMode || 'none';
  $('ps-closing-msg').value = ps.closingMessage || '';
  $('ps-random-msgs').value =
    ps.randomMessages && ps.randomMessages.length > 0
      ? ps.randomMessages.join('\n')
      : (state.meta?.defaultClosingMessages || []).join('\n');
  $('ps-skip-empty').checked = ps.skipEmptyPeriods !== false;
  $('ps-pin').checked = Boolean(ps.pinMessage);
  togglePeriodicFields();

  renderRoutes();
  updateSaveButtonsState();
}

function updateSaveButtonsState() {
  const cfg = state.config;
  if (!cfg) return;

  const setBtn = (id, dirty) => {
    const btn = $(id);
    if (btn) btn.disabled = !dirty;
  };

  // WhatsApp
  setBtn('save-wa-btn', $('wa-enabled').checked !== Boolean(cfg.channels.whatsapp.enabled));

  // Telegram
  const tgDirty =
    $('tg-enabled').checked !== Boolean(cfg.channels.telegram.enabled) ||
    $('tg-token').value.trim().length > 0;
  setBtn('save-tg-btn', tgDirty);

  // Signal
  const sigCfg = cfg.channels.signal || { enabled: false, apiUrl: 'http://signal-api:8080', phoneNumber: '' };
  const sigDirty =
    $('sig-enabled').checked !== Boolean(sigCfg.enabled) ||
    ($('sig-api-url').value.trim() || 'http://signal-api:8080') !== (sigCfg.apiUrl || 'http://signal-api:8080') ||
    $('sig-phone').value.trim() !== (sigCfg.phoneNumber || '');
  setBtn('save-sig-btn', sigDirty);

  // Node monitor mode
  setBtn('save-node-mode-btn', $('node-monitor-mode').value !== (cfg.nodeMonitorMode || 'selected'));

  // Relays
  const formRelays = $('relays-textarea')
    .value.split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const cfgRelays = (cfg.relays || []).map((s) => s.trim()).filter(Boolean);
  const relaysDirty =
    $('allow-local-relays').checked !== Boolean(cfg.allowLocalRelays) ||
    formRelays.length !== cfgRelays.length ||
    formRelays.some((r, i) => r !== cfgRelays[i]);
  setBtn('save-relays-btn', relaysDirty);

  // Daily summary
  const ds = cfg.dailySummary;
  const dsForm = readDailySummaryForm();
  const cfgRandomMsgs =
    ds.randomMessages && ds.randomMessages.length > 0
      ? ds.randomMessages
      : state.meta?.defaultClosingMessages || [];
  const dsDirty =
    dsForm.enabled !== Boolean(ds.enabled) ||
    dsForm.time !== (ds.time || '09:00') ||
    dsForm.timezone !== (ds.timezone || 'UTC') ||
    dsForm.maxCurrencies !== (ds.maxCurrencies || 3) ||
    dsForm.premiumSource !== (ds.premiumSource || 'completed_fallback') ||
    dsForm.sections.btcPrice !== Boolean(ds.sections.btcPrice) ||
    dsForm.sections.priceMovement !== Boolean(ds.sections.priceMovement) ||
    dsForm.sections.offerStats !== Boolean(ds.sections.offerStats) ||
    dsForm.sections.premiumAnalysis !== Boolean(ds.sections.premiumAnalysis) ||
    dsForm.sections.nodeHealth !== Boolean(ds.sections.nodeHealth) ||
    dsForm.closingMode !== (ds.closingMode || 'none') ||
    dsForm.closingMessage !== (ds.closingMessage || '').trim() ||
    dsForm.randomMessages.length !== cfgRandomMsgs.length ||
    dsForm.randomMessages.some((m, i) => m !== cfgRandomMsgs[i]);
  setBtn('save-summary-btn', dsDirty);

  // Periodic summary
  const ps = cfg.periodicSummary || {};
  const psForm = readPeriodicSummaryForm();
  const psCfgRandom =
    ps.randomMessages && ps.randomMessages.length > 0
      ? ps.randomMessages
      : state.meta?.defaultClosingMessages || [];
  const psDirty =
    psForm.periods.weekly !== Boolean(ps.periods?.weekly) ||
    psForm.periods.monthly !== Boolean(ps.periods?.monthly) ||
    psForm.periods.quarterly !== Boolean(ps.periods?.quarterly) ||
    psForm.time !== (ps.time || '10:00') ||
    psForm.timezone !== (ps.timezone || 'UTC') ||
    psForm.format !== (ps.format || 'infographic') ||
    psForm.nodeScope !== (ps.nodeScope || 'route') ||
    psForm.specificNode !== (ps.specificNode || '') ||
    psForm.maxCurrencies !== (ps.maxCurrencies || 3) ||
    psForm.skipEmptyPeriods !== (ps.skipEmptyPeriods !== false) ||
    psForm.pinMessage !== Boolean(ps.pinMessage) ||
    psForm.premiumStat !== (ps.premiumStat || 'median') ||
    psForm.branding.title !== (ps.branding?.title || '').trim() ||
    psForm.branding.subtitle !== (ps.branding?.subtitle || '').trim() ||
    psForm.branding.footer !== (ps.branding?.footer !== undefined ? ps.branding.footer : 'Powered by Mostrifier').trim() ||
    psForm.branding.theme !== (ps.branding?.theme === 'light' ? 'light' : 'dark') ||
    psForm.branding.iconMode !== (ps.branding?.iconMode || 'auto') ||
    Object.keys(psForm.metrics).some((k) => psForm.metrics[k] !== Boolean(ps.metrics?.[k])) ||
    psForm.closingMode !== (ps.closingMode || 'none') ||
    psForm.closingMessage !== (ps.closingMessage || '').trim() ||
    psForm.randomMessages.length !== psCfgRandom.length ||
    psForm.randomMessages.some((m, i) => m !== psCfgRandom[i]);
  setBtn('save-periodic-btn', psDirty);

  // General
  const genDirty =
    Math.max(1, parseInt($('set-reconcile').value, 10) || 5) !== (cfg.reconcileIntervalMinutes || 5) ||
    $('set-link-template').value.trim() !== (cfg.orderLinkTemplate || '');
  setBtn('save-general-btn', genDirty);

  // Link Shortener
  const lsCfg = cfg.linkShortener || {
    mode: 'none',
    builtinBaseUrl: '',
    builtinTtlDays: 7,
    externalProvider: 'shlink',
    externalApiUrl: '',
    externalDomain: '',
    privacyWarningAccepted: false
  };
  const lsForm = readLinkShortenerForm();
  const lsDirty =
    lsForm.mode !== (lsCfg.mode || 'none') ||
    lsForm.builtinBaseUrl !== (lsCfg.builtinBaseUrl || '') ||
    lsForm.builtinTtlDays !== (lsCfg.builtinTtlDays || 7) ||
    lsForm.externalProvider !== (lsCfg.externalProvider || 'shlink') ||
    lsForm.externalApiUrl !== (lsCfg.externalApiUrl || '') ||
    lsForm.externalDomain !== (lsCfg.externalDomain || '') ||
    Boolean(lsForm.externalApiKey) ||
    Boolean(lsForm.clearExternalApiKey) ||
    lsForm.privacyWarningAccepted !== Boolean(lsCfg.privacyWarningAccepted);
  setBtn('save-shortener-btn', lsDirty);
  const testShortenerBtn = $('test-shortener-btn');
  if (testShortenerBtn) {
    testShortenerBtn.disabled = lsForm.mode === 'none';
  }

  // Tor
  const torCfg = cfg.tor || {
    enabled: false,
    proxyUrl: 'socks5h://127.0.0.1:9050',
    routeNostr: true,
    routePrices: true,
    routeTelegram: true,
    routeWhatsApp: false
  };
  const torDirty =
    $('tor-enabled').checked !== Boolean(torCfg.enabled) ||
    ($('tor-proxy-url').value.trim() || 'socks5h://127.0.0.1:9050') !== (torCfg.proxyUrl || 'socks5h://127.0.0.1:9050') ||
    $('tor-route-nostr').checked !== (torCfg.routeNostr !== false) ||
    $('tor-route-prices').checked !== (torCfg.routePrices !== false) ||
    $('tor-route-telegram').checked !== (torCfg.routeTelegram !== false) ||
    $('tor-route-whatsapp').checked !== Boolean(torCfg.routeWhatsApp);
  setBtn('save-tor-btn', torDirty);
}

function toggleClosingFields() {
  const mode = $('ds-closing-mode').value;
  $('ds-fixed-group').style.display = mode === 'fixed' ? 'flex' : 'none';
  $('ds-random-group').style.display = mode === 'random' ? 'flex' : 'none';
}

function togglePremiumSourceField() {
  const group = $('ds-premium-source-group');
  if (group) {
    group.style.display = $('ds-sec-premium').checked ? 'flex' : 'none';
  }
}

function toggleShortenerFields() {
  const mode = $('ls-mode').value;
  $('ls-builtin-fields').style.display = mode === 'builtin' ? 'flex' : 'none';
  $('ls-external-fields').style.display = mode === 'external' ? 'flex' : 'none';

  const provider = $('ls-ext-provider').value;
  const isIsgd = provider === 'isgd';
  $('ls-ext-api-url-group').style.display = isIsgd ? 'none' : 'flex';
  $('ls-ext-auth-grid').style.display = isIsgd ? 'none' : 'grid';
  $('ls-ext-domain-group').style.display = provider === 'shlink' ? 'flex' : 'none';

  const apiUrlHint = $('ls-ext-api-url-hint');
  const apiUrlInput = $('ls-ext-api-url');
  if (provider === 'shlink') {
    apiUrlInput.placeholder = 'https://s.yourdomain.com';
    apiUrlHint.textContent = 'Shlink base URL (Mostrifier calls /rest/v3/short-urls).';
  } else if (provider === 'yourls') {
    apiUrlInput.placeholder = 'https://s.yourdomain.com/yourls-api.php';
    apiUrlHint.textContent = 'Full YOURLS API endpoint URL (yourls-api.php).';
  } else if (provider === 'custom') {
    apiUrlInput.placeholder = 'https://short.yourdomain.com/api/shorten';
    apiUrlHint.textContent = 'Endpoint receiving POST JSON { "url": "..." } and returning { "shortUrl": "..." } or plain-text URL.';
  }
}

function updateShortenerKeyControls() {
  const hasSaved = Boolean(state.config?.linkShortener?.hasExternalApiKey);
  const clearBtn = $('ls-clear-api-key-btn');
  const hint = $('ls-ext-api-key-hint');
  const typed = $('ls-ext-api-key').value.trim();
  if (clearBtn) {
    clearBtn.style.display = hasSaved && !state.clearShortenerApiKey && !typed ? 'inline-flex' : 'none';
  }
  if (hint) {
    if (state.clearShortenerApiKey) {
      hint.textContent = 'Saved API key will be removed when you save.';
    } else if (hasSaved) {
      hint.textContent = 'An API key is saved. Leave empty to keep it, or click Clear saved key to remove it.';
    } else {
      hint.textContent = 'Sent as X-Api-Key (Shlink), signature (YOURLS), or Authorization: Bearer (Custom).';
    }
  }
}

function readLinkShortenerForm() {
  const ttl = Math.min(90, Math.max(1, parseInt($('ls-builtin-ttl').value, 10) || 7));
  const payload = {
    mode: $('ls-mode').value,
    builtinBaseUrl: $('ls-builtin-base-url').value.trim(),
    builtinTtlDays: ttl,
    externalProvider: $('ls-ext-provider').value,
    externalApiUrl: $('ls-ext-api-url').value.trim(),
    externalDomain: $('ls-ext-domain').value.trim(),
    privacyWarningAccepted: $('ls-privacy-ack').checked
  };
  const key = $('ls-ext-api-key').value.trim();
  if (key) {
    payload.externalApiKey = key;
  } else if (state.clearShortenerApiKey) {
    payload.clearExternalApiKey = true;
  }
  return payload;
}

function renderRoutes() {
  const list = $('routes-list');
  const routes = state.config?.routes || [];
  if (routes.length === 0) {
    list.innerHTML =
      '<div class="empty-state">No routes configured yet. Click "+ Add Route" to send alerts to WhatsApp, Telegram, or Signal.</div>';
    return;
  }

  const channelLabel = (ch) => (ch === 'whatsapp' ? 'WhatsApp' : ch === 'telegram' ? 'Telegram' : 'Signal');

  list.innerHTML = routes
    .map((r) => {
      const targetDesc =
        r.channel === 'whatsapp'
          ? r.whatsappTarget?.kind === 'contact'
            ? `Contact: ${r.whatsappTarget.countryCode || ''} ${r.whatsappTarget.phoneNumber || ''}`
            : `Group: ${r.whatsappTarget?.groupName || r.whatsappTarget?.groupJid || '—'}`
          : r.channel === 'signal'
            ? r.signalTarget?.kind === 'contact'
              ? `Contact: ${r.signalTarget?.recipient || '—'}`
              : `Group: ${r.signalTarget?.groupName || r.signalTarget?.groupId || '—'}`
            : `Chat: ${r.telegramTarget?.chatId || '—'}`;
      const curDesc = r.currencies.length > 0 ? r.currencies.join(', ') : 'ALL currencies';
      return `
        <div class="item-card">
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(r.name)}</span>
              <span class="chip ${r.enabled ? 'chip-lime' : ''}">${r.enabled ? 'Enabled' : 'Disabled'}</span>
              <span class="chip">${channelLabel(r.channel)}</span>
              <span class="chip">${r.language}</span>
            </div>
            <div class="item-meta">
              <span>${escapeHtml(targetDesc)}</span>
              <span>•</span>
              <span>${escapeHtml(curDesc)}</span>
              <span>•</span>
              <span>Side: ${r.side.toUpperCase()}</span>
              ${r.deleteInactive ? '<span>• Auto-delete</span>' : ''}
              ${r.includeHashtags ? '<span>• Hashtags</span>' : ''}
              ${[r.dailySummary ? 'D' : '', r.weeklySummary ? 'W' : '', r.monthlySummary ? 'M' : '', r.quarterlySummary ? 'Q' : ''].filter(Boolean).length ? `<span>• Summaries: ${[r.dailySummary ? 'D' : '', r.weeklySummary ? 'W' : '', r.monthlySummary ? 'M' : '', r.quarterlySummary ? 'Q' : ''].filter(Boolean).join('/')}</span>` : ''}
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

  list.innerHTML = [...state.nodes]
    .sort((a, b) => Number(Boolean(b.selected)) - Number(Boolean(a.selected)) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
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
  $('rm-include-hashtags').checked = Boolean(route?.includeHashtags);
  $('rm-daily-summary').checked = route ? Boolean(route.dailySummary) : true;
  $('rm-weekly-summary').checked = Boolean(route?.weeklySummary);
  $('rm-monthly-summary').checked = Boolean(route?.monthlySummary);
  $('rm-quarterly-summary').checked = Boolean(route?.quarterlySummary);
  $('rm-periodic-format').value = route?.periodicSummaryFormat || 'default';
  $('rm-enabled').checked = route ? Boolean(route.enabled) : true;

  // WhatsApp fields
  $('rm-wa-kind').value = route?.whatsappTarget?.kind || 'group';
  $('rm-wa-group-name').value = route?.whatsappTarget?.groupName || route?.whatsappTarget?.groupJid || '';
  $('rm-wa-cc').value = route?.whatsappTarget?.countryCode || '+1';
  $('rm-wa-phone').value = route?.whatsappTarget?.phoneNumber || '';

  // Telegram fields
  $('rm-tg-chat').value = route?.telegramTarget?.chatId || '';

  // Signal fields
  $('rm-sig-kind').value = route?.signalTarget?.kind || 'group';
  $('rm-sig-group-input').value = route?.signalTarget?.groupName || route?.signalTarget?.groupId || '';
  $('rm-sig-recipient').value = route?.signalTarget?.recipient || '';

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

  // Refresh Signal groups if connected
  try {
    state.signalGroups = await api('/api/channels/signal/groups?refresh=true');
    const sigSel = $('rm-sig-group-select');
    sigSel.innerHTML =
      '<option value="">-- Select a Signal group --</option>' +
      state.signalGroups
        .map((g) => `<option value="${escapeHtml(g.id)}" data-name="${escapeHtml(g.name)}">${escapeHtml(g.name)} (${g.membersCount})</option>`)
        .join('');
    if (route?.signalTarget?.groupId) {
      sigSel.value = route.signalTarget.groupId;
    }
  } catch {
    // ignore if Signal not connected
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
  $('rm-sig-section').style.display = ch === 'signal' ? 'flex' : 'none';

  const waKind = $('rm-wa-kind').value;
  $('rm-wa-group-fields').style.display = waKind === 'group' ? 'grid' : 'none';
  $('rm-wa-contact-fields').style.display = waKind === 'contact' ? 'grid' : 'none';

  const sigKind = $('rm-sig-kind').value;
  $('rm-sig-group-fields').style.display = sigKind === 'group' ? 'grid' : 'none';
  $('rm-sig-contact-fields').style.display = sigKind === 'contact' ? 'block' : 'none';

  const anyPeriodic =
    $('rm-weekly-summary').checked ||
    $('rm-monthly-summary').checked ||
    $('rm-quarterly-summary').checked;
  $('rm-periodic-format-group').style.display = anyPeriodic ? 'flex' : 'none';
}

function buildRouteFromModal() {
  const channel = $('rm-channel').value;
  const routeId = $('rm-id').value || `route-${Date.now()}`;
  const existingRoute = state.config?.routes?.find((r) => r.id === routeId);
  const route = {
    id: routeId,
    name: $('rm-name').value.trim(),
    enabled: $('rm-enabled').checked,
    channel,
    currencies: Array.from(state.selectedCurrenciesInModal),
    nodes: existingRoute?.nodes || [],
    side: $('rm-side').value,
    language: $('rm-lang').value,
    deleteInactive: $('rm-delete-inactive').checked,
    dailySummary: $('rm-daily-summary').checked,
    weeklySummary: $('rm-weekly-summary').checked,
    monthlySummary: $('rm-monthly-summary').checked,
    quarterlySummary: $('rm-quarterly-summary').checked,
    periodicSummaryFormat: $('rm-periodic-format').value || 'default',
    includeHashtags: $('rm-include-hashtags').checked,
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
  } else if (channel === 'signal') {
    const kind = $('rm-sig-kind').value;
    if (kind === 'group') {
      const sel = $('rm-sig-group-select');
      const selectedId = sel.value;
      const selectedName = sel.selectedOptions[0]?.dataset?.name || '';
      const manual = $('rm-sig-group-input').value.trim();
      const looksLikeGroupId = manual.startsWith('group.');
      const groupId = selectedId || (looksLikeGroupId ? manual : undefined);
      const groupName = manual && !looksLikeGroupId ? manual : selectedName || undefined;
      if (!groupId && !groupName) throw new Error('Select a Signal group or enter its name / group ID');
      route.signalTarget = { kind: 'group', groupId, groupName };
    } else {
      const recipient = $('rm-sig-recipient').value.trim();
      if (!recipient) throw new Error('Enter a Signal recipient phone number, username, or UUID');
      route.signalTarget = { kind: 'contact', recipient };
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
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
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
    premiumSource: $('ds-premium-source').value || 'completed_fallback',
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

function populatePeriodicNodeSelect(selectedPubkey) {
  const sel = $('ps-specific-node');
  if (!sel) return;
  const currentVal = selectedPubkey !== undefined ? selectedPubkey : sel.value;
  const nodes = state.nodes || [];
  const options = ['<option value="">-- Select a Mostro node --</option>'];
  const seen = new Set();
  for (const n of nodes) {
    const pk = (n.pubkey || '').toLowerCase();
    if (!pk || seen.has(pk)) continue;
    seen.add(pk);
    const label = n.name ? `${n.name} (${n.npub?.slice(0, 12) || pk.slice(0, 10)}…)` : n.npub || pk;
    options.push(`<option value="${escapeHtml(pk)}">${escapeHtml(label)}</option>`);
  }
  if (currentVal && !seen.has(currentVal.toLowerCase())) {
    options.push(`<option value="${escapeHtml(currentVal.toLowerCase())}">${escapeHtml(currentVal)}</option>`);
  }
  sel.innerHTML = options.join('');
  sel.value = (currentVal || '').toLowerCase();
}

function updatePeriodicIconControls(hasCustomIcon) {
  const removeBtn = $('ps-icon-remove-btn');
  const statusChip = $('ps-icon-status');
  const dropTitle = $('ps-icon-dropzone-title');
  if (removeBtn) removeBtn.style.display = hasCustomIcon ? 'inline-flex' : 'none';
  if (statusChip) {
    statusChip.className = hasCustomIcon ? 'chip chip-lime' : 'chip';
    statusChip.textContent = hasCustomIcon ? 'Custom Icon Uploaded' : 'No Custom Icon';
  }
  if (dropTitle) {
    dropTitle.textContent = hasCustomIcon
      ? 'Drop a new PNG or JPEG to replace, or click to browse'
      : 'Drop PNG or JPEG here, or click to browse';
  }
}

function togglePeriodicFields() {
  const scope = $('ps-node-scope').value;
  $('ps-specific-node-group').style.display = scope === 'specific' ? 'flex' : 'none';
  const closingMode = $('ps-closing-mode').value;
  $('ps-fixed-group').style.display = closingMode === 'fixed' ? 'flex' : 'none';
  $('ps-random-group').style.display = closingMode === 'random' ? 'flex' : 'none';
}

function readPeriodicSummaryForm() {
  return {
    periods: {
      weekly: $('ps-weekly').checked,
      monthly: $('ps-monthly').checked,
      quarterly: $('ps-quarterly').checked
    },
    time: $('ps-time').value || '10:00',
    timezone: $('ps-timezone').value || 'UTC',
    format: $('ps-format').value || 'infographic',
    nodeScope: $('ps-node-scope').value || 'route',
    specificNode: $('ps-specific-node').value || '',
    maxCurrencies: Math.min(5, Math.max(1, parseInt($('ps-max-currencies').value, 10) || 3)),
    skipEmptyPeriods: $('ps-skip-empty').checked,
    pinMessage: $('ps-pin').checked,
    premiumStat: $('ps-premium-stat').value || 'median',
    branding: {
      title: $('ps-brand-title').value.trim(),
      subtitle: $('ps-brand-subtitle').value.trim(),
      footer: $('ps-brand-footer').value.trim(),
      theme: $('ps-brand-theme').value === 'light' ? 'light' : 'dark',
      iconMode: $('ps-icon-mode').value || 'auto'
    },
    metrics: {
      totalVolume: $('ps-m-volume').checked,
      totalTrades: $('ps-m-trades').checked,
      averageTradeAmount: $('ps-m-avg-size').checked,
      medianTradeAmount: $('ps-m-med-size').checked,
      averageTradesPerDay: $('ps-m-per-day').checked,
      averagePremium: $('ps-m-premium').checked,
      completionRate: $('ps-m-completion').checked,
      fillRate: $('ps-m-fill').checked,
      periodComparison: $('ps-m-comparison').checked,
      volumeChart: $('ps-m-chart').checked,
      buySellSplit: $('ps-m-split').checked,
      nodeHealth: $('ps-m-health').checked,
      allTimeVolume: $('ps-m-alltime').checked
    },
    closingMode: $('ps-closing-mode').value || 'none',
    closingMessage: $('ps-closing-msg').value.trim(),
    randomMessages: $('ps-random-msgs')
      .value.split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  };
}

function schedulePeriodicPreview() {
  if (state.periodicPreviewTimer) clearTimeout(state.periodicPreviewTimer);
  state.periodicPreviewTimer = setTimeout(() => {
    state.periodicPreviewTimer = null;
    refreshPeriodicPreview();
  }, 180);
}

async function refreshPeriodicPreview() {
  const img = $('ps-preview-img');
  const frame = $('ps-preview-img-frame');
  const placeholder = $('ps-preview-placeholder');
  const textBox = $('ps-preview-text-box');
  const dlBtn = $('ps-download-png-btn');
  const metaEl = $('ps-preview-meta');
  const capLabel = $('ps-preview-caption-label');

  try {
    const draft = readPeriodicSummaryForm();
    const period = $('ps-preview-period').value || 'weekly';
    const language = $('ps-preview-lang').value || 'EN';
    const useSampleData = $('ps-preview-sample').checked;

    const res = await api('/api/periodic-summary/preview', {
      method: 'POST',
      body: JSON.stringify({
        period,
        periodicSummary: draft,
        language,
        useSampleData
      })
    });

    state.lastPeriodicPeriodKey = res.periodKey || period;
    updatePeriodicIconControls(Boolean(res.hasCustomIcon));

    if (res.format === 'infographic' && res.imageDataUrl) {
      state.lastPeriodicPreviewDataUrl = res.imageDataUrl;
      frame.style.display = 'flex';
      img.src = res.imageDataUrl;
      img.style.display = 'block';
      placeholder.style.display = 'none';
      dlBtn.disabled = false;
      const kb = (res.imageBytes / 1024).toFixed(1);
      metaEl.textContent = `${kb} KB · ${res.imageWidth}×${res.imageHeight} PNG-8 (${res.periodKey})`;
      capLabel.textContent = 'Accompanying caption';
      textBox.textContent = res.captionText;
    } else {
      state.lastPeriodicPreviewDataUrl = null;
      frame.style.display = 'none';
      img.style.display = 'none';
      dlBtn.disabled = true;
      metaEl.textContent = `Text-only report (${res.periodKey})`;
      capLabel.textContent = 'Full text report';
      textBox.textContent = res.whatsappText;
    }
  } catch (err) {
    state.lastPeriodicPreviewDataUrl = null;
    dlBtn.disabled = true;
    placeholder.style.display = 'block';
    placeholder.textContent = `Preview error: ${err.message}`;
    img.style.display = 'none';
    textBox.textContent = `Preview error: ${err.message}`;
  }
}

// Loaders
async function loadStatus() {
  state.status = await api('/api/status');
  renderStatus();
}

async function loadNodes() {
  state.nodes = await api('/api/nodes');
  renderNodes();
  populatePeriodicNodeSelect(state.config?.periodicSummary?.specificNode || $('ps-specific-node')?.value || '');
  populateStatsNodeSelect();
}

async function loadOrders() {
  state.orders = await api('/api/orders');
  renderOrders();
}

function initSSE() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  const es = new EventSource('/api/events');
  state.sse = es;
  es.addEventListener('channel', (ev) => {
    const updated = JSON.parse(ev.data);
    if (!state.status) return;
    state.status.channels = state.status.channels.map((c) => (c.id === updated.id ? updated : c));
    renderStatus();
  });
  es.addEventListener('qr', (ev) => {
    const { channel, qrDataUrl } = JSON.parse(ev.data);
    if (channel === 'whatsapp') {
      if (qrDataUrl) {
        $('wa-qr-img').src = qrDataUrl;
        $('wa-qr-box').style.display = 'flex';
      } else {
        $('wa-qr-box').style.display = 'none';
      }
    } else if (channel === 'signal') {
      if (qrDataUrl) {
        $('sig-qr-img').src = qrDataUrl;
        $('sig-qr-box').style.display = 'flex';
      } else {
        $('sig-qr-box').style.display = 'none';
      }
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
  es.addEventListener('open', () => {
    if (state.sseConnectedOnce && state.activeTab === 'stats') {
      scheduleSilentStatsRefresh(250);
    }
    state.sseConnectedOnce = true;
  });
  es.addEventListener('stats', () => {
    if (state.activeTab !== 'stats') return;
    scheduleSilentStatsRefresh(600);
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

  // Track form dirty state so Save buttons are enabled only when changes exist
  [
    'wa-enabled',
    'tg-enabled',
    'tg-token',
    'sig-enabled',
    'sig-api-url',
    'sig-phone',
    'node-monitor-mode',
    'relays-textarea',
    'allow-local-relays',
    'ds-enabled',
    'ds-time',
    'ds-timezone',
    'ds-max-currencies',
    'ds-sec-price',
    'ds-sec-move',
    'ds-sec-offers',
    'ds-sec-premium',
    'ds-premium-source',
    'ds-sec-health',
    'ds-closing-mode',
    'ds-closing-msg',
    'ds-random-msgs',
    'set-reconcile',
    'set-link-template',
    'ls-mode',
    'ls-builtin-base-url',
    'ls-builtin-ttl',
    'ls-ext-provider',
    'ls-ext-api-url',
    'ls-ext-api-key',
    'ls-ext-domain',
    'ls-privacy-ack',
    'tor-enabled',
    'tor-proxy-url',
    'tor-route-nostr',
    'tor-route-prices',
    'tor-route-telegram',
    'tor-route-whatsapp'
  ].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', updateSaveButtonsState);
    el.addEventListener('change', updateSaveButtonsState);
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

  $('save-tg-btn').addEventListener('click', async () => {
    const token = $('tg-token').value.trim();
    const tgPatch = { enabled: $('tg-enabled').checked };
    if (token) tgPatch.botToken = token;
    const ok = await saveConfigPatch({ channels: { telegram: tgPatch } }, 'Telegram settings saved');
    if (ok) {
      $('tg-token').value = '';
      updateSaveButtonsState();
    }
  });

  $('save-sig-btn').addEventListener('click', () => {
    const signalPatch = {
      enabled: $('sig-enabled').checked,
      apiUrl: $('sig-api-url').value.trim() || 'http://signal-api:8080',
      phoneNumber: $('sig-phone').value.trim()
    };
    saveConfigPatch({ channels: { signal: signalPatch } }, 'Signal settings saved');
  });

  $('sig-link-qr-btn').addEventListener('click', async () => {
    const btn = $('sig-link-qr-btn');
    btn.disabled = true;
    btn.textContent = 'Generating QR...';
    try {
      // Ensure channel config is saved & enabled if user toggled it before clicking Link QR
      const apiUrl = $('sig-api-url').value.trim() || 'http://signal-api:8080';
      const phoneNumber = $('sig-phone').value.trim();
      if (
        !state.config?.channels?.signal?.enabled ||
        state.config.channels.signal.apiUrl !== apiUrl ||
        state.config.channels.signal.phoneNumber !== phoneNumber
      ) {
        $('sig-enabled').checked = true;
        const saved = await saveConfigPatch(
          { channels: { signal: { enabled: true, apiUrl, phoneNumber } } },
          'Signal enabled — requesting QR code...'
        );
        if (!saved) return;
      }
      const res = await api('/api/channels/signal/link', {
        method: 'POST',
        body: JSON.stringify({ deviceName: 'Mostrifier' })
      });
      if (res.qrDataUrl) {
        $('sig-qr-img').src = res.qrDataUrl;
        $('sig-qr-box').style.display = 'flex';
        toast('Scan the Signal QR code in Signal → Linked Devices');
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Link Device (QR)';
    }
  });

  // Routes modal
  $('add-route-btn').addEventListener('click', () => openRouteModal(null));
  $('close-route-modal').addEventListener('click', () => $('route-modal').classList.remove('open'));
  $('route-modal').addEventListener('click', (e) => {
    if (e.target === $('route-modal')) $('route-modal').classList.remove('open');
  });
  $('rm-channel').addEventListener('change', toggleRouteModalFields);
  $('rm-wa-kind').addEventListener('change', toggleRouteModalFields);
  $('rm-sig-kind').addEventListener('change', toggleRouteModalFields);
  $('rm-wa-group-select').addEventListener('change', () => {
    const sel = $('rm-wa-group-select');
    const name = sel.selectedOptions[0]?.dataset?.name;
    if (name) $('rm-wa-group-name').value = name;
  });
  $('rm-sig-group-select').addEventListener('change', () => {
    const sel = $('rm-sig-group-select');
    const name = sel.selectedOptions[0]?.dataset?.name;
    if (name) $('rm-sig-group-input').value = name;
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
      const saved = await saveConfigPatch({ routes: nextRoutes }, 'Route saved');
      if (saved) $('route-modal').classList.remove('open');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('banner-goto-nodes-btn')?.addEventListener('click', () => {
    const tabBtn = document.querySelector('.nav-item[data-tab="nodes"]');
    if (tabBtn) tabBtn.click();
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
  ['ds-sec-price', 'ds-sec-move', 'ds-sec-offers', 'ds-sec-premium', 'ds-premium-source', 'ds-sec-health', 'ds-closing-mode', 'ds-preview-lang', 'ds-max-currencies'].forEach((id) => {
    $(id).addEventListener('change', () => {
      if (id === 'ds-closing-mode') toggleClosingFields();
      if (id === 'ds-sec-premium') togglePremiumSourceField();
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

  // Periodic summary
  [
    'ps-weekly', 'ps-monthly', 'ps-quarterly', 'ps-time', 'ps-timezone', 'ps-format',
    'ps-max-currencies', 'ps-node-scope', 'ps-specific-node', 'ps-brand-theme', 'ps-icon-mode',
    'ps-m-volume', 'ps-m-trades', 'ps-m-avg-size', 'ps-m-med-size', 'ps-m-per-day',
    'ps-m-premium', 'ps-m-completion', 'ps-m-fill', 'ps-m-comparison', 'ps-m-chart',
    'ps-m-split', 'ps-m-health', 'ps-m-alltime', 'ps-premium-stat', 'ps-closing-mode',
    'ps-skip-empty', 'ps-pin', 'ps-preview-period', 'ps-preview-lang', 'ps-preview-sample'
  ].forEach((id) => {
    $(id).addEventListener('change', () => {
      if (id === 'ps-node-scope' || id === 'ps-closing-mode') togglePeriodicFields();
      updateSaveButtonsState();
      schedulePeriodicPreview();
    });
  });

  ['ps-brand-title', 'ps-brand-subtitle', 'ps-brand-footer', 'ps-closing-msg', 'ps-random-msgs'].forEach((id) => {
    $(id).addEventListener('input', () => {
      updateSaveButtonsState();
      schedulePeriodicPreview();
    });
  });

  $('save-periodic-btn').addEventListener('click', () => {
    saveConfigPatch({ periodicSummary: readPeriodicSummaryForm() }, 'Periodic summary settings saved');
  });

  $('test-periodic-btn').addEventListener('click', async () => {
    try {
      const period = $('ps-preview-period').value || 'weekly';
      const useSampleData = $('ps-preview-sample').checked;
      const res = await api('/api/periodic-summary/test', {
        method: 'POST',
        body: JSON.stringify({ period, useSampleData })
      });
      toast(res.message);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('ps-download-png-btn').addEventListener('click', () => {
    if (!state.lastPeriodicPreviewDataUrl) return;
    const link = document.createElement('a');
    link.href = state.lastPeriodicPreviewDataUrl;
    link.download = `mostro-${String(state.lastPeriodicPeriodKey || 'report').toLowerCase()}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  });

  const iconDropzone = $('ps-icon-dropzone');
  const iconFileInput = $('ps-icon-file');

  const uploadPeriodicIconFile = (file) => {
    if (!file) return;
    const validType = file.type === 'image/png' || file.type === 'image/jpeg' || /\.(png|jpe?g)$/i.test(file.name || '');
    if (!validType) {
      toast('Please choose a PNG or JPEG image', true);
      return;
    }
    if (file.size > 256 * 1024) {
      toast('Icon file must be 256 KB or smaller', true);
      return;
    }
    iconDropzone.classList.add('is-uploading');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = await api('/api/periodic-summary/icon', {
          method: 'POST',
          body: JSON.stringify({ dataUrl: String(reader.result || '') })
        });
        iconFileInput.value = '';
        if (state.config?.periodicSummary) state.config.periodicSummary.hasCustomIcon = true;
        updatePeriodicIconControls(true);
        toast(res.message);
        refreshPeriodicPreview();
      } catch (err) {
        toast(err.message, true);
      } finally {
        iconDropzone.classList.remove('is-uploading');
      }
    };
    reader.onerror = () => {
      iconDropzone.classList.remove('is-uploading');
      toast('Failed to read selected image file', true);
    };
    reader.readAsDataURL(file);
  };

  iconDropzone.addEventListener('click', () => {
    iconFileInput.click();
  });
  iconDropzone.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      iconFileInput.click();
    }
  });
  iconFileInput.addEventListener('change', () => {
    const file = iconFileInput.files?.[0];
    if (file) uploadPeriodicIconFile(file);
  });
  ['dragenter', 'dragover'].forEach((evtName) => {
    iconDropzone.addEventListener(evtName, (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      iconDropzone.classList.add('is-dragover');
    });
  });
  ['dragleave', 'dragend'].forEach((evtName) => {
    iconDropzone.addEventListener(evtName, (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!iconDropzone.contains(ev.relatedTarget)) {
        iconDropzone.classList.remove('is-dragover');
      }
    });
  });
  iconDropzone.addEventListener('drop', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    iconDropzone.classList.remove('is-dragover');
    const file = ev.dataTransfer?.files?.[0];
    if (file) uploadPeriodicIconFile(file);
  });

  $('ps-icon-remove-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/periodic-summary/icon', { method: 'DELETE' });
      if (state.config?.periodicSummary) state.config.periodicSummary.hasCustomIcon = false;
      updatePeriodicIconControls(false);
      toast(res.message);
      refreshPeriodicPreview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  ['rm-weekly-summary', 'rm-monthly-summary', 'rm-quarterly-summary'].forEach((id) => {
    $(id).addEventListener('change', toggleRouteModalFields);
  });

  // General & Maintenance
  $('save-general-btn').addEventListener('click', () => {
    const reconcileIntervalMinutes = Math.max(1, parseInt($('set-reconcile').value, 10) || 5);
    const orderLinkTemplate = $('set-link-template').value.trim();
    saveConfigPatch({ reconcileIntervalMinutes, orderLinkTemplate }, 'General settings saved');
  });

  // Order Link Shortener
  $('ls-mode').addEventListener('change', () => {
    toggleShortenerFields();
    updateSaveButtonsState();
  });
  $('ls-ext-provider').addEventListener('change', () => {
    toggleShortenerFields();
    updateSaveButtonsState();
  });
  $('ls-ext-api-key').addEventListener('input', () => {
    if ($('ls-ext-api-key').value.trim()) {
      state.clearShortenerApiKey = false;
    }
    updateShortenerKeyControls();
    updateSaveButtonsState();
  });
  $('ls-clear-api-key-btn').addEventListener('click', () => {
    $('ls-ext-api-key').value = '';
    state.clearShortenerApiKey = true;
    updateShortenerKeyControls();
    updateSaveButtonsState();
  });

  $('save-shortener-btn').addEventListener('click', async () => {
    const linkShortener = readLinkShortenerForm();
    const ok = await saveConfigPatch({ linkShortener }, 'Link shortener settings saved');
    if (ok) {
      $('ls-ext-api-key').value = '';
      state.clearShortenerApiKey = false;
      updateShortenerKeyControls();
      updateSaveButtonsState();
    }
  });

  $('test-shortener-btn').addEventListener('click', async () => {
    const btn = $('test-shortener-btn');
    const out = $('ls-test-result');
    btn.disabled = true;
    btn.textContent = 'Testing...';
    out.textContent = 'Testing shortener configuration...';
    out.style.color = '';
    try {
      const payload = readLinkShortenerForm();
      const res = await api('/api/shortener/test', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      out.textContent = `Success (${res.latencyMs}ms): ${res.shortUrl}`;
      out.style.color = 'var(--lime)';
      toast('Link shortener verified');
    } catch (err) {
      out.textContent = `Shortener test failed: ${err.message}`;
      out.style.color = 'var(--sell)';
      toast(err.message, true);
    } finally {
      btn.disabled = $('ls-mode').value === 'none';
      btn.textContent = 'Test Shortener';
    }
  });

  // Tor Outbound Proxy
  $('save-tor-btn').addEventListener('click', () => {
    const tor = {
      enabled: $('tor-enabled').checked,
      proxyUrl: $('tor-proxy-url').value.trim() || 'socks5h://127.0.0.1:9050',
      routeNostr: $('tor-route-nostr').checked,
      routePrices: $('tor-route-prices').checked,
      routeTelegram: $('tor-route-telegram').checked,
      routeWhatsApp: $('tor-route-whatsapp').checked
    };
    saveConfigPatch({ tor }, 'Tor proxy settings saved & reconnecting');
  });

  $('test-tor-btn').addEventListener('click', async () => {
    const btn = $('test-tor-btn');
    const out = $('tor-test-result');
    btn.disabled = true;
    btn.textContent = 'Testing Tor...';
    out.textContent = 'Checking Tor exit via check.torproject.org...';
    try {
      const proxyUrl = $('tor-proxy-url').value.trim();
      const res = await api('/api/tor/test', {
        method: 'POST',
        body: JSON.stringify({ proxyUrl })
      });
      out.textContent = `Connected via Tor exit ${res.ip || '(unknown)'} in ${res.latencyMs}ms`;
      out.style.color = 'var(--lime)';
      toast('Tor SOCKS5H proxy verified');
    } catch (err) {
      out.textContent = `Tor test failed: ${err.message}`;
      out.style.color = 'var(--sell)';
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test Tor Connection';
    }
  });

  // Change password (Settings tab)
  const setNewPw = $('set-new-password');
  const setConfirmPw = $('set-confirm-password');
  const refreshSetStrength = () => updatePasswordStrengthUI('set', setNewPw.value, setConfirmPw.value);
  setNewPw.addEventListener('input', refreshSetStrength);
  setConfirmPw.addEventListener('input', refreshSetStrength);

  $('change-password-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const currentPassword = $('set-current-password').value;
    const newPassword = setNewPw.value;
    const confirmPassword = setConfirmPw.value;

    if (!currentPassword) {
      return toast('Enter your current password', true);
    }
    const check = evaluatePassword(newPassword);
    if (!check.valid) {
      return toast('New password must be 12+ characters with a letter, number, and special character', true);
    }
    if (newPassword !== confirmPassword) {
      return toast('New passwords do not match', true);
    }

    const btn = $('change-password-btn');
    btn.disabled = true;
    btn.textContent = 'Updating...';
    try {
      const res = await api('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword })
      });
      $('set-current-password').value = '';
      setNewPw.value = '';
      setConfirmPw.value = '';
      updatePasswordStrengthUI('set', '', '');
      initSSE();
      toast(res.message || 'Password updated');
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Update Password';
    }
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
    if (
      !confirm(
        'Permanently delete ALL historical statistics (offers, node uptime, BTC price history, and lifetime cumulative archive)? This cannot be undone.'
      )
    ) {
      return;
    }
    try {
      const res = await api('/api/maintenance/reset-stats', { method: 'POST' });
      toast(res.message);
      await loadStatus();
      if (state.activeTab === 'stats') loadStatsDashboard(true);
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

  $('logout-btn').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      // Lock UI even if server response fails.
    }
    showAuthGate();
  });
}

function initAuthForm() {
  const input = $('auth-password-input');
  const confirmInput = $('auth-password-confirm');
  const revealBtn = $('auth-reveal-btn');
  const confirmRevealBtn = $('auth-confirm-reveal-btn');
  const submitBtn = $('auth-submit-btn');
  const errorEl = $('auth-error');

  const bindReveal = (field, btn, label) => {
    btn.addEventListener('click', () => {
      const showing = field.type === 'text';
      field.type = showing ? 'password' : 'text';
      btn.textContent = showing ? 'Show' : 'Hide';
      btn.setAttribute('aria-label', showing ? `Show ${label}` : `Hide ${label}`);
    });
  };

  bindReveal(input, revealBtn, 'password');
  bindReveal(confirmInput, confirmRevealBtn, 'confirmation password');

  const refreshSetupStrength = () => {
    if (!state.authSetupRequired) return;
    updatePasswordStrengthUI('auth', input.value, confirmInput.value);
  };
  input.addEventListener('input', refreshSetupStrength);
  confirmInput.addEventListener('input', refreshSetupStrength);

  $('auth-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const password = input.value;

    if (state.authSetupRequired) {
      const confirmPassword = confirmInput.value;
      const check = evaluatePassword(password);
      if (!check.valid) {
        errorEl.textContent = 'Password must be at least 12 characters and include a letter, number, and special character.';
        errorEl.hidden = false;
        input.focus();
        return;
      }
      if (password !== confirmPassword) {
        errorEl.textContent = 'Passwords do not match. Please type both again.';
        errorEl.hidden = false;
        confirmInput.focus();
        return;
      }

      errorEl.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating password...';

      try {
        const res = await api('/api/auth/setup', {
          method: 'POST',
          body: JSON.stringify({ password, confirmPassword })
        });
        state.authSetupRequired = false;
        state.canChangePassword = Boolean(res.canChangePassword);
        input.value = '';
        confirmInput.value = '';
        await loadApp();
        toast('Password created! Welcome to Mostrifier.');
      } catch (err) {
        errorEl.textContent = err.message || 'Unable to create password';
        errorEl.hidden = false;
        input.focus();
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = state.authSetupRequired ? 'Create Password & Continue' : 'Unlock Mostrifier';
      }
      return;
    }

    if (!password) {
      errorEl.textContent = 'Enter your password to sign in.';
      errorEl.hidden = false;
      input.focus();
      return;
    }

    errorEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in...';

    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password })
      });
      if (typeof res.canChangePassword === 'boolean') {
        state.canChangePassword = res.canChangePassword;
      }
      input.value = '';
      await loadApp();
    } catch (err) {
      errorEl.textContent = err.message || 'Incorrect password';
      errorEl.hidden = false;
      input.focus();
      input.select();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Unlock Mostrifier';
    }
  });
}

// ============================================================
// Statistics Dashboard Tab
// ============================================================
const STATS_DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function fmtSatsShort(sats) {
  const n = Number(sats) || 0;
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(n >= 1_000_000_000 ? 2 : 3)} BTC`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M sats`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k sats`;
  return `${Math.round(n).toLocaleString('en-US')} sats`;
}

function fmtBtc(sats) {
  return `₿${((Number(sats) || 0) / 100_000_000).toFixed(4)}`;
}

function fmtPrem(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)}%`;
}

function fmtFiatShort(val, code) {
  const n = Number(val) || 0;
  if (n <= 0) return '—';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B ${code}`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M ${code}`;
  if (n >= 10_000) return `${Math.round(n).toLocaleString('en-US')} ${code}`;
  return `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${code}`;
}

function fmtPriceLabel(val, code) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M ${code}`;
  if (val >= 10_000) return `${Math.round(val).toLocaleString('en-US')} ${code}`;
  return `${val.toLocaleString('en-US', { maximumFractionDigits: 1 })} ${code}`;
}

function buildStatsQueryParams(extra = {}) {
  const params = new URLSearchParams();
  params.set('range', state.statsRange);
  if (state.statsRange === 'custom' && state.statsFrom && state.statsTo) {
    params.set('from', state.statsFrom);
    params.set('to', state.statsTo);
  }
  params.set('node', state.statsNode || 'monitored');
  params.set('side', state.statsSide || 'all');
  if (state.statsCurrencies.size > 0) {
    params.set('currencies', Array.from(state.statsCurrencies).join(','));
  }
  if (state.statsPriceCurrency) {
    params.set('priceCurrency', state.statsPriceCurrency);
  }
  if (state.statsTimezone) {
    params.set('tz', state.statsTimezone);
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  return params.toString();
}

function populateStatsNodeSelect() {
  const sel = $('stats-node-filter');
  if (!sel) return;
  const current = state.statsNode || sel.value || 'monitored';
  const opts = [
    '<option value="monitored">Monitored nodes (default)</option>',
    '<option value="all">All discovered nodes</option>'
  ];
  for (const n of state.nodes || []) {
    const label = n.name || `${(n.npub || n.pubkey).slice(0, 14)}…`;
    opts.push(`<option value="${escapeHtml(n.pubkey)}">${escapeHtml(label)}</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = Array.from(sel.options).some((o) => o.value === current) ? current : 'monitored';
  state.statsNode = sel.value;
}

function populateStatsCurrencyControls(availableCurrencies) {
  const chipsEl = $('stats-currency-chips');
  const priceSel = $('stats-price-currency');
  const merged = Array.from(
    new Set([...(availableCurrencies || []), ...Array.from(state.statsCurrencies)])
  ).sort();

  if (chipsEl) {
    const allActive = state.statsCurrencies.size === 0 ? ' active' : '';
    const html = [`<button type="button" class="stats-curr-chip${allActive}" data-curr="">All</button>`];
    for (const code of merged) {
      const active = state.statsCurrencies.has(code) ? ' active' : '';
      html.push(
        `<button type="button" class="stats-curr-chip${active}" data-curr="${escapeHtml(code)}">${escapeHtml(code)}</button>`
      );
    }
    chipsEl.innerHTML = html.join('');
  }

  if (priceSel) {
    const priceChoices = Array.from(new Set(['USD', 'EUR', ...merged]));
    const cur = state.statsPriceCurrency || 'USD';
    priceSel.innerHTML = priceChoices
      .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
      .join('');
    priceSel.value = priceChoices.includes(cur) ? cur : 'USD';
    state.statsPriceCurrency = priceSel.value;
  }
}

function formatIsoDateInTimezone(tsMs, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date(tsMs));
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    if (map.year && map.month && map.day) {
      return `${map.year}-${map.month}-${map.day}`;
    }
  } catch {
    // Fallback to UTC below
  }
  return new Date(tsMs).toISOString().slice(0, 10);
}

function scheduleSilentStatsRefresh(delayMs = 600) {
  if (state.statsInFlight) {
    state.statsPendingSilentRefresh = true;
    return;
  }
  if (state.statsRefreshTimer) clearTimeout(state.statsRefreshTimer);
  state.statsRefreshTimer = setTimeout(() => {
    state.statsRefreshTimer = null;
    if (state.activeTab === 'stats') {
      loadStatsDashboard(true);
    }
  }, delayMs);
}

async function loadStatsDashboard(silent = false) {
  if (silent && state.statsInFlight) {
    state.statsPendingSilentRefresh = true;
    return;
  }
  if (state.statsAbortController) {
    state.statsAbortController.abort();
  }
  const controller = new AbortController();
  state.statsAbortController = controller;
  const reqId = ++state.statsRequestId;
  state.statsInFlight = true;

  try {
    const data = await api(`/api/stats/dashboard?${buildStatsQueryParams()}`, {
      signal: controller.signal
    });
    if (reqId !== state.statsRequestId) return;
    state.statsData = data;
    populateStatsCurrencyControls(data.availableCurrencies);
    renderStatsDashboard();
    const chip = $('stats-live-chip');
    if (chip) {
      const t = new Date(data.generatedAt || Date.now()).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
      chip.innerHTML = `<span class="status-dot ok"></span> Live · ${escapeHtml(t)}`;
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (reqId !== state.statsRequestId) return;
    if (!silent) toast(`Failed to load statistics: ${err.message}`, true);
  } finally {
    if (reqId === state.statsRequestId) {
      state.statsInFlight = false;
      if (state.statsAbortController === controller) {
        state.statsAbortController = null;
      }
      if (state.statsPendingSilentRefresh && state.activeTab === 'stats') {
        state.statsPendingSilentRefresh = false;
        scheduleSilentStatsRefresh(1500);
      }
    }
  }
}

function setDeltaPill(elId, pct) {
  const el = $(elId);
  if (!el) return;
  if (pct === null || pct === undefined || !Number.isFinite(pct)) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const sign = pct > 0 ? '+' : '';
  el.textContent = `${sign}${pct.toFixed(1)}%`;
  el.className = `stats-delta ${pct >= 0 ? 'up' : 'down'}`;
}

function renderStatsDashboard() {
  const d = state.statsData;
  if (!d) return;

  // KPIs
  const curEntries = Object.entries(d.settled.byCurrency || {}).sort((a, b) => b[1].volumeSats - a[1].volumeSats);
  $('st-kpi-volume').textContent = fmtSatsShort(d.settled.totalVolumeSats);
  let volSub = fmtBtc(d.settled.totalVolumeSats);
  if (curEntries.length === 1 && curEntries[0][1].volumeFiat > 0) {
    volSub += ` · ${fmtFiatShort(curEntries[0][1].volumeFiat, curEntries[0][0])}`;
  } else if (curEntries.length > 1) {
    volSub += ` · ${curEntries.length} currencies`;
  }
  $('st-kpi-volume-sub').textContent = volSub;
  setDeltaPill('st-kpi-vol-delta', d.comparison?.volumeChangePercent ?? null);

  $('st-kpi-trades').textContent = d.settled.totalTrades.toLocaleString('en-US');
  const perDay = d.settled.averageTradesPerDay.toFixed(d.settled.averageTradesPerDay >= 10 ? 1 : 2);
  $('st-kpi-trades-sub').textContent = `${d.settled.buyTrades} Buy · ${d.settled.sellTrades} Sell · ${perDay}/day`;
  setDeltaPill('st-kpi-trades-delta', d.comparison?.tradesChangePercent ?? null);

  $('st-kpi-size').textContent =
    d.settled.medianTradeSats !== null ? fmtSatsShort(d.settled.medianTradeSats) : '—';
  $('st-kpi-size-sub').textContent =
    d.settled.averageTradeSats !== null
      ? `Median · Avg ${fmtSatsShort(d.settled.averageTradeSats)}`
      : 'No settled trades';

  $('st-kpi-premium').textContent = fmtPrem(d.settled.medianPremium);
  $('st-kpi-premium-sub').textContent = `Buy ${fmtPrem(d.settled.buyMedianPremium)} · Sell ${fmtPrem(d.settled.sellMedianPremium)}`;

  $('st-kpi-rates').textContent =
    d.completionRate !== null ? `${d.completionRate.toFixed(1)}%` : '—';
  $('st-kpi-rates-sub').textContent = `Fill ${d.fillRate !== null ? `${d.fillRate.toFixed(1)}%` : '—'} · ${d.listedCount.toLocaleString('en-US')} listed`;

  $('st-kpi-alltime').textContent = fmtSatsShort(d.allTime.totalVolumeSats);
  $('st-kpi-alltime-sub').textContent = `${d.allTime.totalTrades.toLocaleString('en-US')} trades · ${fmtBtc(d.allTime.totalVolumeSats)}`;
  const healthChip = $('st-kpi-health-chip');
  if (healthChip) {
    if (d.nodeHealthPercent !== null) {
      healthChip.hidden = false;
      healthChip.textContent = `${d.nodeHealthPercent.toFixed(1)}% up`;
      healthChip.className = d.nodeHealthPercent >= 95 ? 'chip chip-lime' : 'chip chip-yellow';
    } else {
      healthChip.hidden = true;
    }
  }

  renderStatsCharts();
  renderStatsSplitAndFunnel();
  renderStatsTables();
}

function getCssVar(name, fallback) {
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function renderStatsCharts() {
  const d = state.statsData;
  if (!d) return;
  renderVolumePriceChart(d);
  renderHeatmapChart(d);
  renderPremiumChart(d);
}

function renderVolumePriceChart(d) {
  const wrap = $('st-volume-chart');
  const legendEl = $('st-volume-legend');
  const subEl = $('st-volume-subtitle');
  if (!wrap) return;

  const buckets = d.timeline || [];
  const metric = state.statsChartMetric;
  const showPrice = state.statsShowBtcPrice;
  const metricLabel = metric === 'volume' ? 'Volume (sats)' : metric === 'trades' ? 'Settled Trades' : 'Listed Orders';

  if (subEl) {
    const liveStr = d.liveBtcPrice ? ` · Live BTC: ${fmtPriceLabel(d.liveBtcPrice, d.priceCurrency)}` : '';
    subEl.textContent = `${d.rangeLabel} (${d.granularity} buckets, ${d.timezone})${liveStr}`;
  }

  if (buckets.length === 0) {
    wrap.innerHTML = '<div class="stats-empty-chart">No data in the selected range.</div>';
    if (legendEl) legendEl.innerHTML = '';
    return;
  }

  const W = 920;
  const H = 265;
  const padL = 58;
  const padR = showPrice ? 68 : 20;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const values = buckets.map((b) =>
    metric === 'volume' ? b.volumeSats : metric === 'trades' ? b.trades : b.listedCount
  );
  const maxVal = Math.max(1, ...values);

  const lime = getCssVar('--lime', '#92D64F');
  const sell = getCssVar('--sell', '#FF8B8B');
  const teal = getCssVar('--teal', '#2DA69D');
  const grid = getCssVar('--border', 'rgba(255,255,255,0.08)');
  const muted = getCssVar('--text-secondary', '#8B97AD');
  const orange = '#F7931A';

  const parts = [`<svg class="stats-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Volume and BTC Price chart">`];

  // Grid + Left Y-axis ticks
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    const tickVal = maxVal * (1 - i / 4);
    const tickStr =
      metric === 'volume'
        ? fmtSatsShort(tickVal).replace(' sats', '')
        : Math.round(tickVal).toLocaleString('en-US');
    parts.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="${grid}" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="${muted}" font-family="var(--font-mono)">${escapeHtml(tickStr)}</text>`
    );
  }

  const step = plotW / buckets.length;
  const barW = Math.max(4, Math.min(34, step * 0.66));
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 10));

  buckets.forEach((b, i) => {
    const cx = padL + i * step + step / 2;
    const total = values[i];
    const barH = total > 0 ? Math.max(3, (total / maxVal) * plotH) : 2;
    const bx = cx - barW / 2;
    const by = padT + plotH - barH;

    if (metric === 'listed') {
      parts.push(
        `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${total > 0 ? teal : grid}" opacity="${total > 0 ? '0.88' : '0.45'}"/>`
      );
    } else if (total > 0) {
      const buyVal = metric === 'volume' ? b.buyVolumeSats : b.buyTrades;
      const sellVal = metric === 'volume' ? b.sellVolumeSats : b.sellTrades;
      const buyH = Math.round((buyVal / total) * barH);
      const sellH = Math.max(0, barH - buyH);
      if (buyH > 0) {
        parts.push(
          `<rect x="${bx.toFixed(1)}" y="${(padT + plotH - buyH).toFixed(1)}" width="${barW.toFixed(1)}" height="${buyH.toFixed(1)}" rx="2" fill="${lime}" opacity="0.9"/>`
        );
      }
      if (sellH > 0) {
        parts.push(
          `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${sellH.toFixed(1)}" rx="2" fill="${sell}" opacity="0.88"/>`
        );
      }
    } else {
      parts.push(
        `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="2" rx="1" fill="${grid}" opacity="0.5"/>`
      );
    }

    if (i % labelEvery === 0 || i === buckets.length - 1) {
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="11" fill="${muted}" font-family="var(--font-mono)">${escapeHtml(b.label)}</text>`
      );
    }

    // Full-height transparent hover hit zone
    parts.push(
      `<rect class="stats-bar-hit" data-idx="${i}" x="${(padL + i * step).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" fill="transparent" style="cursor: crosshair;"/>`
    );
  });

  // BTC Price overlay line
  const pricePoints = showPrice
    ? buckets
        .map((b, i) => (b.btcPrice !== null && b.btcPrice > 0 ? { i, price: b.btcPrice } : null))
        .filter(Boolean)
    : [];

  if (pricePoints.length >= 1) {
    const prices = pricePoints.map((pt) => pt.price);
    const rawMinP = Math.min(...prices);
    const rawMaxP = Math.max(...prices);
    const minSpan = Math.max(rawMaxP * 0.015, 1);
    const rawSpan = rawMaxP - rawMinP;
    const padHalf = rawSpan < minSpan ? (minSpan - rawSpan) / 2 : 0;
    const plotMinP = Math.max(0, rawMinP - padHalf);
    const plotMaxP = plotMinP + Math.max(rawSpan, minSpan);
    const spanP = Math.max(1e-9, plotMaxP - plotMinP);
    const toY = (pr) => padT + plotH - ((pr - plotMinP) / spanP) * (plotH - 14) - 7;

    if (pricePoints.length >= 2) {
      const poly = pricePoints
        .map((pt) => `${(padL + pt.i * step + step / 2).toFixed(1)},${toY(pt.price).toFixed(1)}`)
        .join(' ');
      parts.push(
        `<polyline fill="none" stroke="${orange}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="${poly}" pointer-events="none"/>`
      );
    }
    pricePoints.forEach((pt) => {
      const cx = padL + pt.i * step + step / 2;
      parts.push(
        `<circle cx="${cx.toFixed(1)}" cy="${toY(pt.price).toFixed(1)}" r="3.2" fill="${orange}" pointer-events="none"/>`
      );
    });

    // Right Y-axis price labels aligned to the exact plotted [plotMinP, plotMaxP] scale
    const topLabel = fmtPriceLabel(plotMaxP, '').trim();
    const midLabel = fmtPriceLabel((plotMaxP + plotMinP) / 2, '').trim();
    const botLabel = fmtPriceLabel(plotMinP, '').trim();
    parts.push(
      `<text x="${W - 4}" y="${padT + 8}" text-anchor="end" font-size="10.5" fill="${orange}" font-family="var(--font-mono)">${escapeHtml(topLabel)}</text>`,
      `<text x="${W - 4}" y="${(padT + plotH / 2 + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="${orange}" font-family="var(--font-mono)">${escapeHtml(midLabel)}</text>`,
      `<text x="${W - 4}" y="${padT + plotH}" text-anchor="end" font-size="10.5" fill="${orange}" font-family="var(--font-mono)">${escapeHtml(botLabel)}</text>`
    );
  }

  parts.push('</svg><div class="stats-chart-tooltip" id="st-vol-tooltip" hidden></div>');
  wrap.innerHTML = parts.join('');

  if (legendEl) {
    const items = [];
    if (metric === 'listed') {
      items.push(`<span class="stats-legend-item"><span class="stats-dot" style="background: var(--teal);"></span> Listed orders</span>`);
    } else {
      items.push(`<span class="stats-legend-item"><span class="stats-dot" style="background: var(--lime);"></span> Buy ${metricLabel.toLowerCase()}</span>`);
      items.push(`<span class="stats-legend-item"><span class="stats-dot" style="background: var(--sell);"></span> Sell ${metricLabel.toLowerCase()}</span>`);
    }
    if (showPrice) {
      const srcNote =
        pricePoints.length > 0
          ? `BTC/${escapeHtml(d.priceCurrency)} (${escapeHtml(d.priceSource)})`
          : `BTC/${escapeHtml(d.priceCurrency)} (awaiting rate samples)`;
      items.push(`<span class="stats-legend-item"><span class="stats-dot" style="background: #F7931A;"></span> ${srcNote}</span>`);
    }
    legendEl.innerHTML = items.join('');
  }

  // Hover tooltips
  const tooltip = $('st-vol-tooltip');
  wrap.querySelectorAll('.stats-bar-hit').forEach((hit) => {
    hit.addEventListener('mouseenter', (ev) => {
      const b = buckets[Number(hit.dataset.idx)];
      if (!b || !tooltip) return;
      const rect = wrap.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      tooltip.innerHTML = `
        <strong>${escapeHtml(b.label)}</strong>
        <div class="tt-row"><span>Volume</span><span>${escapeHtml(fmtSatsShort(b.volumeSats))}</span></div>
        <div class="tt-row"><span>Trades</span><span>${b.trades} (${b.buyTrades}B / ${b.sellTrades}S)</span></div>
        <div class="tt-row"><span>Listed</span><span>${b.listedCount}</span></div>
        ${b.medianPremium !== null ? `<div class="tt-row"><span>Med. Prem</span><span>${escapeHtml(fmtPrem(b.medianPremium))}</span></div>` : ''}
        ${b.btcPrice !== null ? `<div class="tt-row"><span>BTC Price</span><span>${escapeHtml(fmtPriceLabel(b.btcPrice, d.priceCurrency))}</span></div>` : ''}
      `;
      tooltip.style.left = `${Math.max(85, Math.min(rect.width - 85, x))}px`;
      tooltip.style.top = `${Math.max(70, y)}px`;
      tooltip.hidden = false;
    });
    hit.addEventListener('mousemove', (ev) => {
      if (!tooltip || tooltip.hidden) return;
      const rect = wrap.getBoundingClientRect();
      tooltip.style.left = `${Math.max(85, Math.min(rect.width - 85, ev.clientX - rect.left))}px`;
      tooltip.style.top = `${Math.max(70, ev.clientY - rect.top)}px`;
    });
    hit.addEventListener('mouseleave', () => {
      if (tooltip) tooltip.hidden = true;
    });
  });
}

function renderHeatmapChart(d) {
  const wrap = $('st-heatmap-chart');
  const barsEl = $('st-hour-bars');
  const subEl = $('st-heatmap-subtitle');
  if (!wrap || !d.heatmap) return;

  const mode = state.statsHeatmapMode;
  const cells = d.heatmap.cells || [];
  const byHour = d.heatmap.byHour || [];
  const maxVal = Math.max(1, mode === 'trades' ? d.heatmap.maxCellTrades : d.heatmap.maxCellListed);

  // Peak hour for selected mode
  let peakH = null;
  for (const h of byHour) {
    const val = mode === 'trades' ? h.trades : h.listed;
    const best = peakH ? (mode === 'trades' ? peakH.trades : peakH.listed) : 0;
    if (val > 0 && (!peakH || val > best)) peakH = h;
  }

  if (subEl) {
    const peakStr = peakH
      ? `Busiest hour: ${String(peakH.hour).padStart(2, '0')}:00 (${mode === 'trades' ? `${peakH.trades} trades` : `${peakH.listed} listed`}) · ${d.timezone}`
      : `No ${mode === 'trades' ? 'settled trades' : 'listed orders'} in this range · ${d.timezone}`;
    subEl.textContent = peakStr;
  }

  const gridParts = ['<div class="stats-heatmap-grid">'];
  for (let day = 0; day < 7; day++) {
    gridParts.push(`<div class="stats-hm-day">${STATS_DAY_NAMES[day]}</div>`);
    for (let h = 0; h < 24; h++) {
      const cell = cells[day * 24 + h] || { trades: 0, listed: 0, volumeSats: 0 };
      const val = mode === 'trades' ? cell.trades : cell.listed;
      const alpha = val > 0 ? Math.max(0.2, Math.min(1, val / maxVal)) : 0;
      const style = alpha > 0 ? `style="background: rgba(146, 214, 79, ${alpha.toFixed(2)}); border-color: rgba(146, 214, 79, ${Math.min(1, alpha + 0.15).toFixed(2)});"` : '';
      const tip = `${STATS_DAY_NAMES[day]} ${String(h).padStart(2, '0')}:00 — ${cell.trades} settled, ${cell.listed} listed (${fmtSatsShort(cell.volumeSats)})`;
      gridParts.push(`<div class="stats-hm-cell" ${style} title="${escapeHtml(tip)}"></div>`);
    }
  }
  gridParts.push('</div><div class="stats-hm-hours"><div></div>');
  for (let h = 0; h < 24; h++) {
    const lbl = h % 3 === 0 || h === 23 ? String(h).padStart(2, '0') : '';
    gridParts.push(`<div class="stats-hm-hour-label">${lbl}</div>`);
  }
  gridParts.push('</div>');
  wrap.innerHTML = gridParts.join('');

  if (barsEl) {
    const maxHour = Math.max(1, ...byHour.map((h) => (mode === 'trades' ? h.trades : h.listed)));
    const modePeakDay =
      mode === 'trades'
        ? (d.heatmap.peakDayTrades ?? null)
        : (d.heatmap.peakDayListed ?? null);
    const peakDayStr =
      modePeakDay !== null ? `Busiest day: ${STATS_DAY_NAMES[modePeakDay]}` : '';
    const barItems = byHour
      .map((h) => {
        const val = mode === 'trades' ? h.trades : h.listed;
        const pct = val > 0 ? Math.max(10, Math.round((val / maxHour) * 100)) : 4;
        const isPeak = peakH && peakH.hour === h.hour && val > 0;
        const cls = val === 0 ? 'stats-hour-bar empty' : isPeak ? 'stats-hour-bar peak' : 'stats-hour-bar';
        const tip = `${String(h.hour).padStart(2, '0')}:00 — ${h.trades} settled, ${h.listed} listed (${fmtSatsShort(h.volumeSats)})`;
        return `<div class="${cls}" style="height: ${pct}%" title="${escapeHtml(tip)}"></div>`;
      })
      .join('');
    barsEl.innerHTML = `
      <div class="stats-hour-bars-title">
        <span>24h Distribution (00h–23h)</span>
        <span>${escapeHtml(peakDayStr)}</span>
      </div>
      <div class="stats-hour-bars-track">${barItems}</div>
    `;
  }
}

function renderPremiumChart(d) {
  const wrap = $('st-premium-chart');
  if (!wrap) return;
  const buckets = d.timeline || [];

  const allVals = [];
  buckets.forEach((b) => {
    if (b.medianPremium !== null) allVals.push(b.medianPremium);
    if (b.buyMedianPremium !== null) allVals.push(b.buyMedianPremium);
    if (b.sellMedianPremium !== null) allVals.push(b.sellMedianPremium);
  });

  if (allVals.length === 0) {
    wrap.innerHTML = '<div class="stats-empty-chart">No settled premium data in this range.</div>';
    return;
  }

  const W = 520;
  const H = 235;
  const padL = 48;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rawMin = Math.min(0, ...allVals);
  const rawMax = Math.max(0, ...allVals);
  const padRange = Math.max(1, (rawMax - rawMin) * 0.15);
  const minV = rawMin - padRange;
  const maxV = rawMax + padRange;
  const span = Math.max(1, maxV - minV);
  const toY = (v) => padT + plotH - ((v - minV) / span) * plotH;

  const lime = getCssVar('--lime', '#92D64F');
  const sell = getCssVar('--sell', '#FF8B8B');
  const teal = getCssVar('--teal', '#2DA69D');
  const grid = getCssVar('--border', 'rgba(255,255,255,0.08)');
  const muted = getCssVar('--text-secondary', '#8B97AD');

  const parts = [`<svg class="stats-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Premium trend chart">`];

  for (let i = 0; i <= 4; i++) {
    const v = maxV - (span * i) / 4;
    const y = toY(v);
    parts.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="${grid}" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="${muted}" font-family="var(--font-mono)">${v >= 0 ? '+' : ''}${v.toFixed(1)}%</text>`
    );
  }

  // Zero reference line
  const zeroY = toY(0);
  parts.push(
    `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + plotW}" y2="${zeroY.toFixed(1)}" stroke="${muted}" stroke-dasharray="4 4" stroke-opacity="0.55" stroke-width="1.2"/>`
  );

  const step = plotW / Math.max(1, buckets.length);
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 6));

  const drawSeries = (getter, color, width) => {
    const pts = buckets
      .map((b, i) => {
        const val = getter(b);
        return val !== null ? { i, val, label: b.label } : null;
      })
      .filter(Boolean);
    if (pts.length >= 2) {
      const poly = pts
        .map((pt) => `${(padL + pt.i * step + step / 2).toFixed(1)},${toY(pt.val).toFixed(1)}`)
        .join(' ');
      parts.push(
        `<polyline fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" points="${poly}"/>`
      );
    }
    pts.forEach((pt) => {
      const cx = padL + pt.i * step + step / 2;
      const cy = toY(pt.val);
      parts.push(
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.4" fill="${color}"><title>${escapeHtml(pt.label)}: ${escapeHtml(fmtPrem(pt.val))}</title></circle>`
      );
    });
  };

  drawSeries((b) => b.medianPremium, teal, 1.8);
  drawSeries((b) => b.buyMedianPremium, lime, 2.3);
  drawSeries((b) => b.sellMedianPremium, sell, 2.3);

  buckets.forEach((b, i) => {
    if (i % labelEvery === 0 || i === buckets.length - 1) {
      const cx = padL + i * step + step / 2;
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="10.5" fill="${muted}" font-family="var(--font-mono)">${escapeHtml(b.label)}</text>`
      );
    }
  });

  parts.push('</svg>');
  wrap.innerHTML = parts.join('');
}

function renderStatsSplitAndFunnel() {
  const d = state.statsData;
  if (!d) return;

  const splitEl = $('st-split-panel');
  if (splitEl) {
    const total = d.settled.totalTrades;
    const buyPct = total > 0 ? Math.round((d.settled.buyTrades / total) * 100) : 50;
    const sellPct = total > 0 ? 100 - buyPct : 50;
    const buyVol = (d.timeline || []).reduce((s, b) => s + (b.buyVolumeSats || 0), 0);
    const sellVol = (d.timeline || []).reduce((s, b) => s + (b.sellVolumeSats || 0), 0);
    splitEl.innerHTML = `
      <div class="stats-split-block">
        <div class="stats-split-labels">
          <span class="stats-split-buy-lbl">Buy ${total > 0 ? `${buyPct}%` : '—'} (${d.settled.buyTrades})</span>
          <span class="stats-split-sell-lbl">Sell ${total > 0 ? `${sellPct}%` : '—'} (${d.settled.sellTrades})</span>
        </div>
        <div class="stats-split-bar">
          <div class="stats-split-buy" style="width: ${total > 0 ? buyPct : 0}%"></div>
          <div class="stats-split-sell" style="width: ${total > 0 ? sellPct : 0}%"></div>
        </div>
        <div class="stats-split-metrics">
          <div class="stats-mini-box">
            <span>Buy Volume / Med. Premium</span>
            <strong>${escapeHtml(fmtSatsShort(buyVol))} · ${escapeHtml(fmtPrem(d.settled.buyMedianPremium))}</strong>
          </div>
          <div class="stats-mini-box">
            <span>Sell Volume / Med. Premium</span>
            <strong>${escapeHtml(fmtSatsShort(sellVol))} · ${escapeHtml(fmtPrem(d.settled.sellMedianPremium))}</strong>
          </div>
        </div>
      </div>
    `;
  }

  const funnelEl = $('st-funnel-panel');
  if (funnelEl) {
    const base = Math.max(1, d.listedCount, d.takenCount, d.settled.totalTrades);
    const rows = [
      {
        label: 'Listed Orders',
        count: d.listedCount,
        pctLabel: '100%',
        width: d.listedCount > 0 ? Math.round((d.listedCount / base) * 100) : 0,
        color: 'var(--teal)'
      },
      {
        label: 'Taken (In-Progress / Settled)',
        count: d.takenCount,
        pctLabel: d.listedCount > 0 ? `${((d.takenCount / d.listedCount) * 100).toFixed(1)}% of listed` : '—',
        width: d.takenCount > 0 ? Math.max(4, Math.round((d.takenCount / base) * 100)) : 0,
        color: 'var(--yellow)'
      },
      {
        label: 'Settled (Success)',
        count: d.settled.totalTrades,
        pctLabel:
          d.completionRate !== null
            ? `${d.completionRate.toFixed(1)}% of taken · ${d.fillRate !== null ? `${d.fillRate.toFixed(1)}%` : '—'} of listed`
            : '—',
        width: d.settled.totalTrades > 0 ? Math.max(4, Math.round((d.settled.totalTrades / base) * 100)) : 0,
        color: 'var(--lime)'
      }
    ];

    funnelEl.innerHTML = `<div class="stats-funnel-list">${rows
      .map(
        (r) => `
      <div class="stats-funnel-row">
        <div class="stats-funnel-head">
          <span>${escapeHtml(r.label)}</span>
          <strong>${r.count.toLocaleString('en-US')} <span style="font-weight: 400; color: var(--text-secondary); font-size: 12px;">(${escapeHtml(r.pctLabel)})</span></strong>
        </div>
        <div class="stats-funnel-track">
          <div class="stats-funnel-fill" style="width: ${r.width}%; background: ${r.color};"></div>
        </div>
      </div>`
      )
      .join('')}</div>`;
  }
}

function renderStatsTables() {
  const d = state.statsData;
  if (!d) return;

  // Currency table
  const cBody = $('st-currency-tbody');
  if (cBody) {
    const { key, dir } = state.statsCurrencySort;
    const totalVol = Math.max(1, d.settled.totalVolumeSats);
    const rows = Object.entries(d.settled.byCurrency || {}).map(([currency, info]) => ({
      currency,
      ...info
    }));

    rows.sort((a, b) => {
      const av = a[key] ?? -Infinity;
      const bv = b[key] ?? -Infinity;
      if (typeof av === 'string' && typeof bv === 'string') {
        return dir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      return dir === 'asc' ? Number(av) - Number(bv) : Number(bv) - Number(av);
    });

    if (rows.length === 0) {
      cBody.innerHTML = '<tr><td colspan="6" class="empty-cell">No settled trades in selected range.</td></tr>';
    } else {
      cBody.innerHTML = rows
        .map((r) => {
          const share = Math.round((r.volumeSats / totalVol) * 100);
          return `<tr>
            <td><span class="stats-curr-link" data-filter-curr="${escapeHtml(r.currency)}">${escapeHtml(r.currency)}</span></td>
            <td>${r.trades} <span style="color: var(--text-secondary); font-size: 11.5px;">(${r.buyTrades}B/${r.sellTrades}S)</span></td>
            <td class="mono">${escapeHtml(fmtSatsShort(r.volumeSats))}</td>
            <td class="mono">${escapeHtml(fmtFiatShort(r.volumeFiat, r.currency))}</td>
            <td class="mono">${escapeHtml(fmtPrem(r.medianPremium))}</td>
            <td><span class="stats-share-bar"><span class="stats-share-fill" style="width:${share}%"></span></span>${share}%</td>
          </tr>`;
        })
        .join('');
    }
  }

  // Node table
  const nBody = $('st-node-tbody');
  if (nBody) {
    const nodes = d.byNode || [];
    if (nodes.length === 0) {
      nBody.innerHTML = '<tr><td colspan="6" class="empty-cell">No node activity recorded for these filters.</td></tr>';
    } else {
      nBody.innerHTML = nodes
        .map((n) => {
          const up =
            n.healthPercent !== null
              ? `<span class="chip ${n.healthPercent >= 95 ? 'chip-lime' : 'chip-yellow'}">${n.healthPercent.toFixed(1)}%</span>`
              : '<span style="color: var(--text-secondary);">—</span>';
          return `<tr>
            <td><strong>${escapeHtml(n.name)}</strong><div class="mono" style="font-size: 11px; color: var(--text-secondary);">${escapeHtml((n.npub || n.pubkey).slice(0, 16))}…</div></td>
            <td>${n.trades} <span style="color: var(--text-secondary); font-size: 11.5px;">(${n.buyTrades}B/${n.sellTrades}S)</span></td>
            <td>${n.listedCount}</td>
            <td class="mono">${escapeHtml(fmtSatsShort(n.volumeSats))}</td>
            <td class="mono">${escapeHtml(fmtPrem(n.medianPremium))}</td>
            <td>${up}</td>
          </tr>`;
        })
        .join('');
    }
  }
}

async function downloadStatsArtifact(url, fallbackName, btn) {
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Exporting...';
  }
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 401) {
      showAuthGate('Your session expired. Sign in again.', false);
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Export failed (${res.status})`);
    }
    const blob = await res.blob();
    const disp = res.headers.get('Content-Disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : fallbackName;
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
    toast(`Downloaded ${filename}`);
  } catch (err) {
    toast(err.message || 'Export failed', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

function bindStatsEvents() {
  const pillsWrap = $('stats-range-pills');
  if (!pillsWrap) return;

  pillsWrap.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-range]');
    if (!btn) return;
    const range = btn.dataset.range;
    state.statsRange = range;
    pillsWrap.querySelectorAll('button[data-range]').forEach((b) => b.classList.toggle('active', b === btn));
    const customRow = $('stats-custom-dates');
    if (range === 'custom') {
      customRow.hidden = false;
      const tz = state.statsTimezone || 'UTC';
      const today = formatIsoDateInTimezone(Date.now(), tz);
      const weekAgo = formatIsoDateInTimezone(Date.now() - 7 * 86400_000, tz);
      if (!$('stats-from-date').value) $('stats-from-date').value = weekAgo;
      if (!$('stats-to-date').value) $('stats-to-date').value = today;
      state.statsFrom = $('stats-from-date').value;
      state.statsTo = $('stats-to-date').value;
    } else {
      customRow.hidden = true;
      loadStatsDashboard();
    }
  });

  $('stats-apply-custom-btn').addEventListener('click', () => {
    const from = $('stats-from-date').value;
    const to = $('stats-to-date').value;
    if (!from || !to) {
      toast('Select both From and To dates', true);
      return;
    }
    if (from > to) {
      toast('From date must be on or before To date', true);
      return;
    }
    const todayInTz = formatIsoDateInTimezone(Date.now(), state.statsTimezone || 'UTC');
    if (from > todayInTz) {
      toast('From date cannot be in the future', true);
      return;
    }
    state.statsFrom = from;
    state.statsTo = to;
    state.statsRange = 'custom';
    loadStatsDashboard();
  });

  $('stats-node-filter').addEventListener('change', (ev) => {
    state.statsNode = ev.target.value;
    loadStatsDashboard();
  });

  $('stats-side-filter').addEventListener('change', (ev) => {
    state.statsSide = ev.target.value;
    loadStatsDashboard();
  });

  $('stats-price-currency').addEventListener('change', (ev) => {
    state.statsPriceCurrency = ev.target.value;
    loadStatsDashboard();
  });

  $('stats-tz-filter').addEventListener('change', (ev) => {
    state.statsTimezone = ev.target.value;
    loadStatsDashboard();
  });

  $('stats-currency-chips').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-curr]');
    if (!btn) return;
    const curr = btn.dataset.curr;
    if (!curr) {
      state.statsCurrencies.clear();
    } else if (state.statsCurrencies.has(curr)) {
      state.statsCurrencies.delete(curr);
    } else {
      state.statsCurrencies.add(curr);
    }
    if (state.statsCurrencies.size === 1) {
      state.statsPriceCurrency = Array.from(state.statsCurrencies)[0];
    }
    loadStatsDashboard();
  });

  $('st-metric-toggle').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-metric]');
    if (!btn) return;
    state.statsChartMetric = btn.dataset.metric;
    $('st-metric-toggle').querySelectorAll('button[data-metric]').forEach((b) => b.classList.toggle('active', b === btn));
    if (state.statsData) renderVolumePriceChart(state.statsData);
  });

  $('st-show-btc-price').addEventListener('change', (ev) => {
    state.statsShowBtcPrice = Boolean(ev.target.checked);
    if (state.statsData) renderVolumePriceChart(state.statsData);
  });

  $('st-heatmap-mode').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-hmode]');
    if (!btn) return;
    state.statsHeatmapMode = btn.dataset.hmode;
    $('st-heatmap-mode').querySelectorAll('button[data-hmode]').forEach((b) => b.classList.toggle('active', b === btn));
    if (state.statsData) renderHeatmapChart(state.statsData);
  });

  $('st-currency-table').querySelector('thead').addEventListener('click', (ev) => {
    const th = ev.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    if (state.statsCurrencySort.key === key) {
      state.statsCurrencySort.dir = state.statsCurrencySort.dir === 'desc' ? 'asc' : 'desc';
    } else {
      state.statsCurrencySort = { key, dir: key === 'currency' ? 'asc' : 'desc' };
    }
    $('st-currency-table').querySelectorAll('th[data-sort]').forEach((el) => {
      el.classList.remove('sorted-asc', 'sorted-desc');
      if (el === th) el.classList.add(state.statsCurrencySort.dir === 'asc' ? 'sorted-asc' : 'sorted-desc');
    });
    renderStatsTables();
  });

  $('st-currency-tbody').addEventListener('click', (ev) => {
    const link = ev.target.closest('[data-filter-curr]');
    if (!link) return;
    const curr = link.dataset.filterCurr;
    state.statsCurrencies.clear();
    state.statsCurrencies.add(curr);
    state.statsPriceCurrency = curr;
    loadStatsDashboard();
  });

  $('stats-refresh-btn').addEventListener('click', () => loadStatsDashboard());

  $('stats-export-csv-btn').addEventListener('click', () => {
    downloadStatsArtifact(
      `/api/stats/export.csv?${buildStatsQueryParams({ mode: 'timeline' })}`,
      'mostrifier-stats.csv',
      $('stats-export-csv-btn')
    );
  });

  $('stats-export-offers-csv-btn').addEventListener('click', () => {
    downloadStatsArtifact(
      `/api/stats/export.csv?${buildStatsQueryParams({ mode: 'offers' })}`,
      'mostrifier-offers.csv',
      $('stats-export-offers-csv-btn')
    );
  });

  $('stats-export-png-btn').addEventListener('click', () => {
    const theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    downloadStatsArtifact(
      `/api/stats/card.png?${buildStatsQueryParams({ theme })}`,
      'mostrifier-stats-card.png',
      $('stats-export-png-btn')
    );
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadApp() {
  if (!state.appInitialized) {
    initNavigation();
    bindEvents();
    bindStatsEvents();
    state.appInitialized = true;
  }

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
    const tzOptionsHtml = meta.timezones
      .map((t) => `<option value="${escapeHtml(t.value)}">${escapeHtml(t.label)}</option>`)
      .join('');
    $('ds-timezone').innerHTML = tzOptionsHtml;
    $('ps-timezone').innerHTML = tzOptionsHtml;
    if ($('stats-tz-filter')) {
      $('stats-tz-filter').innerHTML = tzOptionsHtml;
      state.statsTimezone =
        state.statsTimezone ||
        config.periodicSummary?.timezone ||
        config.dailySummary?.timezone ||
        'UTC';
      $('stats-tz-filter').value = state.statsTimezone;
    }
    $('rm-wa-cc').innerHTML = meta.countries
      .map((c) => `<option value="${escapeHtml(c.dialCode)}">${c.flag} ${escapeHtml(c.name)} (${escapeHtml(c.dialCode)})</option>`)
      .join('');

    renderConfig();
    renderStatus();
    $('logs-console').innerHTML = '';
    logs.forEach(appendLog);
    await Promise.all([loadOrders(), loadNodes()]);
    showAppShell();
    initSSE();

    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      loadStatus().catch(() => {});
      loadOrders().catch(() => {});
    }, 15000);

    if (state.statsPollTimer) clearInterval(state.statsPollTimer);
    state.statsPollTimer = setInterval(() => {
      if (state.activeTab === 'stats' && document.visibilityState !== 'hidden') {
        scheduleSilentStatsRefresh(0);
      }
    }, 60000);
  } catch (err) {
    if ($('auth-gate').hidden) {
      toast(`Initialization error: ${err.message}`, true);
    }
  }
}

async function bootstrap() {
  initTheme();
  initAuthForm();

  try {
    const session = await api('/api/auth/session');
    if (session.version) {
      $('auth-version').textContent = `⚡ v${session.version}`;
    }
    state.authSetupRequired = Boolean(session.setupRequired);
    state.canChangePassword = Boolean(session.canChangePassword);
    if (session.authenticated) {
      await loadApp();
    } else {
      showAuthGate('', state.authSetupRequired);
    }
  } catch (err) {
    showAuthGate(err.message || 'Unable to reach Mostrifier');
  }
}

bootstrap();
