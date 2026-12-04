/**
 * PayFlow — Flat Dark FinTech Console Controller (Vanilla JS, Zero Frameworks)
 * Security invariant: JWT is stored strictly in memory (never localStorage or sessionStorage).
 */
(function () {
  'use strict';

  const API_BASE = '/api/v1';
  const LEDGER_POLL_MS = 30000;
  const BALANCE_ANIM_MS = 220; // Must stay strictly under 300ms

  // Strictly in-memory session & reactive UI state (lost cleanly on reload)
  const state = {
    token: null,
    role: null,
    username: null,
    userId: null,
    customerId: null,
    wallets: [],
    counterpartyWallets: {},
    transactions: [],
    fraudAlerts: [],
    fraudScore: 0,
    expandedAlerts: new Set(),
    highlightedTxnId: null,
    transferIdempotencyKey: null,
    transferPending: false,
    ledgerPollTimer: null,
    activeDialogOpener: null
  };

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function generateUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `idemp-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(amount, currency = 'INR') {
    const num = Number(amount || 0);
    const symbol = currency === 'USD' ? '$' : '₹';
    return `${symbol}${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function shortenHash(hash) {
    if (!hash) return 'Pending';
    const str = String(hash);
    if (str.length <= 16) return str;
    return `${str.slice(0, 8)}…${str.slice(-6)}`;
  }

  function announce(message) {
    const el = document.getElementById('sr-announcer');
    if (el) el.textContent = message;
  }

  function showError(elementId, cause, fix) {
    const el = document.getElementById(elementId);
    if (!el) return;
    el.innerHTML = `<strong>Cause:</strong> ${escapeHtml(cause)}<br><strong>Recommended fix:</strong> ${escapeHtml(fix)}`;
    el.hidden = false;
  }

  function clearError(elementId) {
    const el = document.getElementById(elementId);
    if (!el) return;
    el.hidden = true;
    el.innerHTML = '';
  }

  function recommendFixForStatus(status, message) {
    if (status === 401) return 'Sign out and sign back in to refresh your in-memory JWT.';
    if (status === 403) return 'Switch to an authorized role (such as compliance or wallet owner).';
    if (status === 409) return 'Modify an input field so a fresh Idempotency-Key is generated.';
    if (status === 400 && String(message).toLowerCase().includes('balance')) {
      return 'Reduce the transfer amount or deposit funds first.';
    }
    if (status === 400 && String(message).toLowerCase().includes('limit')) {
      return 'Lower the transfer amount below your remaining daily limit.';
    }
    return 'Verify input values and server connectivity, then retry.';
  }

  async function apiRequest(endpoint, { method = 'GET', body = null, headers = {} } = {}) {
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    if (state.token) {
      reqHeaders['Authorization'] = `Bearer ${state.token}`;
    }

    const res = await fetch(`${API_BASE}${endpoint}`, {
      method,
      headers: reqHeaders,
      body: body !== null ? JSON.stringify(body) : undefined
    });

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/pdf')) {
      if (!res.ok) {
        const err = new Error(`PDF request failed (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
      }
      return { res, blob: await res.blob(), data: null };
    }

    let data = null;
    try {
      data = await res.json();
    } catch (_) {}

    if (!res.ok) {
      const err = new Error(data?.message || `Request failed with HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    return { res, data };
  }

  // ============================================================================
  // ROLE VISIBILITY & AUTHENTICATION
  // ============================================================================
  function applyRoleVisibility(role) {
    document.querySelectorAll('[data-roles]').forEach((el) => {
      const allowed = String(el.dataset.roles || '')
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean);
      el.hidden = !allowed.includes(role);
    });

    const roleBadge = document.getElementById('current-role-badge');
    if (roleBadge) {
      roleBadge.textContent = role ? role.toUpperCase() : 'UNKNOWN';
    }

    const identityEl = document.getElementById('session-identity');
    if (identityEl) {
      identityEl.textContent = `Signed in as ${state.username || 'user'} · Role: ${role}`;
    }
  }

  function resetTransferIdempotencyKey() {
    state.transferIdempotencyKey = generateUuid();
    const display = document.getElementById('transfer-idempotency-display');
    if (display) {
      display.textContent = state.transferIdempotencyKey;
    }
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    clearError('login-error');

    const username = document.getElementById('login-username')?.value.trim();
    const password = document.getElementById('login-password')?.value || '';
    const submitBtn = document.getElementById('login-submit-btn');

    if (!username || !password) {
      showError('login-error', 'Username and password are required.', 'Enter demo credentials or click a quick-fill role button below.');
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Signing In...';
    }

    try {
      const { data } = await apiRequest('/auth/login', {
        method: 'POST',
        body: { username, password }
      });

      const sessionData = data.data || {};
      state.token = sessionData.accessToken;
      state.role = sessionData.role;
      state.username = username;
      state.userId = sessionData.userId;
      state.customerId = sessionData.customerId;
      state.counterpartyWallets = {};
      state.expandedAlerts.clear();
      state.highlightedTxnId = null;

      document.getElementById('login-screen').hidden = true;
      document.getElementById('app-shell').hidden = false;

      applyRoleVisibility(state.role);
      resetTransferIdempotencyKey();
      clearError('wallets-error');
      clearError('ledger-error');
      clearError('fraud-error');
      const fb = document.getElementById('transfer-feedback');
      if (fb) fb.hidden = true;
      const localEval = document.getElementById('role-local-fraud-eval');
      if (localEval) localEval.hidden = true;

      await initializeAuthenticatedWorkspace();
      document.getElementById('main-workspace')?.focus();
    } catch (err) {
      showError(
        'login-error',
        err.message || 'Authentication failed.',
        'Check username/password (all demo accounts use Password#2026) and retry.'
      );
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In';
      }
    }
  }

  function switchAuthMode(mode) {
    const isRegister = mode === 'register';
    const loginForm = document.getElementById('login-form');
    const regForm = document.getElementById('register-form');
    const tabSignin = document.getElementById('tab-signin');
    const tabRegister = document.getElementById('tab-register');

    clearError('login-error');
    if (loginForm) loginForm.hidden = isRegister;
    if (regForm) regForm.hidden = !isRegister;
    if (tabSignin) {
      tabSignin.classList.toggle('auth-tab-btn--active', !isRegister);
      tabSignin.setAttribute('aria-selected', isRegister ? 'false' : 'true');
    }
    if (tabRegister) {
      tabRegister.classList.toggle('auth-tab-btn--active', isRegister);
      tabRegister.setAttribute('aria-selected', isRegister ? 'true' : 'false');
    }
  }

  async function handleRegisterSubmit(event) {
    event.preventDefault();
    clearError('login-error');

    const fullName = document.getElementById('reg-fullname')?.value.trim();
    const username = document.getElementById('reg-username')?.value.trim();
    const email = document.getElementById('reg-email')?.value.trim();
    const password = document.getElementById('reg-password')?.value || '';
    const submitBtn = document.getElementById('register-submit-btn');

    if (!username || !email || password.length < 8) {
      showError(
        'login-error',
        'Valid username, email, and password (at least 8 characters) are required.',
        'Complete all registration fields and retry.'
      );
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating Account...';
    }

    try {
      const { data } = await apiRequest('/auth/register', {
        method: 'POST',
        body: { fullName, username, email, password }
      });

      const sessionData = data.data || {};
      state.token = sessionData.accessToken;
      state.role = sessionData.role;
      state.username = username;
      state.userId = sessionData.userId;
      state.customerId = sessionData.customerId;
      state.counterpartyWallets = {};
      state.expandedAlerts.clear();
      state.highlightedTxnId = null;

      document.getElementById('login-screen').hidden = true;
      document.getElementById('app-shell').hidden = false;

      applyRoleVisibility(state.role);
      resetTransferIdempotencyKey();
      await initializeAuthenticatedWorkspace();
      document.getElementById('main-workspace')?.focus();
    } catch (err) {
      showError(
        'login-error',
        err.message || 'Registration failed.',
        recommendFixForStatus(err.status, err.message)
      );
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create Customer Account';
      }
    }
  }

  async function handleDepositSubmit(event) {
    event.preventDefault();
    clearError('wallets-error');

    const walletId = Number(document.getElementById('transfer-source')?.value || state.wallets[0]?.walletId);
    const amount = Number(document.getElementById('deposit-amount')?.value);
    const rail = document.getElementById('deposit-rail')?.value.trim() || 'UPI 2.0 Instant';
    const btn = document.getElementById('btn-submit-deposit');
    const feedback = document.getElementById('deposit-feedback');

    if (!walletId || !Number.isFinite(amount) || amount <= 0) {
      showError('wallets-error', 'Valid wallet and positive deposit amount are required.', 'Enter a positive INR amount.');
      return;
    }

    if (btn) btn.disabled = true;
    try {
      const { data } = await apiRequest(`/wallets/${walletId}/deposit`, {
        method: 'POST',
        headers: { 'Idempotency-Key': generateUuid() },
        body: { amount, rail }
      });
      if (feedback) {
        feedback.className = 'alert-banner alert-banner--verified';
        feedback.textContent = `Deposited ${formatMoney(amount)} (${data.transaction?.ref || 'settled'}).`;
        feedback.hidden = false;
      }
      if (data.transaction?.id) {
        state.highlightedTxnId = data.transaction.id;
      }
      await Promise.all([loadWallets(), loadTransactions()]);
    } catch (err) {
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function logout() {
    if (state.ledgerPollTimer) {
      clearInterval(state.ledgerPollTimer);
      state.ledgerPollTimer = null;
    }

    state.token = null;
    state.role = null;
    state.username = null;
    state.userId = null;
    state.customerId = null;
    state.wallets = [];
    state.counterpartyWallets = {};
    state.transactions = [];
    state.fraudAlerts = [];
    state.expandedAlerts.clear();
    state.highlightedTxnId = null;
    state.transferIdempotencyKey = null;

    document.getElementById('app-shell').hidden = true;
    document.getElementById('login-screen').hidden = false;
    document.getElementById('login-form')?.reset();
    document.getElementById('register-form')?.reset();
    switchAuthMode('signin');
    clearError('login-error');
    document.getElementById('login-username')?.focus();
  }

  async function initializeAuthenticatedWorkspace() {
    if (state.ledgerPollTimer) {
      clearInterval(state.ledgerPollTimer);
      state.ledgerPollTimer = null;
    }

    switchLeftToolTab(state.role === 'compliance' ? 'vaults' : 'transfers');
    switchCenterToolTab('ledger');

    const tasks = [loadTransactions()];

    if (state.role === 'customer' || state.role === 'compliance') {
      tasks.push(loadWallets());
    } else {
      // Merchant role: show merchant-scoped empty state cleanly
      document.getElementById('wallets-loading').hidden = true;
      document.getElementById('wallets-list').innerHTML = '';
      document.getElementById('wallets-empty-msg').textContent =
        'Customer wallet directory is hidden for merchant role. Use the GST Invoice tool below or inspect payments in the ledger.';
      document.getElementById('wallets-empty').hidden = false;
    }

    if (state.role === 'compliance') {
      tasks.push(refreshLedgerIntegrity());
      tasks.push(loadFraudRadar());
      state.ledgerPollTimer = setInterval(refreshLedgerIntegrity, LEDGER_POLL_MS);
    } else {
      setLedgerBadgeState('neutral', 'Ledger verify (compliance role)');
      document.getElementById('fraud-loading').hidden = true;
      document.getElementById('fraud-alerts-list').innerHTML = '';
    }

    await Promise.all(tasks);
  }

  // ============================================================================
  // FEATURE 1: LEDGER INTEGRITY BADGE (GET /api/v1/ledger/verify)
  // ============================================================================
  function setLedgerBadgeState(variant, label) {
    const badge = document.getElementById('ledger-integrity-badge');
    const textEl = document.getElementById('ledger-integrity-text');
    if (!badge || !textEl) return;

    badge.className = `status-badge status-badge--${variant}`;
    textEl.textContent = label;
  }

  async function refreshLedgerIntegrity() {
    if (!state.token || state.role !== 'compliance') return;

    try {
      const { data } = await apiRequest('/ledger/verify');
      if (data && data.valid === true) {
        setLedgerBadgeState('verified', 'Ledger verified');
        announce('Ledger integrity verified.');
      } else if (data && data.valid === false) {
        const msg = `Chain broken at row #${data.firstBrokenId}`;
        setLedgerBadgeState('flagged', msg);
        announce(msg);
      } else {
        setLedgerBadgeState('flagged', 'Ledger verify returned unexpected response');
      }
    } catch (err) {
      setLedgerBadgeState('flagged', `Ledger check error: ${err.message}`);
    }
  }

  // ============================================================================
  // LEFT PANEL: WALLETS, ANIMATED BALANCE UPDATES (<300ms) & ROLE ACTIONS
  // ============================================================================
  function animateBalanceElement(el, fromVal, toVal, currency = 'INR') {
    if (!el) return;
    if (prefersReducedMotion() || fromVal === toVal) {
      el.textContent = formatMoney(toVal, currency);
      return;
    }

    const start = performance.now();
    function frame(now) {
      const elapsed = now - start;
      const progress = Math.min(1, elapsed / BALANCE_ANIM_MS);
      const eased = 1 - Math.pow(1 - progress, 2);
      const current = fromVal + (toVal - fromVal) * eased;
      el.textContent = formatMoney(current, currency);
      if (progress < 1) {
        requestAnimationFrame(frame);
      } else {
        el.textContent = formatMoney(toVal, currency);
      }
    }
    requestAnimationFrame(frame);
  }

  async function loadWallets(animatedTargets = null) {
    clearError('wallets-error');
    const loadingEl = document.getElementById('wallets-loading');
    const emptyEl = document.getElementById('wallets-empty');
    const listEl = document.getElementById('wallets-list');

    const prevBalances = new Map(state.wallets.map((w) => [w.walletId, Number(w.balance)]));
    if (state.wallets.length === 0) {
      loadingEl.hidden = false;
    }
    emptyEl.hidden = true;

    try {
      const { data } = await apiRequest('/wallets');
      const fetched = Array.isArray(data.data) ? data.data : [];
      state.wallets = fetched;

      // Keep customer wallet IDs synced across forms
      if (state.role === 'customer' && fetched.length > 0) {
        ['transfer-source', 'vault-wallet-id', 'lock-wallet-id', 'req-wallet-id'].forEach((id) => {
          const el = document.getElementById(id);
          if (el && !el.dataset.touched) {
            el.value = fetched[0].walletId;
          }
        });
      }

      renderWallets(prevBalances, animatedTargets);
    } catch (err) {
      listEl.innerHTML = '';
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      loadingEl.hidden = true;
    }
  }

  function renderWallets(prevBalances = new Map(), animatedTargets = null) {
    const listEl = document.getElementById('wallets-list');
    const emptyEl = document.getElementById('wallets-empty');

    const visibleWallets = [...state.wallets];
    // For customer role, include destination wallet balance snapshot so both balances animate on transfer
    Object.values(state.counterpartyWallets).forEach((cw) => {
      if (!visibleWallets.some((w) => w.walletId === cw.walletId)) {
        visibleWallets.push({ ...cw, isCounterpartySnapshot: true });
      }
    });

    if (visibleWallets.length === 0) {
      listEl.innerHTML = '';
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    listEl.innerHTML = visibleWallets.map((w) => {
      const statusVariant = w.status === 'ACTIVE' ? 'verified' : 'flagged';
      const isUpdated = animatedTargets && animatedTargets[w.walletId] !== undefined;
      const roleToggleBtn = state.role === 'compliance'
        ? `<button type="button" class="btn btn-secondary btn-sm btn-toggle-wallet" data-wallet-id="${w.walletId}" data-next-status="${w.status === 'ACTIVE' ? 'BLOCKED' : 'ACTIVE'}">
             ${w.status === 'ACTIVE' ? 'Block Wallet' : 'Activate Wallet'}
           </button>`
        : '';

      const subtitle = w.isCounterpartySnapshot
        ? `Counterparty Wallet #${w.walletId}`
        : `Wallet #${w.walletId} · ${escapeHtml(w.walletNumber)}`;

      return `
        <article class="wallet-card ${isUpdated ? 'wallet-card--updated' : ''}" data-wallet-card="${w.walletId}">
          <div class="wallet-card-top">
            <div>
              <div class="wallet-holder">${escapeHtml(w.cardHolder || `Wallet #${w.walletId}`)}</div>
              <div class="wallet-number">${subtitle}</div>
            </div>
            <span class="status-badge status-badge--${statusVariant}">${escapeHtml(w.status)}</span>
          </div>
          <div class="wallet-balance" id="wallet-bal-${w.walletId}">${formatMoney(w.balance, w.currency)}</div>
          <div class="wallet-meta">
            <span>Daily limit: ${formatMoney(w.dailyLimit, w.currency)}${Number(w.lockedAmount || 0) > 0 ? ` · Avail: ${formatMoney(w.availableBalance, w.currency)}` : ''}</span>
            ${roleToggleBtn}
          </div>
        </article>
      `;
    }).join('');

    visibleWallets.forEach((w) => {
      const balEl = document.getElementById(`wallet-bal-${w.walletId}`);
      if (!balEl) return;
      const customAnim = animatedTargets && animatedTargets[w.walletId];
      if (customAnim) {
        animateBalanceElement(balEl, customAnim.from, customAnim.to, w.currency);
      } else if (prevBalances.has(w.walletId)) {
        const oldBal = prevBalances.get(w.walletId);
        if (oldBal !== Number(w.balance)) {
          animateBalanceElement(balEl, oldBal, Number(w.balance), w.currency);
        }
      }
    });
  }

  async function toggleWalletStatus(walletId, nextStatus) {
    clearError('wallets-error');
    try {
      await apiRequest(`/wallets/${walletId}/status`, {
        method: 'POST',
        body: { status: nextStatus }
      });
      await loadWallets();
      announce(`Wallet ${walletId} status updated to ${nextStatus}`);
    } catch (err) {
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    }
  }

  async function handleTransferPreflight() {
    clearError('wallets-error');
    const card = document.getElementById('preflight-confirm-card');
    const pill = document.getElementById('preflight-status-pill');
    const metricsEl = document.getElementById('preflight-metrics');
    const reasonsEl = document.getElementById('preflight-reasons');
    const confirmBtn = document.getElementById('btn-confirm-send');
    const preflightBtn = document.getElementById('btn-preflight-transfer');

    const sourceWalletId = parseInt(document.getElementById('transfer-source')?.value, 10);
    const targetWalletId = parseInt(document.getElementById('transfer-target')?.value, 10);
    const amount = Number(document.getElementById('transfer-amount')?.value);

    if (!Number.isInteger(sourceWalletId) || !Number.isInteger(targetWalletId) || !Number.isFinite(amount) || amount <= 0) {
      showError('wallets-error', 'Valid source wallet ID, target wallet ID, and positive amount are required.', 'Check numeric inputs before running preflight.');
      return;
    }

    if (preflightBtn) preflightBtn.disabled = true;
    try {
      const { data } = await apiRequest('/transfers/preflight', {
        method: 'POST',
        body: { sourceWalletId, targetWalletId, amount }
      });

      if (pill) {
        pill.className = `status-badge status-badge--${data.allowed ? 'verified' : 'flagged'}`;
        pill.textContent = data.allowed ? 'ALLOWED' : 'BLOCKED';
      }
      if (metricsEl) {
        metricsEl.innerHTML = `
          <div class="metric-chip">Remaining Budget: ${formatMoney(data.remainingBudget)}</div>
          <div class="metric-chip">Projected Fraud: ${escapeHtml(data.projectedFraudScore)}/100</div>
          <div class="metric-chip">Daily Limit Exceeded: ${data.dailyLimitExceeded ? 'Yes' : 'No'}</div>
          <div class="metric-chip">Round-up Delta: ${formatMoney(data.roundUpDelta || 0)}</div>
        `;
      }
      if (reasonsEl) {
        const reasons = Array.isArray(data.reasons) ? data.reasons : [];
        if (reasons.length > 0) {
          reasonsEl.innerHTML = reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('');
          reasonsEl.hidden = false;
        } else {
          reasonsEl.innerHTML = '';
          reasonsEl.hidden = true;
        }
      }
      if (confirmBtn) confirmBtn.disabled = !data.allowed;
      if (card) card.hidden = false;
      announce(`Preflight complete: transfer is ${data.allowed ? 'allowed' : 'blocked'}.`);
    } catch (err) {
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      if (preflightBtn) preflightBtn.disabled = false;
    }
  }

  // Feature 3 + 4: Idempotent P2P Transfer with double-click lock & balance/row feedback
  async function handleTransferSubmit(event) {
    event.preventDefault();
    if (state.transferPending) return;

    clearError('wallets-error');
    const feedbackEl = document.getElementById('transfer-feedback');
    const submitBtn = document.getElementById('btn-submit-transfer');

    const sourceWalletId = parseInt(document.getElementById('transfer-source')?.value, 10);
    const targetWalletId = parseInt(document.getElementById('transfer-target')?.value, 10);
    const amount = Number(document.getElementById('transfer-amount')?.value);
    const note = document.getElementById('transfer-note')?.value.trim() || 'P2P Transfer';

    if (!Number.isInteger(sourceWalletId) || !Number.isInteger(targetWalletId) || !Number.isFinite(amount) || amount <= 0) {
      showError('wallets-error', 'Valid source wallet ID, target wallet ID, and positive amount are required.', 'Check numeric inputs before submitting.');
      return;
    }

    if (!state.transferIdempotencyKey) {
      resetTransferIdempotencyKey();
    }

    const prevSourceWallet = state.wallets.find((w) => w.walletId === sourceWalletId);
    const prevSourceBalance = prevSourceWallet ? Number(prevSourceWallet.balance) : 0;
    const prevTargetKnown = state.wallets.find((w) => w.walletId === targetWalletId) || state.counterpartyWallets[targetWalletId];
    const prevTargetBalance = prevTargetKnown
      ? Number(prevTargetKnown.balance)
      : null;

    state.transferPending = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
      submitBtn.textContent = 'Processing Transfer...';
    }

    try {
      const { res, data } = await apiRequest('/transfers', {
        method: 'POST',
        headers: {
          'Idempotency-Key': state.transferIdempotencyKey
        },
        body: {
          sourceWalletId,
          targetWalletId,
          amount,
          note
        }
      });

      const isReplayed = res.headers.get('Idempotent-Replayed') === 'true';

      if (feedbackEl) {
        feedbackEl.hidden = false;
        if (isReplayed) {
          feedbackEl.className = 'alert-banner alert-banner--accent';
          feedbackEl.textContent = 'Duplicate request blocked, original result returned';
          announce('Duplicate request blocked, original result returned.');
        } else {
          feedbackEl.className = 'alert-banner alert-banner--verified';
          feedbackEl.textContent = `Transfer completed (${data.transaction?.ref || 'settled'}). Edit inputs for a new Idempotency-Key.`;
          announce('Transfer completed.');
        }
      }

      if (data.sourceWallet && data.targetWallet) {
        const targetStartBalance = prevTargetBalance !== null
          ? prevTargetBalance
          : Math.max(0, Number(data.targetWallet.balance) - amount);

        state.counterpartyWallets[data.targetWallet.walletId] = {
          ...data.targetWallet
        };

        const animTargets = {
          [data.sourceWallet.walletId]: {
            from: isReplayed ? Number(data.sourceWallet.balance) : prevSourceBalance,
            to: Number(data.sourceWallet.balance)
          },
          [data.targetWallet.walletId]: {
            from: isReplayed ? Number(data.targetWallet.balance) : targetStartBalance,
            to: Number(data.targetWallet.balance)
          }
        };

        if (!isReplayed && data.transaction?.id) {
          state.highlightedTxnId = data.transaction.id;
        }

        await Promise.all([
          loadWallets(animTargets),
          loadTransactions()
        ]);
      }

    // Also show vault round-up notification when triggered on transfer
      if (data.vaultRoundUp && feedbackEl) {
        feedbackEl.textContent += ` · Saved ${formatMoney(data.vaultRoundUp.roundUpDelta)} round-up to Vault #${data.vaultRoundUp.vaultId}.`;
      }

      // Surface server-side fraudEvaluation notice when customer receives a flagged response
      if (data.fraudEvaluation && data.fraudEvaluation.flagged) {
        const localEval = document.getElementById('role-local-fraud-eval');
        if (localEval) {
          localEval.innerHTML = `
            <strong>Transfer Flagged (Risk Score: ${escapeHtml(data.fraudEvaluation.riskScore)}/100)</strong>
            <ul>${data.fraudEvaluation.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
          `;
          localEval.hidden = false;
        }
      }
    } catch (err) {
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      state.transferPending = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.removeAttribute('aria-busy');
        submitBtn.textContent = 'Submit P2P Transfer';
      }
    }
  }

  async function handleMerchantInvoiceSubmit(event) {
    event.preventDefault();
    clearError('wallets-error');
    const feedback = document.getElementById('merchant-feedback');
    const btn = document.getElementById('btn-generate-gst-pdf');

    const invoiceNumber = document.getElementById('gst-invoice-number')?.value.trim();
    const taxableAmount = Number(document.getElementById('gst-amount')?.value);
    const supplierStateCode = document.getElementById('gst-supplier-state')?.value.trim();
    const recipientStateCode = document.getElementById('gst-recipient-state')?.value.trim();
    const gstin = document.getElementById('gst-merchant-gstin')?.value.trim() || '29AABCA1234D1Z5';
    const customerName = document.getElementById('gst-customer-name')?.value.trim() || 'PayFlow Enterprise Client';
    const customerGstin = document.getElementById('gst-customer-gstin')?.value.trim() || null;
    const description = document.getElementById('gst-description')?.value.trim() || 'Merchant Settlement';

    if (btn) btn.disabled = true;
    try {
      const { blob } = await apiRequest('/invoices/gst', {
        method: 'POST',
        body: {
          invoiceNumber,
          taxableAmount,
          supplierStateCode,
          recipientStateCode,
          gstin,
          merchantName: 'AWS Cloud Infrastructure',
          customerName,
          customerGstin,
          description
        }
      });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${invoiceNumber || 'gst-invoice'}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      if (feedback) {
        feedback.className = 'alert-banner alert-banner--verified';
        feedback.textContent = `Downloaded ${invoiceNumber}.pdf (${supplierStateCode === recipientStateCode ? '9% CGST + 9% SGST' : '18% IGST'}).`;
        feedback.hidden = false;
      }
    } catch (err) {
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleDownloadByPaymentRef() {
    clearError('wallets-error');
    const feedback = document.getElementById('merchant-feedback');
    const ref = document.getElementById('gst-payment-ref')?.value.trim();
    if (!ref) {
      showError('wallets-error', 'Payment reference is required.', 'Enter a valid payment reference (e.g. PAY-SEED-1003).');
      return;
    }
    try {
      const { blob } = await apiRequest(`/invoices/${encodeURIComponent(ref)}/pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `INV-${ref}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      if (feedback) {
        feedback.className = 'alert-banner alert-banner--verified';
        feedback.textContent = `Downloaded INV-${ref}.pdf.`;
        feedback.hidden = false;
      }
    } catch (err) {
      showError('wallets-error', err.message, recommendFixForStatus(err.status, err.message));
    }
  }

  // ============================================================================
  // UNIQUE FEATURES: VAULTS, LOCKS, PAY REQUESTS, VPA/QR, GROUP SPLIT, RECON & DISPUTES
  // ============================================================================
  function switchLeftToolTab(tabKey) {
    document.querySelectorAll('#wallet-tool-tabs .subtab-btn').forEach((btn) => {
      const active = btn.dataset.leftTab === tabKey;
      btn.classList.toggle('subtab-btn--active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-left-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.leftPane !== tabKey;
    });
    if (tabKey === 'vaults') {
      loadWalletLocks();
    }
  }

  function switchCenterToolTab(tabKey) {
    document.querySelectorAll('#ledger-tool-tabs .subtab-btn').forEach((btn) => {
      const active = btn.dataset.centerTab === tabKey;
      btn.classList.toggle('subtab-btn--active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-center-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.centerPane !== tabKey;
    });
    if (tabKey === 'disputes') {
      loadDisputes();
    }
  }

  function renderVaultStatus(v) {
    const out = document.getElementById('vault-output');
    if (!out || !v) return;
    out.hidden = false;
    out.innerHTML = `
      <strong>Vault #${escapeHtml(v.id)} (Wallet #${escapeHtml(v.walletId)})</strong>
      <div>Saved: <span class="mono">${formatMoney(v.savedAmount, v.currency)}</span> / Goal: <span class="mono">${formatMoney(v.goalAmount, v.currency)}</span> (${escapeHtml(v.progressPercent)}%)</div>
      <div>Avg Round-Up / Day (30d): <span class="mono">${escapeHtml(v.averageRoundUpPerDay ?? 0)}</span></div>
      <div>Est. Completion: <span class="mono">${escapeHtml(v.estimatedCompletionDate || 'Pending round-up activity')}</span></div>
    `;
  }

  async function handleCreateVault(event) {
    event.preventDefault();
    const fb = document.getElementById('vault-feedback');
    const walletId = parseInt(document.getElementById('vault-wallet-id')?.value, 10);
    const goalAmount = Number(document.getElementById('vault-goal-amount')?.value);
    try {
      const { data } = await apiRequest('/vaults', {
        method: 'POST',
        body: { walletId, goalAmount }
      });
      const vault = data.data;
      const inspectInput = document.getElementById('vault-inspect-id');
      if (inspectInput) inspectInput.value = vault.id;
      const lockGoalInput = document.getElementById('lock-goal-vault-id');
      if (lockGoalInput && !lockGoalInput.value) lockGoalInput.value = vault.id;
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = `Created Vault #${vault.id} (Goal: ${formatMoney(vault.goalAmount)}).`;
        fb.hidden = false;
      }
      renderVaultStatus(vault);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleInspectVault() {
    const fb = document.getElementById('vault-feedback');
    const id = parseInt(document.getElementById('vault-inspect-id')?.value, 10);
    if (!Number.isInteger(id)) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = 'Enter a valid Vault ID to inspect.';
        fb.hidden = false;
      }
      return;
    }
    try {
      const { data } = await apiRequest(`/vaults/${id}`);
      renderVaultStatus(data.data);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function loadWalletLocks() {
    if (!state.token || (state.role !== 'customer' && state.role !== 'compliance')) return;
    const out = document.getElementById('locks-output');
    if (!out) return;
    try {
      const { data } = await apiRequest('/locks');
      const locks = Array.isArray(data.data) ? data.data : [];
      out.hidden = false;
      if (locks.length === 0) {
        out.textContent = 'No time-locked funds on your visible wallets.';
        return;
      }
      out.innerHTML = locks.map((l) => `
        <div>
          <strong>Lock #${escapeHtml(l.id)}</strong> (Wallet #${escapeHtml(l.walletId)}) ·
          <span class="mono">${formatMoney(l.amount)}</span> ·
          <span class="status-badge status-badge--${l.status === 'UNLOCKED' ? 'verified' : 'flagged'}">${escapeHtml(l.status)}</span>
          ${l.unlockAt ? `<span class="mono">Unlock: ${escapeHtml(l.unlockAt)}</span>` : ''}
          ${l.unlockOnGoalId ? `<span class="mono">Goal Vault #${escapeHtml(l.unlockOnGoalId)}</span>` : ''}
        </div>
      `).join('');
    } catch (_) {}
  }

  async function handleCreateLock(event) {
    event.preventDefault();
    const fb = document.getElementById('lock-feedback');
    const walletId = parseInt(document.getElementById('lock-wallet-id')?.value, 10);
    const amount = Number(document.getElementById('lock-amount')?.value);
    const unlockAt = document.getElementById('lock-unlock-at')?.value.trim() || null;
    const goalRaw = document.getElementById('lock-goal-vault-id')?.value.trim();
    const unlockOnGoalId = goalRaw ? parseInt(goalRaw, 10) : null;

    try {
      const { data } = await apiRequest('/locks', {
        method: 'POST',
        body: { walletId, amount, unlockAt, unlockOnGoalId }
      });
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = `Locked ${formatMoney(amount)} on Wallet #${walletId} (Avail: ${formatMoney(data.wallet.availableBalance)}).`;
        fb.hidden = false;
      }
      await Promise.all([loadWallets(), loadWalletLocks()]);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleReleaseDueLocks() {
    const fb = document.getElementById('lock-feedback');
    try {
      const { data } = await apiRequest('/locks/release-due', { method: 'POST', body: {} });
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = `Released ${data.releasedCount} due lock(s).`;
        fb.hidden = false;
      }
      await Promise.all([loadWallets(), loadWalletLocks(), loadTransactions()]);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  function renderPaymentRequestResult(reqObj) {
    const out = document.getElementById('request-output');
    if (!out || !reqObj) return;
    out.hidden = false;
    const payersHtml = Array.isArray(reqObj.payers) && reqObj.payers.length
      ? `<div><strong>Payers:</strong> ${reqObj.payers.map((p) => `Wallet #${escapeHtml(p.payerWalletId)} (${escapeHtml(p.txnRef)})`).join(', ')}</div>`
      : '<div>No payments recorded yet.</div>';
    out.innerHTML = `
      <div><strong>${escapeHtml(reqObj.id)}</strong> · <span class="status-badge status-badge--${reqObj.status === 'ACTIVE' || reqObj.status === 'PAID' ? 'verified' : 'flagged'}">${escapeHtml(reqObj.status)}</span></div>
      <div>Creator Wallet #${escapeHtml(reqObj.creatorWalletId)} · Amount: <span class="mono">${formatMoney(reqObj.amount, reqObj.currency)}</span></div>
      <div>Uses: <span class="mono">${escapeHtml(reqObj.uses)} / ${escapeHtml(reqObj.maxUses)}</span>${reqObj.expiresAt ? ` · Expires: ${escapeHtml(reqObj.expiresAt)}` : ''}</div>
      ${payersHtml}
    `;
  }

  async function handleCreatePaymentRequest(event) {
    event.preventDefault();
    const fb = document.getElementById('request-feedback');
    const walletId = parseInt(document.getElementById('req-wallet-id')?.value, 10);
    const amount = Number(document.getElementById('req-amount')?.value);
    const expiresInMinutes = document.getElementById('req-expires-mins')?.value ? Number(document.getElementById('req-expires-mins')?.value) : null;
    const maxUses = parseInt(document.getElementById('req-max-uses')?.value, 10) || 1;
    const description = document.getElementById('req-description')?.value.trim();

    try {
      const { data } = await apiRequest('/requests', {
        method: 'POST',
        body: { walletId, amount, expiresInMinutes, maxUses, description }
      });
      const reqObj = data.data;
      const lookupInput = document.getElementById('req-lookup-id');
      if (lookupInput) lookupInput.value = reqObj.id;
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = `Created link ${reqObj.id}.`;
        fb.hidden = false;
      }
      renderPaymentRequestResult(reqObj);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleLookupRequest() {
    const fb = document.getElementById('request-feedback');
    const id = document.getElementById('req-lookup-id')?.value.trim();
    if (!id) return;
    try {
      const { data } = await apiRequest(`/requests/${encodeURIComponent(id)}`);
      if (fb) fb.hidden = true;
      renderPaymentRequestResult(data.data);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handlePayRequest() {
    const fb = document.getElementById('request-feedback');
    const id = document.getElementById('req-lookup-id')?.value.trim();
    const payerWalletId = parseInt(document.getElementById('req-payer-wallet')?.value, 10);
    if (!id || !Number.isInteger(payerWalletId)) return;
    try {
      const { data } = await apiRequest(`/requests/${encodeURIComponent(id)}/pay`, {
        method: 'POST',
        headers: { 'Idempotency-Key': generateUuid() },
        body: { payerWalletId }
      });
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = data.message;
        fb.hidden = false;
      }
      renderPaymentRequestResult(data.request);
      await Promise.all([loadWallets(), loadTransactions()]);
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleVpaLookup() {
    const fb = document.getElementById('vpa-feedback');
    const out = document.getElementById('vpa-output');
    const vpa = document.getElementById('vpa-input')?.value.trim();
    try {
      const { data } = await apiRequest(`/addresses/${encodeURIComponent(vpa)}`);
      const rec = data.data;
      if (fb) fb.hidden = true;
      if (out) {
        out.hidden = false;
        out.innerHTML = `
          <div><strong>${escapeHtml(rec.vpa)}</strong> (${escapeHtml(rec.entityType)}) · <span class="status-badge status-badge--${rec.status === 'ACTIVE' ? 'verified' : 'flagged'}">${escapeHtml(rec.status)}</span></div>
          <div>Display Name: ${escapeHtml(rec.displayName)} · Wallet #${escapeHtml(rec.walletId)}</div>
          <div>State Code: <span class="mono">${escapeHtml(rec.stateCode)}</span>${rec.gstin ? ` · GSTIN: <span class="mono">${escapeHtml(rec.gstin)}</span>` : ''}</div>
        `;
      }
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleQrGenerate(event) {
    event.preventDefault();
    const fb = document.getElementById('vpa-feedback');
    const out = document.getElementById('vpa-output');
    const vpa = document.getElementById('vpa-input')?.value.trim();
    const amt = document.getElementById('vpa-amount')?.value.trim();
    const note = document.getElementById('vpa-note')?.value.trim();
    const params = new URLSearchParams();
    if (amt) params.set('amount', amt);
    if (note) params.set('note', note);
    const qs = params.toString() ? `?${params.toString()}` : '';
    try {
      const { data } = await apiRequest(`/addresses/${encodeURIComponent(vpa)}/qr${qs}`);
      if (fb) fb.hidden = true;
      if (out) {
        out.hidden = false;
        out.innerHTML = `
          <div><strong>QR Payload Ready</strong> (${escapeHtml(data.vpa)}${data.amount ? ` · ${formatMoney(data.amount, data.currency)}` : ''})</div>
          <code class="mono">${escapeHtml(data.payload)}</code>
        `;
      }
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleCreateGroup(event) {
    event.preventDefault();
    const fb = document.getElementById('group-feedback');
    const out = document.getElementById('group-output');
    const name = document.getElementById('group-name')?.value.trim();
    const currency = document.getElementById('group-currency')?.value.trim() || 'INR';
    const members = (document.getElementById('group-members')?.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const { data } = await apiRequest('/groups', {
        method: 'POST',
        body: { name, members, currency }
      });
      const g = data.data;
      const gIdInput = document.getElementById('group-id-input');
      const payerInput = document.getElementById('group-payer-id');
      if (gIdInput) gIdInput.value = g.id;
      if (payerInput && g.members[0]) payerInput.value = g.members[0].id;
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = `Created Group #${g.id}: ${g.name}.`;
        fb.hidden = false;
      }
      if (out) {
        out.hidden = false;
        out.innerHTML = `<strong>Members:</strong> ${g.members.map((m) => `#${m.id} ${escapeHtml(m.displayName)}`).join(', ')}`;
      }
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleAddGroupExpense() {
    const fb = document.getElementById('group-feedback');
    const groupId = parseInt(document.getElementById('group-id-input')?.value, 10);
    const paidByMemberId = parseInt(document.getElementById('group-payer-id')?.value, 10);
    const description = document.getElementById('group-exp-desc')?.value.trim();
    const totalAmount = Number(document.getElementById('group-exp-amount')?.value);
    try {
      await apiRequest(`/groups/${groupId}/expenses`, {
        method: 'POST',
        body: { paidByMemberId, description, totalAmount }
      });
      if (fb) {
        fb.className = 'alert-banner alert-banner--verified';
        fb.textContent = `Added expense "${description}" (${formatMoney(totalAmount)}). Click Compute Settlement next.`;
        fb.hidden = false;
      }
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  async function handleSettleGroup() {
    const fb = document.getElementById('group-feedback');
    const out = document.getElementById('group-output');
    const groupId = parseInt(document.getElementById('group-id-input')?.value, 10);
    try {
      const { data } = await apiRequest(`/groups/${groupId}/settlement`);
      if (fb) fb.hidden = true;
      if (out) {
        out.hidden = false;
        const paymentsHtml = data.payments.length
          ? `<ul>${data.payments.map((p) => `<li><strong>${escapeHtml(p.fromName)}</strong> pays <strong>${escapeHtml(p.toName)}</strong>: <span class="mono">${formatMoney(p.amount, data.currency)}</span></li>`).join('')}</ul>`
          : '<div>All balances settled (0 payments needed).</div>';
        out.innerHTML = `
          <div><strong>Minimal Settlement (${escapeHtml(data.payments.length)} transfer(s), max ${Math.max(0, data.memberCount - 1)})</strong></div>
          ${paymentsHtml}
        `;
      }
    } catch (err) {
      if (fb) {
        fb.className = 'alert-banner alert-banner--flagged';
        fb.textContent = err.message;
        fb.hidden = false;
      }
    }
  }

  const SAMPLE_RECON_CSV = [
    'reference,amount,date,status',
    'TXN-20261015-DEP01,500000.00,2026-11-29,SUCCESS',
    'TXN-20261015-XFER01,14500.00,2026-12-01,SUCCESS',
    'TXN-20261015-DEP01,500000.00,2026-11-29,SUCCESS',
    'TXN-EXT-99901,9250.00,2026-12-02,SUCCESS'
  ].join('\n');

  async function handleReconciliationUpload() {
    clearError('recon-error');
    const csvText = document.getElementById('recon-csv-text')?.value || '';
    const sumGrid = document.getElementById('recon-summary-grid');
    const out = document.getElementById('recon-output');
    if (!csvText.trim()) {
      showError('recon-error', 'CSV text is empty.', 'Click "Load Sample CSV" or select a .csv file first.');
      return;
    }

    try {
      const { data } = await apiRequest('/reconciliation/upload', {
        method: 'POST',
        body: { csv: csvText }
      });
      if (sumGrid) {
        sumGrid.hidden = false;
        sumGrid.innerHTML = `
          <div class="metric-chip">Matched: ${data.matched.length}</div>
          <div class="metric-chip">Amount Mismatch: ${data.amount_mismatch.length}</div>
          <div class="metric-chip">Missing Internal: ${data.missing_internal.length}</div>
          <div class="metric-chip">Missing External: ${data.missing_external.length}</div>
          <div class="metric-chip">Duplicates: ${data.duplicates.length}</div>
        `;
      }
      if (out) {
        out.hidden = false;
        const rows = [
          ...data.matched.map((r) => `<li>[MATCHED] ${escapeHtml(r.reference)} — ${formatMoney(r.amount)}</li>`),
          ...data.amount_mismatch.map((r) => `<li>[MISMATCH] ${escapeHtml(r.reference)} — CSV ${formatMoney(r.externalAmount)} vs Internal ${formatMoney(r.internalAmount)}</li>`),
          ...data.missing_internal.map((r) => `<li>[MISSING INTERNAL] ${escapeHtml(r.reference)} — ${formatMoney(r.externalAmount)}</li>`),
          ...data.missing_external.map((r) => `<li>[MISSING EXTERNAL] ${escapeHtml(r.reference)} — ${formatMoney(r.internalAmount)}</li>`),
          ...data.duplicates.map((r) => `<li>[DUPLICATE] ${escapeHtml(r.reference)} (row ${r.rowNumber})</li>`)
        ];
        out.innerHTML = `<ul>${rows.join('')}</ul>`;
      }
    } catch (err) {
      showError('recon-error', err.message, recommendFixForStatus(err.status, err.message));
    }
  }

  async function loadDisputes() {
    clearError('dispute-error');
    const listEl = document.getElementById('disputes-list');
    if (!listEl || !state.token) return;
    try {
      const { data } = await apiRequest('/disputes');
      const items = Array.isArray(data.data) ? data.data : [];
      if (items.length === 0) {
        listEl.innerHTML = '<div class="empty-state"><p>No disputes created yet.</p></div>';
        return;
      }
      listEl.innerHTML = items.map((d) => {
        const nextStates = (d.allowedNextStates || []).filter(
          (st) => state.role === 'compliance' || (st !== 'refunded' && st !== 'rejected')
        );
        return `
          <article class="fraud-card" style="border-left-color: var(--accent);">
            <div class="fraud-card-details" style="border-top: 0;">
              <div class="preflight-header">
                <strong>Dispute #${escapeHtml(d.id)} · TXN #${escapeHtml(d.transactionId)}</strong>
                <span class="status-badge status-badge--${d.status === 'refunded' ? 'verified' : d.status === 'rejected' ? 'flagged' : 'neutral'}">${escapeHtml(d.status)}</span>
              </div>
              <div>Reason: ${escapeHtml(d.reason)} · Amount: <span class="mono">${formatMoney(d.amount)}</span></div>
              <div class="fraud-actions">
                ${nextStates.map((st) => `
                  <button
                    type="button"
                    class="btn ${st === 'refunded' ? 'btn-verified' : st === 'rejected' ? 'btn-flagged' : 'btn-secondary'} btn-sm btn-transition-dispute"
                    data-dispute-id="${escapeHtml(d.id)}"
                    data-target-status="${escapeHtml(st)}"
                  >
                    Move to ${escapeHtml(st)}
                  </button>
                `).join('')}
              </div>
            </div>
          </article>
        `;
      }).join('');
    } catch (err) {
      showError('dispute-error', err.message, recommendFixForStatus(err.status, err.message));
    }
  }

  async function handleOpenDispute(event) {
    event.preventDefault();
    clearError('dispute-error');
    const transactionId = parseInt(document.getElementById('dispute-txn-id')?.value, 10);
    const reason = document.getElementById('dispute-reason')?.value.trim();
    try {
      await apiRequest('/disputes', {
        method: 'POST',
        body: { transactionId, reason }
      });
      await loadDisputes();
    } catch (err) {
      showError('dispute-error', err.message, recommendFixForStatus(err.status, err.message));
    }
  }

  async function handleTransitionDispute(disputeId, targetStatus) {
    clearError('dispute-error');
    try {
      await apiRequest(`/disputes/${disputeId}/transition`, {
        method: 'POST',
        body: { targetStatus }
      });
      await Promise.all([loadDisputes(), loadWallets(), loadTransactions()]);
    } catch (err) {
      showError('dispute-error', err.message, recommendFixForStatus(err.status, err.message));
    }
  }

  // ============================================================================
  // CENTER PANEL: TRANSACTION LEDGER, LOCKED FX TOOLTIP & KEYBOARD NAV
  // ============================================================================
  async function loadTransactions() {
    clearError('ledger-error');
    const loadingEl = document.getElementById('ledger-loading');
    const tbody = document.getElementById('ledger-tbody');

    if (state.transactions.length === 0) {
      loadingEl.hidden = false;
    }

    try {
      const { data } = await apiRequest('/transactions');
      state.transactions = Array.isArray(data.data) ? data.data : [];
      renderTransactions();
    } catch (err) {
      tbody.innerHTML = '';
      showError('ledger-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      loadingEl.hidden = true;
    }
  }

  function renderTransactions() {
    const tbody = document.getElementById('ledger-tbody');
    const emptyEl = document.getElementById('ledger-empty');
    const wrapEl = document.getElementById('ledger-table-wrap');
    const filterVal = (document.getElementById('ledger-filter')?.value || '').trim().toLowerCase();

    const filtered = state.transactions.filter((tx) => {
      if (!filterVal) return true;
      return `${tx.ref} ${tx.type} ${tx.counterparty || ''} ${tx.status}`.toLowerCase().includes(filterVal);
    });

    if (filtered.length === 0) {
      tbody.innerHTML = '';
      wrapEl.hidden = true;
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    wrapEl.hidden = false;

    tbody.innerHTML = filtered.map((tx, idx) => {
      const isCredit = tx.type === 'DEPOSIT' || tx.type === 'TRANSFER_CREDIT' || tx.type === 'REFUND';
      const isHighlighted = state.highlightedTxnId !== null && tx.id === state.highlightedTxnId;
      const currency = tx.currency || 'INR';
      const fxRate = Number(tx.fxRate || 1).toFixed(4);
      const fxLabel = `1 ${currency} = ${fxRate} INR`;
      const rowHash = tx.rowHash || '';
      const shortHash = shortenHash(rowHash);
      const statusCls = tx.status === 'SUCCESS' ? 'verified' : tx.status === 'FAILED' ? 'flagged' : 'neutral';

      return `
        <tr
          class="ledger-row ${isHighlighted ? 'ledger-row--highlight' : ''}"
          tabindex="0"
          data-tx-id="${tx.id}"
          data-row-index="${idx}"
          aria-label="Transaction ${escapeHtml(tx.ref)}, ${escapeHtml(tx.type)}, ${formatMoney(tx.amount, currency)}"
        >
          <td class="mono">${escapeHtml(tx.ref)}</td>
          <td>${escapeHtml(tx.type)}</td>
          <td class="${isCredit ? 'tx-amount-credit' : 'tx-amount-debit'}">
            ${isCredit ? '+' : '-'}${formatMoney(tx.amount, currency)}
          </td>
          <td>
            <span class="tooltip-host">
              <span
                class="fx-pill"
                tabindex="0"
                title="Locked at transaction time (${fxLabel})"
                aria-describedby="fx-tip-${tx.id}"
              >${escapeHtml(fxLabel)}</span>
              <span id="fx-tip-${tx.id}" role="tooltip" class="tooltip-bubble">
                Locked at transaction time: rate fixed when settled on ledger
              </span>
            </span>
          </td>
          <td>
            <span class="tooltip-host">
              <span
                class="hash-pill"
                tabindex="0"
                title="${escapeHtml(rowHash || 'Unavailable')}"
                aria-describedby="hash-tip-${tx.id}"
              >${escapeHtml(shortHash)}</span>
              <span id="hash-tip-${tx.id}" role="tooltip" class="tooltip-bubble">
                row_hash: ${escapeHtml(rowHash || 'Unavailable')}
              </span>
            </span>
          </td>
          <td><span class="status-badge status-badge--${statusCls}">${escapeHtml(tx.status)}</span></td>
        </tr>
      `;
    }).join('');
  }

  function openTransactionDialog(txId, openerEl) {
    const tx = state.transactions.find((t) => t.id === Number(txId));
    const dialog = document.getElementById('tx-detail-dialog');
    const bodyEl = document.getElementById('tx-detail-body');
    if (!tx || !dialog || !bodyEl) return;

    state.activeDialogOpener = openerEl || document.activeElement;
    const currency = tx.currency || 'INR';
    const fxRate = Number(tx.fxRate || 1).toFixed(4);

    bodyEl.innerHTML = `
      <dt>Transaction ID</dt><dd class="mono">${escapeHtml(tx.id)}</dd>
      <dt>Reference</dt><dd class="mono">${escapeHtml(tx.ref)}</dd>
      <dt>Type</dt><dd>${escapeHtml(tx.type)}</dd>
      <dt>Amount</dt><dd class="mono">${formatMoney(tx.amount, currency)}</dd>
      <dt>Locked FX Rate</dt><dd class="mono">1 ${escapeHtml(currency)} = ${fxRate} INR (fixed at transaction time)</dd>
      <dt>Counterparty</dt><dd>${escapeHtml(tx.counterparty || '—')}</dd>
      <dt>Status</dt><dd>${escapeHtml(tx.status)}</dd>
      <dt>Created At</dt><dd class="mono">${escapeHtml(tx.createdAt || tx.timestamp || '—')}</dd>
      <dt>Row Hash</dt><dd class="mono">${escapeHtml(tx.rowHash || '—')}</dd>
      <dt>Prev Hash</dt><dd class="mono">${escapeHtml(tx.prevHash || '—')}</dd>
    `;

    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', 'open');
    }
  }

  function closeTransactionDialog() {
    const dialog = document.getElementById('tx-detail-dialog');
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
    if (state.activeDialogOpener && typeof state.activeDialogOpener.focus === 'function') {
      state.activeDialogOpener.focus();
    }
  }

  function handleLedgerKeyDown(event) {
    const row = event.target.closest('tr.ledger-row');
    if (!row) return;

    const rows = Array.from(document.querySelectorAll('#ledger-tbody tr.ledger-row'));
    const currentIndex = rows.indexOf(row);
    if (currentIndex === -1) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = rows[Math.min(rows.length - 1, currentIndex + 1)];
      if (next) next.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = rows[Math.max(0, currentIndex - 1)];
      if (prev) prev.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (rows[0]) rows[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      if (rows[rows.length - 1]) rows[rows.length - 1].focus();
    } else if (event.key === 'Enter' && event.target === row) {
      event.preventDefault();
      openTransactionDialog(row.dataset.txId, row);
    }
  }

  // ============================================================================
  // RIGHT PANEL: FRAUD RADAR (COMPLIANCE EXPAND & APPROVE / LOCK)
  // ============================================================================
  async function loadFraudRadar() {
    if (!state.token || state.role !== 'compliance') return;

    clearError('fraud-error');
    const loadingEl = document.getElementById('fraud-loading');
    const emptyEl = document.getElementById('fraud-empty');
    const listEl = document.getElementById('fraud-alerts-list');

    if (state.fraudAlerts.length === 0) {
      loadingEl.hidden = false;
    }
    emptyEl.hidden = true;

    try {
      const { data } = await apiRequest('/fraud/radar');
      state.fraudScore = Number(data.fraudScore || 0);
      state.fraudAlerts = Array.isArray(data.alerts) ? data.alerts : [];
      renderFraudRadar();
    } catch (err) {
      listEl.innerHTML = '';
      showError('fraud-error', err.message, recommendFixForStatus(err.status, err.message));
    } finally {
      loadingEl.hidden = true;
    }
  }

  function renderFraudRadar() {
    const scoreEl = document.getElementById('fraud-peak-score');
    const listEl = document.getElementById('fraud-alerts-list');
    const emptyEl = document.getElementById('fraud-empty');

    if (scoreEl) {
      scoreEl.textContent = `Score: ${state.fraudScore}`;
      scoreEl.className = `score-pill ${state.fraudScore > 0 ? 'score-pill--flagged' : 'score-pill--verified'}`;
    }

    if (state.fraudAlerts.length === 0) {
      listEl.innerHTML = '';
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    listEl.innerHTML = state.fraudAlerts.map((alert) => {
      const isExpanded = state.expandedAlerts.has(alert.id);
      const reasons = Array.isArray(alert.reasons) && alert.reasons.length
        ? alert.reasons
        : [alert.details || 'Flagged by per-user statistical baseline'];
      const m = alert.metrics || {};

      return `
        <article class="fraud-card" data-alert-card="${escapeHtml(alert.id)}">
          <button
            type="button"
            class="fraud-expand-btn"
            data-alert-toggle="${escapeHtml(alert.id)}"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
            aria-controls="fraud-details-${escapeHtml(alert.id)}"
          >
            <span class="fraud-card-summary">
              <span class="fraud-card-title">${escapeHtml(alert.title || 'Behavioral Anomaly')}</span>
              <span class="fraud-card-ref">${escapeHtml(alert.id)} · ${escapeHtml(alert.txnRef || `TXN #${alert.transactionId}`)}</span>
            </span>
            <span class="score-pill score-pill--flagged">${escapeHtml(alert.riskScore)}/100</span>
          </button>

          <div
            id="fraud-details-${escapeHtml(alert.id)}"
            class="fraud-card-details"
            ${isExpanded ? '' : 'hidden'}
          >
            <div>
              <strong>Reasons (${escapeHtml(alert.decision || 'FLAGGED')}):</strong>
              <ul class="fraud-reasons">
                ${reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
              </ul>
            </div>

            <div class="metrics-grid" aria-label="Statistical metrics used">
              <div class="metric-chip">30d Mean: ${formatMoney(m.meanAmount || 0)}</div>
              <div class="metric-chip">Std Dev: ${formatMoney(m.stdDevAmount || 0)}</div>
              <div class="metric-chip">3σ Limit: ${formatMoney(m.threeSigmaThreshold || 0)}</div>
              <div class="metric-chip">Z-Score: ${m.zScore === null || m.zScore === undefined ? 'N/A' : escapeHtml(m.zScore)}</div>
              <div class="metric-chip">10m Count: ${escapeHtml(m.transfersIn10Min ?? 0)} / ${escapeHtml(m.velocityLimit ?? 5)}</div>
              <div class="metric-chip">Samples: ${escapeHtml(m.sampleCount ?? 0)}</div>
            </div>

            <div class="fraud-actions">
              <button
                type="button"
                class="btn btn-verified btn-sm btn-resolve-fraud"
                data-alert-id="${escapeHtml(alert.id)}"
                data-resolution="APPROVED"
              >
                Approve
              </button>
              <button
                type="button"
                class="btn btn-flagged btn-sm btn-resolve-fraud"
                data-alert-id="${escapeHtml(alert.id)}"
                data-resolution="LOCKED"
              >
                Lock
              </button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  async function resolveFraudAlert(alertId, resolution, triggerBtn) {
    clearError('fraud-error');
    const card = triggerBtn?.closest('.fraud-card');
    card?.querySelectorAll('.btn-resolve-fraud').forEach((b) => {
      b.disabled = true;
    });

    try {
      await apiRequest('/fraud/resolve', {
        method: 'POST',
        body: { alertId, resolution }
      });
      state.expandedAlerts.delete(alertId);
      await loadFraudRadar();
      announce(`Fraud alert ${alertId} resolved as ${resolution}.`);
    } catch (err) {
      showError('fraud-error', err.message, recommendFixForStatus(err.status, err.message));
      card?.querySelectorAll('.btn-resolve-fraud').forEach((b) => {
        b.disabled = false;
      });
    }
  }

  // ============================================================================
  // MOBILE BOTTOM TAB BAR (< 768px)
  // ============================================================================
  function switchMobilePanel(panelKey) {
    document.querySelectorAll('.panel[data-panel]').forEach((panel) => {
      panel.classList.toggle('panel--active', panel.dataset.panel === panelKey);
    });
    document.querySelectorAll('.tabbar-btn[data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === panelKey;
      btn.classList.toggle('tabbar-btn--active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  // ============================================================================
  // EVENT WIRING & BOOTSTRAP
  // ============================================================================
  function bindEvents() {
    document.getElementById('tab-signin')?.addEventListener('click', () => switchAuthMode('signin'));
    document.getElementById('tab-register')?.addEventListener('click', () => switchAuthMode('register'));
    document.getElementById('login-form')?.addEventListener('submit', handleLoginSubmit);
    document.getElementById('register-form')?.addEventListener('submit', handleRegisterSubmit);

    document.querySelectorAll('[data-demo-user]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchAuthMode('signin');
        const userEl = document.getElementById('login-username');
        const passEl = document.getElementById('login-password');
        if (userEl) userEl.value = btn.dataset.demoUser || '';
        if (passEl) passEl.value = btn.dataset.demoPass || '';
        clearError('login-error');
        userEl?.focus();
      });
    });

    document.getElementById('btn-logout')?.addEventListener('click', logout);
    document.getElementById('btn-verify-ledger')?.addEventListener('click', refreshLedgerIntegrity);
    document.getElementById('btn-refresh-wallets')?.addEventListener('click', () => loadWallets());
    document.getElementById('btn-wallets-empty-action')?.addEventListener('click', () => {
      if (state.role === 'merchant') {
        document.getElementById('gst-invoice-number')?.focus();
      } else {
        loadWallets();
      }
    });

    document.getElementById('btn-refresh-ledger')?.addEventListener('click', loadTransactions);
    document.getElementById('btn-ledger-empty-action')?.addEventListener('click', () => {
      const filterEl = document.getElementById('ledger-filter');
      if (filterEl) filterEl.value = '';
      loadTransactions();
    });
    document.getElementById('ledger-filter')?.addEventListener('input', renderTransactions);

    document.getElementById('btn-refresh-fraud')?.addEventListener('click', loadFraudRadar);
    document.getElementById('btn-fraud-empty-action')?.addEventListener('click', loadFraudRadar);

    document.getElementById('transfer-form')?.addEventListener('submit', handleTransferSubmit);
    document.getElementById('btn-preflight-transfer')?.addEventListener('click', handleTransferPreflight);
    document.getElementById('btn-confirm-send')?.addEventListener('click', (e) => {
      document.getElementById('preflight-confirm-card').hidden = true;
      handleTransferSubmit(e);
    });
    document.getElementById('btn-dismiss-preflight')?.addEventListener('click', () => {
      document.getElementById('preflight-confirm-card').hidden = true;
    });
    document.getElementById('deposit-form')?.addEventListener('submit', handleDepositSubmit);
    ['transfer-source', 'transfer-target', 'transfer-amount', 'transfer-note'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', (e) => {
        if (id === 'transfer-source') e.target.dataset.touched = '1';
        const pfCard = document.getElementById('preflight-confirm-card');
        if (pfCard) pfCard.hidden = true;
        resetTransferIdempotencyKey();
      });
    });

    document.getElementById('merchant-invoice-form')?.addEventListener('submit', handleMerchantInvoiceSubmit);
    document.getElementById('btn-download-payment-pdf')?.addEventListener('click', handleDownloadByPaymentRef);

    document.getElementById('wallet-tool-tabs')?.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('[data-left-tab]');
      if (tabBtn) switchLeftToolTab(tabBtn.dataset.leftTab);
    });
    document.getElementById('ledger-tool-tabs')?.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('[data-center-tab]');
      if (tabBtn) switchCenterToolTab(tabBtn.dataset.centerTab);
    });

    document.getElementById('vault-create-form')?.addEventListener('submit', handleCreateVault);
    document.getElementById('btn-inspect-vault')?.addEventListener('click', handleInspectVault);
    document.getElementById('lock-create-form')?.addEventListener('submit', handleCreateLock);
    document.getElementById('btn-refresh-locks')?.addEventListener('click', loadWalletLocks);
    document.getElementById('btn-release-due-locks')?.addEventListener('click', handleReleaseDueLocks);

    document.getElementById('request-create-form')?.addEventListener('submit', handleCreatePaymentRequest);
    document.getElementById('btn-lookup-request')?.addEventListener('click', handleLookupRequest);
    document.getElementById('btn-pay-request')?.addEventListener('click', handlePayRequest);

    document.getElementById('vpa-qr-form')?.addEventListener('submit', handleQrGenerate);
    document.getElementById('btn-lookup-vpa')?.addEventListener('click', handleVpaLookup);

    document.getElementById('group-create-form')?.addEventListener('submit', handleCreateGroup);
    document.getElementById('btn-add-group-expense')?.addEventListener('click', handleAddGroupExpense);
    document.getElementById('btn-settle-group')?.addEventListener('click', handleSettleGroup);

    document.getElementById('btn-load-sample-recon')?.addEventListener('click', () => {
      const el = document.getElementById('recon-csv-text');
      if (el) el.value = SAMPLE_RECON_CSV;
    });
    document.getElementById('recon-file-input')?.addEventListener('change', (e) => {
      const file = e.target?.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const el = document.getElementById('recon-csv-text');
        if (el) el.value = String(reader.result || '');
      };
      reader.readAsText(file);
    });
    document.getElementById('btn-upload-recon')?.addEventListener('click', handleReconciliationUpload);

    document.getElementById('dispute-create-form')?.addEventListener('submit', handleOpenDispute);
    document.getElementById('btn-refresh-disputes')?.addEventListener('click', loadDisputes);
    document.getElementById('disputes-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-transition-dispute');
      if (btn) handleTransitionDispute(Number(btn.dataset.disputeId), btn.dataset.targetStatus);
    });

    document.getElementById('wallets-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-toggle-wallet');
      if (!btn) return;
      toggleWalletStatus(Number(btn.dataset.walletId), btn.dataset.nextStatus);
    });

    const ledgerTbody = document.getElementById('ledger-tbody');
    ledgerTbody?.addEventListener('keydown', handleLedgerKeyDown);
    ledgerTbody?.addEventListener('click', (e) => {
      if (e.target.closest('.fx-pill') || e.target.closest('.hash-pill')) return;
      const row = e.target.closest('tr.ledger-row');
      if (row) openTransactionDialog(row.dataset.txId, row);
    });

    document.getElementById('btn-close-dialog')?.addEventListener('click', closeTransactionDialog);
    document.getElementById('tx-detail-dialog')?.addEventListener('cancel', (e) => {
      e.preventDefault();
      closeTransactionDialog();
    });

    document.getElementById('fraud-alerts-list')?.addEventListener('click', (e) => {
      const toggleBtn = e.target.closest('.fraud-expand-btn');
      if (toggleBtn) {
        const alertId = toggleBtn.dataset.alertToggle;
        if (state.expandedAlerts.has(alertId)) {
          state.expandedAlerts.delete(alertId);
        } else {
          state.expandedAlerts.add(alertId);
        }
        renderFraudRadar();
        return;
      }

      const resolveBtn = e.target.closest('.btn-resolve-fraud');
      if (resolveBtn) {
        resolveFraudAlert(resolveBtn.dataset.alertId, resolveBtn.dataset.resolution, resolveBtn);
      }
    });

    document.getElementById('mobile-tabbar')?.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('.tabbar-btn[data-tab]');
      if (tabBtn) switchMobilePanel(tabBtn.dataset.tab);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindEvents);
  } else {
    bindEvents();
  }
})();
