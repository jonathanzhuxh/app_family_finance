import { clearSession, readSession } from '/family/session.js?v=2';
import { deriveFamilyTokenKey, loadFamilyWriteToken } from '/family/write-token.js?v=1';
import {
  FamilyGitHubStore,
  hydrateFinanceDb,
  loadSqlJs,
  parseJsonl,
  queryRows,
} from '/family/family-db.js?v=1';
import {
  ACCOUNT_TYPE_MAP,
  ACCOUNT_TYPES,
  TX_KIND_LABELS,
  buildFxMap,
  buildTrendSeries,
  evaluateBudgets,
  formatMoney,
  isRecurringPostedInMonth,
  ledgerShardPath,
  makeId,
  nowTimeHm,
  shiftYearMonth,
  summarizeNetWorth,
  toSgd,
  todayIsoDate,
  transactionsToCsv,
} from './finance-model.js?v=1';

const el = (id) => document.getElementById(id);

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

const currentYm = todayIsoDate().slice(0, 7);

const state = {
  member: 'Z',
  store: null,
  SQL: null,
  db: null,
  config: null,
  events: [],
  activeTab: 'ledger',
  ledgerMonth: currentYm,
  ledgerAllMonths: false,
  filters: { search: '', kind: 'all', account: 'all', category: 'all', member: 'all' },
  accountOwnerFilter: 'all',
  showArchivedAccounts: false,
  reportMode: 'month',
  reportMonth: currentYm,
  reportYear: currentYm.slice(0, 4),
  settingsCatKind: 'expense',
  editingTxId: null,
  txKind: 'expense',
  editingAccountId: null,
  editingCategoryId: null,
  editingBudgetId: null,
  editingRecurringId: null,
  syncing: false,
};

let toastTimer = null;

function showToast(message, isError = false) {
  const t = el('statusToast');
  t.textContent = message;
  t.classList.toggle('error', isError);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function setSyncStatus(mode, text) {
  const pill = el('syncPill');
  pill.className = 'sync-pill';
  if (mode) pill.classList.add(mode);
  pill.textContent = text;
}

function showAuthError(message, { showSettings = false } = {}) {
  el('appLoading').classList.add('hidden');
  el('financeApp').classList.add('hidden');
  el('appErrorText').textContent = message;
  el('appErrorSettingsLink').classList.toggle('hidden', !showSettings);
  el('appError').classList.remove('hidden');
}

function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ============================================================================
// SQLite Hydration & Derived Queries
// ============================================================================

function rehydrateDb() {
  if (!state.SQL || !state.config) return;
  if (state.db) {
    try { state.db.close(); } catch {}
  }
  state.db = hydrateFinanceDb(state.SQL, state.config, state.events);
}

function getFxMap() {
  return buildFxMap(state.config?.fx_rates || []);
}

function getAccountMap() {
  return new Map((state.config?.accounts || []).map((a) => [a.id, a]));
}

function getCategoryMap() {
  return new Map((state.config?.categories || []).map((c) => [c.id, c]));
}

function getAllTransactions() {
  if (!state.db) return [];
  return queryRows(
    state.db,
    'SELECT * FROM fin_transactions ORDER BY tx_date DESC, tx_time DESC, updated_at DESC, id DESC',
  );
}

function getAccountBalances() {
  if (!state.db) return [];
  return queryRows(
    state.db,
    'SELECT * FROM v_fin_account_balances ORDER BY sort_order ASC, name ASC',
  );
}

function getMonthlySummary() {
  if (!state.db) return [];
  return queryRows(state.db, 'SELECT * FROM v_fin_monthly_summary');
}

// ============================================================================
// Sync from Cache & GitHub (meta_family)
// ============================================================================

async function loadFromCacheFirst() {
  const cached = await state.store.readCachedPrefix('finance/');
  if (!cached.length) return false;
  const cfgFile = cached.find((f) => f.path === 'finance/config.json');
  if (!cfgFile) return false;
  try {
    state.config = JSON.parse(cfgFile.text);
    const evs = [];
    for (const f of cached) {
      if (f.path.startsWith('finance/ledger/') && f.path.endsWith('.jsonl')) {
        evs.push(...parseJsonl(f.text, f.path));
      }
    }
    state.events = evs;
    rehydrateDb();
    return true;
  } catch {
    return false;
  }
}

async function syncFromRemote({ silent = false } = {}) {
  if (state.syncing || !state.store) return;
  state.syncing = true;
  setSyncStatus('syncing', '同步中…');
  try {
    const [cfgRes, events] = await Promise.all([
      state.store.readFile('finance/config.json'),
      state.store.loadDomainShards('finance/ledger'),
    ]);
    if (!cfgRes) {
      throw new Error('meta_family 缺少 finance/config.json，请先初始化账本配置。');
    }
    state.config = JSON.parse(cfgRes.text);
    state.events = events;
    rehydrateDb();
    renderAll();
    setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
    if (!silent) showToast('已与 meta_family 同步最新账本');
  } catch (err) {
    setSyncStatus('error', '同步失败');
    if (!silent || !state.config) {
      showToast(err.message || '同步失败，请稍后重试', true);
    }
  } finally {
    state.syncing = false;
  }
}

// ============================================================================
// Rendering: Master & Tab Switching
// ============================================================================

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('#financeSubnav .subnav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  ['ledger', 'accounts', 'reports', 'recurring', 'settings'].forEach((name) => {
    el(`view-${name}`).classList.toggle('hidden', name !== tab);
  });
  renderAll();
}

function renderAll() {
  if (!state.config || !state.db) return;
  populateFilterSelects();
  renderRecurringDueBadge();
  if (state.activeTab === 'ledger') renderLedgerView();
  if (state.activeTab === 'accounts') renderAccountsView();
  if (state.activeTab === 'reports') renderReportsView();
  if (state.activeTab === 'recurring') renderRecurringView();
  if (state.activeTab === 'settings') renderSettingsView();
}

function populateFilterSelects() {
  const accSel = el('filterAccount');
  const prevAcc = state.filters.account;
  accSel.textContent = '';
  accSel.appendChild(new Option('全部账户', 'all'));
  for (const a of state.config.accounts || []) {
    const label = a.archived ? `${a.name}（已归档）` : a.name;
    accSel.appendChild(new Option(label, a.id));
  }
  accSel.value = prevAcc;

  const catSel = el('filterCategory');
  const prevCat = state.filters.category;
  catSel.textContent = '';
  catSel.appendChild(new Option('全部分类', 'all'));
  for (const c of state.config.categories || []) {
    const prefix = c.kind === 'income' ? '收入' : '支出';
    catSel.appendChild(new Option(`${prefix} · ${c.group_name} / ${c.name}`, c.id));
  }
  catSel.value = prevCat;
}

function renderRecurringDueBadge() {
  const txs = getAllTransactions();
  const enabled = (state.config.recurring || []).filter((r) => Number(r.enabled ?? 1));
  const dueCount = enabled.filter((r) => !isRecurringPostedInMonth(r, txs, currentYm)).length;
  const badge = el('recurringDueBadge');
  badge.textContent = String(dueCount);
  badge.classList.toggle('hidden', dueCount === 0);
}

// ============================================================================
// View 1: Ledger
// ============================================================================

function renderLedgerView() {
  el('ledgerMonthLabel').textContent = state.ledgerAllMonths ? '全部月份' : state.ledgerMonth;
  el('ledgerAllMonthsBtn').classList.toggle('active', state.ledgerAllMonths);

  const fxMap = getFxMap();
  const accMap = getAccountMap();
  const catMap = getCategoryMap();
  const allTxs = getAllTransactions();

  // Month / period KPIs (only include_in_stats = 1)
  const periodTxs = state.ledgerAllMonths
    ? allTxs
    : allTxs.filter((tx) => String(tx.tx_date || '').startsWith(state.ledgerMonth));

  let expenseSgd = 0;
  let incomeSgd = 0;
  const monthBudgetExpenses = [];
  for (const tx of periodTxs) {
    const sgd = toSgd(tx.amount, tx.currency, fxMap);
    if (tx.kind === 'expense' && Number(tx.include_in_stats)) expenseSgd += sgd;
    if (tx.kind === 'income' && Number(tx.include_in_stats)) incomeSgd += sgd;
    if (tx.kind === 'expense' && Number(tx.include_in_budget)) {
      monthBudgetExpenses.push({ ...tx, amount_sgd: sgd });
    }
  }
  const netSgd = incomeSgd - expenseSgd;
  el('kpiExpense').textContent = formatMoney(expenseSgd, 'SGD');
  el('kpiIncome').textContent = formatMoney(incomeSgd, 'SGD');
  el('kpiNet').textContent = formatMoney(netSgd, 'SGD', { signed: true });
  el('kpiNet').className = `kpi-value ${netSgd < 0 ? 'amount-expense' : netSgd > 0 ? 'amount-income' : ''}`;

  // Monthly total budget banner
  const banner = el('ledgerBudgetBanner');
  if (!state.ledgerAllMonths) {
    const evaluated = evaluateBudgets(state.config.budgets || [], monthBudgetExpenses, state.ledgerMonth, catMap);
    const totalBudget = evaluated.find((b) => b.scope_type === 'total');
    if (totalBudget) {
      banner.classList.remove('hidden');
      el('ledgerBudgetTitle').textContent = `${state.ledgerMonth} 月度总预算`;
      const pct = Math.round(totalBudget.ratio * 100);
      const remLabel = totalBudget.remaining >= 0
        ? `剩余 ${formatMoney(totalBudget.remaining, 'SGD')}`
        : `超支 ${formatMoney(Math.abs(totalBudget.remaining), 'SGD')}`;
      el('ledgerBudgetMeta').textContent = `${formatMoney(totalBudget.spent, 'SGD')} / ${formatMoney(totalBudget.amount_sgd, 'SGD')}（${pct}% · ${remLabel}）`;
      const fill = el('ledgerBudgetFill');
      fill.style.width = `${Math.min(100, pct)}%`;
      fill.className = `progress-fill ${totalBudget.status === 'over' ? 'over' : totalBudget.status === 'warn' ? 'warn' : ''}`;
    } else {
      banner.classList.add('hidden');
    }
  } else {
    banner.classList.add('hidden');
  }

  // Apply user filters
  const q = state.filters.search.trim().toLowerCase();
  const filtered = periodTxs.filter((tx) => {
    if (state.filters.kind !== 'all' && tx.kind !== state.filters.kind) return false;
    if (state.filters.account !== 'all' && tx.account_id !== state.filters.account && tx.to_account_id !== state.filters.account) return false;
    if (state.filters.category !== 'all' && tx.category_id !== state.filters.category) return false;
    if (state.filters.member !== 'all' && tx.created_by !== state.filters.member) return false;
    if (q) {
      const cat = catMap.get(tx.category_id);
      const acc = accMap.get(tx.account_id);
      const toAcc = accMap.get(tx.to_account_id);
      const hay = [tx.note, cat?.group_name, cat?.name, acc?.name, toAcc?.name, tx.currency, tx.tx_date]
        .filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const hasFilter = q || state.filters.kind !== 'all' || state.filters.account !== 'all'
    || state.filters.category !== 'all' || state.filters.member !== 'all';
  el('filterResetBtn').classList.toggle('hidden', !hasFilter);
  el('ledgerSummaryLine').textContent = `共 ${filtered.length} 笔记录${hasFilter ? '（已筛选）' : ''}`;

  const container = el('ledgerList');
  container.textContent = '';
  if (!filtered.length) {
    container.appendChild(node('div', 'empty-state', '当前条件下暂无流水记录，点击右下角「+」即可极速记一笔。'));
    return;
  }

  // Group by date
  const byDate = new Map();
  for (const tx of filtered) {
    const arr = byDate.get(tx.tx_date) || [];
    arr.push(tx);
    byDate.set(tx.tx_date, arr);
  }

  for (const [date, list] of byDate.entries()) {
    const group = node('section', 'day-group');
    let dayExp = 0;
    let dayInc = 0;
    for (const tx of list) {
      const sgd = toSgd(tx.amount, tx.currency, fxMap);
      if (tx.kind === 'expense' && Number(tx.include_in_stats)) dayExp += sgd;
      if (tx.kind === 'income' && Number(tx.include_in_stats)) dayInc += sgd;
    }
    const head = node('div', 'day-head');
    head.appendChild(node('span', 'day-date', date));
    const totals = node('div', 'day-totals');
    if (dayInc > 0) totals.appendChild(node('span', 'amount-income', `收 ${formatMoney(dayInc, 'SGD')}`));
    if (dayExp > 0) totals.appendChild(node('span', 'amount-expense', `支 ${formatMoney(dayExp, 'SGD')}`));
    head.appendChild(totals);
    group.appendChild(head);

    for (const tx of list) {
      const row = node('button', 'tx-row');
      row.type = 'button';
      row.addEventListener('click', () => openTxDialog(tx));

      const acc = accMap.get(tx.account_id);
      const toAcc = accMap.get(tx.to_account_id);
      const cat = catMap.get(tx.category_id);

      const main = node('div', 'tx-main');
      const titleLine = node('div', 'tx-title-line');
      let titleText = '';
      if (tx.kind === 'transfer') {
        titleText = `转账 · ${acc?.name || tx.account_id} → ${toAcc?.name || tx.to_account_id || ''}`;
      } else if (tx.kind === 'balance_update') {
        titleText = `余额校准 · ${acc?.name || tx.account_id}`;
      } else {
        titleText = cat ? `${cat.group_name} · ${cat.name}` : TX_KIND_LABELS[tx.kind] || tx.kind;
      }
      titleLine.appendChild(node('span', 'tx-title', titleText));
      const memberCls = tx.created_by === 'S' ? 'tx-badge-s' : tx.created_by === 'Z' ? 'tx-badge-z' : 'tx-badge-import';
      titleLine.appendChild(node('span', `tx-badge ${memberCls}`, tx.created_by === 'import' ? '导入' : tx.created_by));
      if (!Number(tx.include_in_stats) && (tx.kind === 'expense' || tx.kind === 'income')) {
        titleLine.appendChild(node('span', 'tx-badge tx-badge-muted', '不计报表'));
      }
      main.appendChild(titleLine);

      const metaLine = node('div', 'tx-meta-line');
      if (tx.kind !== 'transfer' && tx.kind !== 'balance_update') {
        metaLine.appendChild(node('span', '', acc?.name || tx.account_id));
      }
      if (tx.tx_time && tx.tx_time !== '00:00') {
        metaLine.appendChild(node('span', '', tx.tx_time));
      }
      if (tx.note) {
        metaLine.appendChild(node('span', '', tx.note));
      }
      main.appendChild(metaLine);
      row.appendChild(main);

      const amountCol = node('div', 'tx-amount-col');
      let amtText = formatMoney(tx.amount, tx.currency);
      let amtClass = 'tx-amount';
      if (tx.kind === 'expense') {
        amtText = `-${formatMoney(tx.amount, tx.currency)}`;
        amtClass += ' amount-expense';
      } else if (tx.kind === 'income') {
        amtText = `+${formatMoney(tx.amount, tx.currency)}`;
        amtClass += ' amount-income';
      } else if (tx.kind === 'transfer') {
        amtClass += ' amount-transfer';
      } else {
        amtClass += ' amount-balance';
      }
      amountCol.appendChild(node('span', amtClass, amtText));
      if (tx.kind === 'transfer' && tx.to_currency && tx.to_currency !== tx.currency && tx.to_amount != null) {
        amountCol.appendChild(node('span', 'tx-amount-sub', `→ ${formatMoney(tx.to_amount, tx.to_currency)}`));
      } else if (String(tx.currency).toUpperCase() !== 'SGD') {
        const sgd = toSgd(tx.amount, tx.currency, fxMap);
        amountCol.appendChild(node('span', 'tx-amount-sub', `≈ ${formatMoney(sgd, 'SGD')}`));
      }
      row.appendChild(amountCol);
      group.appendChild(row);
    }
    container.appendChild(group);
  }
}

// ============================================================================
// View 2: Accounts & Net Worth
// ============================================================================

function renderAccountsView() {
  const balances = getAccountBalances();
  const summary = summarizeNetWorth(balances, state.accountOwnerFilter, state.showArchivedAccounts);

  el('nwTotal').textContent = formatMoney(summary.netWorth, 'SGD');
  el('nwAssets').textContent = formatMoney(summary.assets, 'SGD');
  el('nwLiabilities').textContent = formatMoney(summary.liabilities, 'SGD');

  const fxSummary = (state.config.fx_rates || [])
    .filter((r) => r.currency !== 'SGD')
    .map((r) => `1 ${r.currency} = ${Number(r.to_sgd).toFixed(4)} SGD`)
    .join(' · ');
  el('accountsFxNote').textContent = fxSummary ? `当前折算汇率：${fxSummary}` : '全部账户以 SGD 计价';

  document.querySelectorAll('#accountOwnerTabs .chip-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.owner === state.accountOwnerFilter);
  });

  const container = el('accountGroupsList');
  container.textContent = '';

  const grouped = new Map();
  for (const t of ACCOUNT_TYPES) grouped.set(t.key, []);
  for (const acc of summary.accounts) {
    const arr = grouped.get(acc.account_type) || [];
    arr.push(acc);
    grouped.set(acc.account_type, arr);
  }

  let renderedCount = 0;
  for (const typeInfo of ACCOUNT_TYPES) {
    const list = grouped.get(typeInfo.key) || [];
    if (!list.length) continue;
    renderedCount += 1;

    const groupSum = list.reduce((s, a) => s + Number(a.balance_sgd || 0), 0);
    const section = node('section', 'account-group-card');
    const head = node('div', 'account-group-head');
    head.appendChild(node('h2', 'account-group-title', `${typeInfo.label}（${list.length}）`));
    head.appendChild(node('span', 'account-group-sum', formatMoney(groupSum, 'SGD')));
    section.appendChild(head);

    const grid = node('div', 'account-cards');
    for (const acc of list) {
      const card = node('article', `account-card${Number(acc.archived) ? ' archived' : ''}`);
      const top = node('div', 'account-card-top');
      const left = node('div');
      left.appendChild(node('div', 'account-name', acc.name));
      const tags = node('div', 'account-tags');
      tags.appendChild(node('span', `tx-badge ${acc.owner === 'S' ? 'tx-badge-s' : acc.owner === 'Z' ? 'tx-badge-z' : 'tx-badge-muted'}`, acc.owner));
      tags.appendChild(node('span', 'tx-badge tx-badge-muted', acc.currency));
      if (Number(acc.archived)) tags.appendChild(node('span', 'tx-badge tx-badge-muted', '已归档'));
      left.appendChild(tags);
      top.appendChild(left);
      card.appendChild(top);

      const balEl = node('div', `account-balance${Number(acc.balance) < 0 ? ' negative' : ''}`, formatMoney(acc.balance, acc.currency));
      card.appendChild(balEl);

      const subParts = [];
      if (acc.currency !== 'SGD') subParts.push(`折合 ${formatMoney(acc.balance_sgd, 'SGD')}`);
      subParts.push(acc.last_calibrated_date ? `校准于 ${acc.last_calibrated_date}` : '未校准初始余额');
      card.appendChild(node('div', 'account-balance-sub', subParts.join(' · ')));

      const actions = node('div', 'account-card-actions');
      const calBtn = node('button', 'btn-secondary btn-sm', '校准余额');
      calBtn.type = 'button';
      calBtn.addEventListener('click', () => openTxDialog(null, { kind: 'balance_update', accountId: acc.id }));
      actions.appendChild(calBtn);

      const ledgerBtn = node('button', 'btn-ghost btn-sm', '看流水');
      ledgerBtn.type = 'button';
      ledgerBtn.addEventListener('click', () => {
        state.filters.account = acc.id;
        state.ledgerAllMonths = true;
        switchTab('ledger');
      });
      actions.appendChild(ledgerBtn);

      const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openAccountDialog(getAccountMap().get(acc.id)));
      actions.appendChild(editBtn);

      card.appendChild(actions);
      grid.appendChild(card);
    }
    section.appendChild(grid);
    container.appendChild(section);
  }

  if (!renderedCount) {
    container.appendChild(node('div', 'empty-state', '当前筛选下没有账户。'));
  }
}

// ============================================================================
// View 3: Reports & Budgets
// ============================================================================

function renderReportsView() {
  const isYear = state.reportMode === 'year';
  const period = isYear ? state.reportYear : state.reportMonth;
  el('reportPeriodLabel').textContent = isYear ? `${period} 年` : period;
  document.querySelectorAll('[data-report-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.reportMode === state.reportMode);
  });

  const fxMap = getFxMap();
  const catMap = getCategoryMap();
  const allTxs = getAllTransactions();

  const periodTxs = allTxs.filter((tx) => String(tx.tx_date || '').startsWith(period) && Number(tx.include_in_stats));
  let expTotal = 0;
  let incTotal = 0;
  const catTotals = new Map();
  const memberTotals = { Z: { amount: 0, count: 0 }, S: { amount: 0, count: 0 }, import: { amount: 0, count: 0 } };
  const monthBudgetExpenses = [];

  for (const tx of periodTxs) {
    const sgd = toSgd(tx.amount, tx.currency, fxMap);
    if (tx.kind === 'income') {
      incTotal += sgd;
    } else if (tx.kind === 'expense') {
      expTotal += sgd;
      const cid = tx.category_id || '__uncat__';
      catTotals.set(cid, (catTotals.get(cid) || 0) + sgd);
      const mKey = memberTotals[tx.created_by] ? tx.created_by : 'import';
      memberTotals[mKey].amount += sgd;
      memberTotals[mKey].count += 1;
    }
  }
  if (!isYear) {
    for (const tx of allTxs) {
      if (tx.kind === 'expense' && Number(tx.include_in_budget) && String(tx.tx_date || '').startsWith(period)) {
        monthBudgetExpenses.push({ ...tx, amount_sgd: toSgd(tx.amount, tx.currency, fxMap) });
      }
    }
  }

  const net = incTotal - expTotal;
  const savingsRate = incTotal > 0 ? `${Math.round((net / incTotal) * 100)}%` : '—';
  el('repExpense').textContent = formatMoney(expTotal, 'SGD');
  el('repIncome').textContent = formatMoney(incTotal, 'SGD');
  el('repNet').textContent = formatMoney(net, 'SGD', { signed: true });
  el('repNet').className = `kpi-value ${net < 0 ? 'amount-expense' : net > 0 ? 'amount-income' : ''}`;
  el('repSavingsRate').textContent = savingsRate;

  // Category breakdown bars
  const barBox = el('reportCategoryBars');
  barBox.textContent = '';
  const sortedCats = [...catTotals.entries()].sort((a, b) => b[1] - a[1]);
  if (!sortedCats.length) {
    barBox.appendChild(node('div', 'empty-state', '该周期暂无计入报表的支出记录。'));
  } else {
    for (const [cid, amt] of sortedCats) {
      const cat = catMap.get(cid);
      const label = cat ? `${cat.group_name} · ${cat.name}` : '未分类';
      const pct = expTotal > 0 ? (amt / expTotal) * 100 : 0;
      const btn = node('button', 'bar-item');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (cid !== '__uncat__') state.filters.category = cid;
        state.filters.kind = 'expense';
        if (isYear) {
          state.ledgerAllMonths = true;
        } else {
          state.ledgerAllMonths = false;
          state.ledgerMonth = period;
        }
        switchTab('ledger');
      });
      const head = node('div', 'bar-item-head');
      head.appendChild(node('span', 'bar-item-name', label));
      head.appendChild(node('span', 'bar-item-val', `${formatMoney(amt, 'SGD')}（${pct.toFixed(1)}%）`));
      btn.appendChild(head);
      const track = node('div', 'progress-track');
      const fill = node('div', 'progress-fill');
      fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
      fill.style.background = 'var(--accent)';
      track.appendChild(fill);
      btn.appendChild(track);
      barBox.appendChild(btn);
    }
  }

  // Trend chart
  el('reportTrendTitle').textContent = isYear ? `${period} 年各月收支趋势（SGD）` : '近 6 个月收支趋势（SGD）';
  const trendBox = el('reportTrendChart');
  trendBox.textContent = '';
  const series = buildTrendSeries(getMonthlySummary(), state.reportMode, period);
  const maxVal = Math.max(1, ...series.map((s) => Math.max(s.income_sgd, s.expense_sgd)));
  for (const item of series) {
    const col = node('div', 'trend-col');
    col.title = `${item.year_month}\n收入：${formatMoney(item.income_sgd, 'SGD')}\n支出：${formatMoney(item.expense_sgd, 'SGD')}`;
    const bars = node('div', 'trend-bars');
    const incBar = node('div', 'trend-bar trend-bar-income');
    incBar.style.height = `${Math.round((item.income_sgd / maxVal) * 100)}%`;
    const expBar = node('div', 'trend-bar trend-bar-expense');
    expBar.style.height = `${Math.round((item.expense_sgd / maxVal) * 100)}%`;
    bars.appendChild(incBar);
    bars.appendChild(expBar);
    col.appendChild(bars);
    col.appendChild(node('span', 'trend-label', item.label));
    trendBox.appendChild(col);
  }

  // Member split
  const splitBox = el('reportMemberSplit');
  splitBox.textContent = '';
  for (const [m, label] of [['Z', '成员 Z'], ['S', '成员 S'], ['import', '历史导入']]) {
    const info = memberTotals[m];
    if (m === 'import' && info.count === 0) continue;
    const card = node('div', 'member-stat-card');
    card.appendChild(node('div', 'kpi-label', label));
    card.appendChild(node('div', 'kpi-value', formatMoney(info.amount, 'SGD')));
    const share = expTotal > 0 ? `${Math.round((info.amount / expTotal) * 100)}%` : '0%';
    card.appendChild(node('div', 'panel-sub', `${info.count} 笔 · 占总支出 ${share}`));
    splitBox.appendChild(card);
  }

  // Budgets section (monthly only)
  const budgetSec = el('budgetSection');
  budgetSec.classList.toggle('hidden', isYear);
  if (!isYear) {
    el('budgetPeriodHint').textContent = `${period} 预算进度（当月专属预算优先于默认预算）`;
    const listBox = el('budgetList');
    listBox.textContent = '';
    const evaluated = evaluateBudgets(state.config.budgets || [], monthBudgetExpenses, period, catMap);
    if (!evaluated.length) {
      listBox.appendChild(node('div', 'empty-state', '尚未设置月度预算，点击右上角「+ 设置预算」即可添加。'));
    } else {
      for (const b of evaluated) {
        const item = node('div', 'budget-item');
        const top = node('div', 'budget-item-top');
        const left = node('div');
        left.appendChild(node('strong', '', b.label));
        left.appendChild(node('span', 'panel-sub', b.year_month === 'default' ? ' · 每月默认' : ` · ${b.year_month} 专属`));
        top.appendChild(left);
        const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => openBudgetDialog(b));
        top.appendChild(editBtn);
        item.appendChild(top);

        const pct = Math.round(b.ratio * 100);
        const remText = b.remaining >= 0
          ? `剩余 ${formatMoney(b.remaining, 'SGD')}`
          : `超支 ${formatMoney(Math.abs(b.remaining), 'SGD')}`;
        item.appendChild(node('div', 'budget-banner-meta', `已用 ${formatMoney(b.spent, 'SGD')} / 限额 ${formatMoney(b.amount_sgd, 'SGD')}（${pct}% · ${remText}）`));

        const track = node('div', 'progress-track');
        const fill = node('div', `progress-fill ${b.status === 'over' ? 'over' : b.status === 'warn' ? 'warn' : ''}`);
        fill.style.width = `${Math.min(100, pct)}%`;
        track.appendChild(fill);
        item.appendChild(track);
        listBox.appendChild(item);
      }
    }
  }
}

// ============================================================================
// View 4: Recurring Templates
// ============================================================================

function renderRecurringView() {
  const list = [...(state.config.recurring || [])].sort((a, b) => (a.day_of_month || 1) - (b.day_of_month || 1));
  const txs = getAllTransactions();
  const accMap = getAccountMap();
  const catMap = getCategoryMap();

  const pendingEnabled = list.filter((r) => Number(r.enabled ?? 1) && !isRecurringPostedInMonth(r, txs, currentYm));
  const postAllBtn = el('postAllRecurringBtn');
  postAllBtn.classList.toggle('hidden', pendingEnabled.length === 0);
  postAllBtn.textContent = `一键入账本月待录（${pendingEnabled.length}）`;

  const container = el('recurringList');
  container.textContent = '';
  if (!list.length) {
    container.appendChild(node('div', 'empty-state', '尚未配置固定收支模板。可将房租、水电煤、订阅、工资添加到此，每月一键入账。'));
    return;
  }

  for (const rec of list) {
    const enabled = Number(rec.enabled ?? 1) === 1;
    const posted = isRecurringPostedInMonth(rec, txs, currentYm);
    const acc = accMap.get(rec.account_id);
    const toAcc = accMap.get(rec.to_account_id);
    const cat = catMap.get(rec.category_id);

    const card = node('article', `recurring-card${enabled ? '' : ' disabled'}`);
    const top = node('div', 'recurring-top');
    const info = node('div');
    info.appendChild(node('strong', '', rec.name));
    const sub = [
      `每月 ${rec.day_of_month || 1} 日`,
      TX_KIND_LABELS[rec.kind] || rec.kind,
      cat ? `${cat.group_name}/${cat.name}` : '',
      rec.kind === 'transfer' ? `${acc?.name || ''} → ${toAcc?.name || ''}` : (acc?.name || ''),
    ].filter(Boolean).join(' · ');
    info.appendChild(node('div', 'panel-sub', sub));
    top.appendChild(info);

    const amtCls = rec.kind === 'income' ? 'amount-income' : rec.kind === 'transfer' ? 'amount-transfer' : 'amount-expense';
    top.appendChild(node('strong', `tx-amount ${amtCls}`, formatMoney(rec.amount, rec.currency)));
    card.appendChild(top);

    const badges = node('div', 'tx-title-line');
    if (!enabled) badges.appendChild(node('span', 'tx-badge tx-badge-muted', '已停用'));
    else if (posted) badges.appendChild(node('span', 'tx-badge tx-badge-z', `${currentYm} 已入账`));
    else badges.appendChild(node('span', 'tx-badge tx-badge-s', `${currentYm} 待入账`));
    if (rec.note) badges.appendChild(node('span', 'panel-sub', rec.note));
    card.appendChild(badges);

    const actions = node('div', 'recurring-actions');
    const postBtn = node('button', posted ? 'btn-secondary btn-sm' : 'btn-primary btn-sm', posted ? '再次入账' : '本月入账');
    postBtn.type = 'button';
    postBtn.addEventListener('click', () => postRecurringItems([rec]));
    actions.appendChild(postBtn);

    const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openRecurringDialog(rec));
    actions.appendChild(editBtn);

    card.appendChild(actions);
    container.appendChild(card);
  }
}

async function postRecurringItems(items) {
  if (!items.length) return;
  const nowIso = new Date().toISOString();
  const timeStr = nowTimeHm();
  const eventsByShard = new Map();

  for (const rec of items) {
    const day = String(Math.min(28, Math.max(1, Number(rec.day_of_month || 1)))).padStart(2, '0');
    const txDate = `${currentYm}-${day}`;
    const tag = `[固定:${rec.name}]`;
    const note = rec.note ? `${rec.note} ${tag}` : tag;
    const ev = {
      op: 'upsert',
      id: makeId('tx'),
      tx_date: txDate,
      tx_time: timeStr,
      kind: rec.kind,
      category_id: rec.kind === 'transfer' ? null : (rec.category_id || null),
      account_id: rec.account_id,
      to_account_id: rec.kind === 'transfer' ? (rec.to_account_id || null) : null,
      amount: Number(rec.amount),
      currency: rec.currency || 'SGD',
      to_amount: rec.kind === 'transfer' && rec.to_amount != null ? Number(rec.to_amount) : null,
      to_currency: rec.kind === 'transfer' ? (rec.to_currency || null) : null,
      note,
      created_by: state.member,
      include_in_stats: 1,
      include_in_budget: 1,
      updated_at: nowIso,
      updated_by: state.member,
    };
    const shard = ledgerShardPath(txDate, state.member);
    const arr = eventsByShard.get(shard) || [];
    arr.push(ev);
    eventsByShard.set(shard, arr);
  }

  try {
    setSyncStatus('syncing', '入账中…');
    for (const [shard, evs] of eventsByShard.entries()) {
      await state.store.upsertShardEvents(
        shard,
        evs,
        `feat(finance): ${state.member} post ${evs.length} recurring transaction(s)`,
        (r) => r.id,
      );
      state.events.push(...evs);
    }
    rehydrateDb();
    renderAll();
    setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
    showToast(`已成功入账 ${items.length} 笔固定收支`);
  } catch (err) {
    setSyncStatus('error', '入账失败');
    showToast(err.message || '固定收支入账失败', true);
  }
}

// ============================================================================
// View 5: Settings & Backup Export
// ============================================================================

function renderSettingsView() {
  const txs = getAllTransactions();
  el('dbStatsHint').textContent = `当前 SQLite 含 ${(state.config.accounts || []).length} 个账户、${(state.config.categories || []).length} 个分类、${txs.length} 笔流水`;

  // FX rates
  const fxList = el('fxList');
  fxList.textContent = '';
  for (const fx of state.config.fx_rates || []) {
    const row = node('div', 'fx-row');
    row.appendChild(node('span', 'fx-code', fx.currency));
    const input = document.createElement('input');
    input.type = 'number';
    input.step = '0.0001';
    input.min = '0.0001';
    input.value = String(fx.to_sgd);
    input.dataset.fxCurrency = fx.currency;
    if (fx.currency === 'SGD') input.disabled = true;
    row.appendChild(input);
    fxList.appendChild(row);
  }

  // Quick notes
  const qnBox = el('quickNotesManageList');
  qnBox.textContent = '';
  const quickNotes = state.config.meta?.quick_notes || [];
  for (const tag of quickNotes) {
    const chip = node('span', 'manage-chip');
    chip.appendChild(node('span', '', tag));
    const del = node('button', '', '×');
    del.type = 'button';
    del.setAttribute('aria-label', `删除 ${tag}`);
    del.addEventListener('click', () => removeQuickNote(tag));
    chip.appendChild(del);
    qnBox.appendChild(chip);
  }

  // Categories
  document.querySelectorAll('[data-cat-kind]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.catKind === state.settingsCatKind);
  });
  const catBox = el('categoryManageList');
  catBox.textContent = '';
  const cats = (state.config.categories || [])
    .filter((c) => c.kind === state.settingsCatKind)
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  for (const c of cats) {
    const row = node('div', 'manage-row');
    const left = node('div');
    left.appendChild(node('strong', '', `${c.group_name} · ${c.name}`));
    if (Number(c.archived)) left.appendChild(node('span', 'tx-badge tx-badge-muted', ' 已归档'));
    row.appendChild(left);
    const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openCategoryDialog(c));
    row.appendChild(editBtn);
    catBox.appendChild(row);
  }

  // Accounts
  const accBox = el('accountManageList');
  accBox.textContent = '';
  const accs = [...(state.config.accounts || [])].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  for (const a of accs) {
    const row = node('div', 'manage-row');
    const left = node('div');
    left.appendChild(node('strong', '', a.name));
    left.appendChild(node('div', 'panel-sub', `${a.owner} · ${ACCOUNT_TYPE_MAP.get(a.account_type) || a.account_type} · ${a.currency}${Number(a.archived) ? ' · 已归档' : ''}`));
    row.appendChild(left);
    const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openAccountDialog(a));
    row.appendChild(editBtn);
    accBox.appendChild(row);
  }
}

// ============================================================================
// Dialog 1: Quick Entry / Edit Transaction
// ============================================================================

function openTxDialog(tx = null, preset = {}) {
  state.editingTxId = tx ? tx.id : null;
  state.txKind = tx ? tx.kind : (preset.kind || 'expense');

  el('txDialogTitle').textContent = tx ? '编辑流水' : '记一笔';
  el('txFormError').classList.add('hidden');
  el('txDeleteBtn').classList.toggle('hidden', !tx);
  el('txSaveContinueBtn').classList.toggle('hidden', Boolean(tx));

  // Populate accounts
  const activeAccounts = (state.config.accounts || [])
    .filter((a) => !Number(a.archived) || (tx && (a.id === tx.account_id || a.id === tx.to_account_id)))
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  const accSel = el('txAccount');
  const toAccSel = el('txToAccount');
  accSel.textContent = '';
  toAccSel.textContent = '';
  for (const a of activeAccounts) {
    const text = `${a.name} (${a.currency})`;
    accSel.appendChild(new Option(text, a.id));
    toAccSel.appendChild(new Option(text, a.id));
  }

  const defaultAcc = preset.accountId || tx?.account_id || activeAccounts[0]?.id || '';
  accSel.value = defaultAcc;
  if (tx?.to_account_id) {
    toAccSel.value = tx.to_account_id;
  } else if (activeAccounts.length > 1) {
    toAccSel.value = activeAccounts.find((a) => a.id !== defaultAcc)?.id || activeAccounts[0].id;
  }

  el('txAmount').value = tx ? String(tx.amount) : '';
  el('txToAmount').value = tx && tx.to_amount != null ? String(tx.to_amount) : '';
  el('txDate').value = tx ? tx.tx_date : todayIsoDate();
  const timeVal = tx ? (tx.tx_time || '00:00') : nowTimeHm();
  el('txTime').value = timeVal;
  el('txTimeAlt').value = timeVal;
  el('txNote').value = tx ? (tx.note || '') : '';
  el('txIncludeStats').checked = tx ? Boolean(Number(tx.include_in_stats)) : true;
  el('txIncludeBudget').checked = tx ? Boolean(Number(tx.include_in_budget)) : true;
  el('txCategoryId').value = tx?.category_id || '';

  renderQuickNoteChips();
  syncTxKindUi();
  el('txDialog').showModal();
  setTimeout(() => el('txAmount').focus(), 40);
}

function renderQuickNoteChips() {
  const box = el('txQuickNoteChips');
  box.textContent = '';
  const tags = state.config.meta?.quick_notes || [];
  for (const tag of tags) {
    const btn = node('button', 'quick-note-chip', tag);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const inp = el('txNote');
      const cur = inp.value.trim();
      if (!cur) inp.value = tag;
      else if (!cur.includes(tag)) inp.value = `${cur} ${tag}`;
      inp.focus();
    });
    box.appendChild(btn);
  }
}

function renderTxCategoryPicker() {
  const picker = el('txCategoryPicker');
  picker.textContent = '';
  if (state.txKind !== 'expense' && state.txKind !== 'income') return;

  const currentId = el('txCategoryId').value;
  const cats = (state.config.categories || [])
    .filter((c) => c.kind === state.txKind && (!Number(c.archived) || c.id === currentId))
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  if (!cats.some((c) => c.id === currentId) && cats.length) {
    el('txCategoryId').value = cats[0].id;
  }
  const selectedId = el('txCategoryId').value;

  const byGroup = new Map();
  for (const c of cats) {
    const arr = byGroup.get(c.group_name) || [];
    arr.push(c);
    byGroup.set(c.group_name, arr);
  }

  for (const [groupName, items] of byGroup.entries()) {
    const block = node('div', 'cat-group-block');
    block.appendChild(node('div', 'cat-group-label', groupName));
    const row = node('div', 'cat-chip-row');
    for (const c of items) {
      const chip = node('button', `cat-chip${c.id === selectedId ? ' active' : ''}`, c.name);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        el('txCategoryId').value = c.id;
        picker.querySelectorAll('.cat-chip').forEach((b) => b.classList.remove('active'));
        chip.classList.add('active');
      });
      row.appendChild(chip);
    }
    block.appendChild(row);
    picker.appendChild(block);
  }
}

function syncTxCurrencyAndTransferUi() {
  const accMap = getAccountMap();
  const fromAcc = accMap.get(el('txAccount').value);
  const toAcc = accMap.get(el('txToAccount').value);
  const fromCur = fromAcc?.currency || 'SGD';
  const toCur = toAcc?.currency || 'SGD';
  el('txCurrencyTag').textContent = fromCur;

  const isCrossCurrencyTransfer = state.txKind === 'transfer' && fromCur !== toCur;
  el('txToAmountRow').classList.toggle('hidden', !isCrossCurrencyTransfer);
  if (isCrossCurrencyTransfer) {
    el('txToCurrencyTag').textContent = toCur;
    const rawAmt = Number(el('txAmount').value);
    if (Number.isFinite(rawAmt) && rawAmt > 0 && !el('txToAmount').value) {
      const fxMap = getFxMap();
      const sgd = toSgd(rawAmt, fromCur, fxMap);
      const toRate = fxMap.get(toCur) || 1;
      el('txToAmount').placeholder = (sgd / toRate).toFixed(2);
    }
  }
}

function syncTxKindUi() {
  document.querySelectorAll('#txKindTabs .kind-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.kind === state.txKind);
  });
  const isTransfer = state.txKind === 'transfer';
  const isBalance = state.txKind === 'balance_update';
  el('txAccountLabel').textContent = isTransfer ? '转出账户' : '账户';
  el('txToAccountField').classList.toggle('hidden', !isTransfer);
  el('txCategorySection').classList.toggle('hidden', isTransfer || isBalance);
  el('txBalanceHint').classList.toggle('hidden', !isBalance);
  renderTxCategoryPicker();
  syncTxCurrencyAndTransferUi();
}

async function saveTransaction({ keepOpen = false } = {}) {
  const errEl = el('txFormError');
  errEl.classList.add('hidden');

  const rawAmount = Number(el('txAmount').value);
  if (!Number.isFinite(rawAmount) || (state.txKind !== 'balance_update' && rawAmount <= 0)) {
    errEl.textContent = state.txKind === 'balance_update' ? '请输入有效的目标余额数字。' : '请输入大于 0 的金额。';
    errEl.classList.remove('hidden');
    return;
  }

  const accMap = getAccountMap();
  const accountId = el('txAccount').value;
  const fromAcc = accMap.get(accountId);
  if (!fromAcc) {
    errEl.textContent = '请选择有效账户。';
    errEl.classList.remove('hidden');
    return;
  }

  let toAccountId = null;
  let toAmount = null;
  let toCurrency = null;
  if (state.txKind === 'transfer') {
    toAccountId = el('txToAccount').value;
    if (!toAccountId || toAccountId === accountId) {
      errEl.textContent = '转账的转入账户必须与转出账户不同。';
      errEl.classList.remove('hidden');
      return;
    }
    const toAcc = accMap.get(toAccountId);
    toCurrency = toAcc?.currency || fromAcc.currency;
    if (toCurrency !== fromAcc.currency) {
      const rawTo = Number(el('txToAmount').value || el('txToAmount').placeholder);
      if (!Number.isFinite(rawTo) || rawTo <= 0) {
        errEl.textContent = '跨币种转账请填写有效的转入金额。';
        errEl.classList.remove('hidden');
        return;
      }
      toAmount = Math.round(rawTo * 100) / 100;
    } else {
      toAmount = Math.round(rawAmount * 100) / 100;
    }
  }

  let categoryId = null;
  if (state.txKind === 'expense' || state.txKind === 'income') {
    categoryId = el('txCategoryId').value;
    if (!categoryId) {
      errEl.textContent = '请选择一个分类。';
      errEl.classList.remove('hidden');
      return;
    }
  }

  const txDate = el('txDate').value || todayIsoDate();
  const txTime = el('txTime').value || nowTimeHm();
  const nowIso = new Date().toISOString();
  const existing = state.editingTxId
    ? getAllTransactions().find((t) => t.id === state.editingTxId)
    : null;

  const event = {
    op: 'upsert',
    id: state.editingTxId || makeId('tx'),
    tx_date: txDate,
    tx_time: txTime,
    kind: state.txKind,
    category_id: categoryId,
    account_id: accountId,
    to_account_id: toAccountId,
    amount: Math.round(rawAmount * 100) / 100,
    currency: fromAcc.currency,
    to_amount: toAmount,
    to_currency: toCurrency,
    note: el('txNote').value.trim(),
    created_by: existing?.created_by || state.member,
    include_in_stats: el('txIncludeStats').checked ? 1 : 0,
    include_in_budget: el('txIncludeBudget').checked ? 1 : 0,
    updated_at: nowIso,
    updated_by: state.member,
  };

  const shardPath = ledgerShardPath(txDate, state.member);
  el('txSubmitBtn').disabled = true;
  try {
    setSyncStatus('syncing', '保存中…');
    await state.store.upsertShardEvents(
      shardPath,
      [event],
      `feat(finance): ${state.member} ${state.editingTxId ? 'update' : 'add'} ${event.kind} ${event.amount} ${event.currency}`,
      (r) => r.id,
    );
    state.events.push(event);
    rehydrateDb();
    renderAll();
    setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
    showToast(state.editingTxId ? '流水已更新' : '已保存一笔记录');

    if (keepOpen) {
      el('txAmount').value = '';
      el('txToAmount').value = '';
      el('txNote').value = '';
      el('txAmount').focus();
    } else {
      el('txDialog').close();
    }
  } catch (err) {
    setSyncStatus('error', '保存失败');
    errEl.textContent = err.message || '保存失败，请重试。';
    errEl.classList.remove('hidden');
  } finally {
    el('txSubmitBtn').disabled = false;
  }
}

async function deleteCurrentTransaction() {
  if (!state.editingTxId) return;
  if (!confirm('确认删除这笔流水记录？')) return;
  const txDate = el('txDate').value || todayIsoDate();
  const delEvent = {
    op: 'delete',
    id: state.editingTxId,
    tx_date: txDate,
    updated_at: new Date().toISOString(),
    updated_by: state.member,
  };
  const shardPath = ledgerShardPath(txDate, state.member);
  try {
    setSyncStatus('syncing', '删除中…');
    await state.store.upsertShardEvents(
      shardPath,
      [delEvent],
      `feat(finance): ${state.member} delete tx ${delEvent.id}`,
      (r) => r.id,
    );
    state.events.push(delEvent);
    rehydrateDb();
    renderAll();
    el('txDialog').close();
    setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
    showToast('已删除该笔流水');
  } catch (err) {
    setSyncStatus('error', '删除失败');
    showToast(err.message || '删除失败', true);
  }
}

// ============================================================================
// Config Updaters (Accounts / Categories / FX / Quick Notes / Budgets / Recurring)
// ============================================================================

async function updateFinanceConfig(mutator, commitMsg, successMsg) {
  setSyncStatus('syncing', '保存配置…');
  try {
    const next = await state.store.updateJson(
      'finance/config.json',
      (cfg) => {
        const clone = structuredClone(cfg || {});
        clone.updated_at = new Date().toISOString();
        mutator(clone);
        return clone;
      },
      commitMsg,
    );
    state.config = next;
    rehydrateDb();
    renderAll();
    setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
    if (successMsg) showToast(successMsg);
    return true;
  } catch (err) {
    setSyncStatus('error', '保存失败');
    showToast(err.message || '配置保存失败', true);
    return false;
  }
}

function openAccountDialog(acc = null) {
  state.editingAccountId = acc ? acc.id : null;
  el('accountDialogTitle').textContent = acc ? '编辑账户' : '新增账户';
  el('accountFormError').classList.add('hidden');
  el('accName').value = acc?.name || '';
  el('accOwner').value = acc?.owner || state.member;
  el('accType').value = acc?.account_type || 'debit';
  el('accCurrency').value = acc?.currency || 'SGD';
  el('accSortOrder').value = String(acc?.sort_order ?? ((state.config.accounts?.length || 0) + 1));
  el('accNotes').value = acc?.notes || '';
  el('accArchived').checked = Boolean(Number(acc?.archived || 0));
  el('accArchivedWrap').classList.toggle('hidden', !acc);
  el('accountDialog').showModal();
}

async function saveAccountForm(e) {
  e.preventDefault();
  const name = el('accName').value.trim();
  const currency = el('accCurrency').value.trim().toUpperCase();
  if (!name || !currency) {
    el('accountFormError').textContent = '请填写账户名称和币种。';
    el('accountFormError').classList.remove('hidden');
    return;
  }
  const nowIso = new Date().toISOString();
  const payload = {
    id: state.editingAccountId || makeId('acc'),
    name,
    owner: el('accOwner').value,
    account_type: el('accType').value,
    currency,
    sort_order: Number(el('accSortOrder').value || 0),
    archived: el('accArchived').checked ? 1 : 0,
    notes: el('accNotes').value.trim(),
    updated_at: nowIso,
  };
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.accounts = cfg.accounts || [];
      const idx = cfg.accounts.findIndex((a) => a.id === payload.id);
      if (idx >= 0) cfg.accounts[idx] = payload;
      else cfg.accounts.push(payload);
      // Ensure currency exists in fx_rates
      cfg.fx_rates = cfg.fx_rates || [];
      if (!cfg.fx_rates.some((f) => f.currency === currency)) {
        cfg.fx_rates.push({ currency, to_sgd: 1.0, updated_at: nowIso });
      }
    },
    `feat(finance): ${state.editingAccountId ? 'update' : 'add'} account ${payload.name}`,
    '账户已保存',
  );
  if (ok) el('accountDialog').close();
}

function openCategoryDialog(cat = null) {
  state.editingCategoryId = cat ? cat.id : null;
  el('categoryDialogTitle').textContent = cat ? '编辑分类' : '新增分类';
  el('categoryFormError').classList.add('hidden');
  el('catKind').value = cat?.kind || state.settingsCatKind;
  el('catGroupName').value = cat?.group_name || '';
  el('catName').value = cat?.name || '';
  el('catSortOrder').value = String(cat?.sort_order ?? 80);
  el('catArchived').checked = Boolean(Number(cat?.archived || 0));
  el('catArchivedWrap').classList.toggle('hidden', !cat);

  const dl = el('catGroupSuggestions');
  dl.textContent = '';
  const groups = new Set((state.config.categories || []).map((c) => c.group_name));
  for (const g of groups) dl.appendChild(new Option(g, g));
  el('categoryDialog').showModal();
}

async function saveCategoryForm(e) {
  e.preventDefault();
  const groupName = el('catGroupName').value.trim();
  const name = el('catName').value.trim();
  if (!groupName || !name) {
    el('categoryFormError').textContent = '请填写所属大类和二级分类名称。';
    el('categoryFormError').classList.remove('hidden');
    return;
  }
  const payload = {
    id: state.editingCategoryId || makeId('cat'),
    kind: el('catKind').value,
    group_name: groupName,
    name,
    sort_order: Number(el('catSortOrder').value || 80),
    archived: el('catArchived').checked ? 1 : 0,
    updated_at: new Date().toISOString(),
  };
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.categories = cfg.categories || [];
      const idx = cfg.categories.findIndex((c) => c.id === payload.id);
      if (idx >= 0) cfg.categories[idx] = payload;
      else cfg.categories.push(payload);
    },
    `feat(finance): ${state.editingCategoryId ? 'update' : 'add'} category ${payload.group_name}/${payload.name}`,
    '分类已保存',
  );
  if (ok) el('categoryDialog').close();
}

function syncBudgetScopeUi() {
  const scopeType = el('budgetScopeType').value;
  const field = el('budgetScopeKeyField');
  const sel = el('budgetScopeKey');
  sel.textContent = '';
  if (scopeType === 'total') {
    field.classList.add('hidden');
    return;
  }
  field.classList.remove('hidden');
  const expCats = (state.config.categories || []).filter((c) => c.kind === 'expense' && !Number(c.archived));
  if (scopeType === 'group') {
    el('budgetScopeKeyLabel').textContent = '选择支出大类';
    const groups = [...new Set(expCats.map((c) => c.group_name))];
    for (const g of groups) sel.appendChild(new Option(g, g));
  } else {
    el('budgetScopeKeyLabel').textContent = '选择二级分类';
    for (const c of expCats) sel.appendChild(new Option(`${c.group_name} · ${c.name}`, c.id));
  }
}

function openBudgetDialog(budget = null) {
  state.editingBudgetId = budget ? budget.id : null;
  el('budgetDialogTitle').textContent = budget ? '编辑月度预算' : '设置月度预算';
  el('budgetFormError').classList.add('hidden');
  el('budgetDeleteBtn').classList.toggle('hidden', !budget);
  el('budgetYearMonthMode').value = budget && budget.year_month !== 'default' ? 'month' : 'default';
  el('budgetScopeType').value = budget?.scope_type || 'total';
  syncBudgetScopeUi();
  if (budget && budget.scope_type !== 'total') {
    el('budgetScopeKey').value = budget.scope_key;
  }
  el('budgetAmount').value = budget ? String(budget.amount_sgd) : '';
  el('budgetDialog').showModal();
}

async function saveBudgetForm(e) {
  e.preventDefault();
  const amount = Number(el('budgetAmount').value);
  if (!Number.isFinite(amount) || amount <= 0) {
    el('budgetFormError').textContent = '请输入大于 0 的预算金额。';
    el('budgetFormError').classList.remove('hidden');
    return;
  }
  const scopeType = el('budgetScopeType').value;
  const scopeKey = scopeType === 'total' ? 'all' : el('budgetScopeKey').value;
  const yearMonth = el('budgetYearMonthMode').value === 'month' ? state.reportMonth : 'default';
  const payload = {
    id: state.editingBudgetId || makeId('bdg'),
    year_month: yearMonth,
    scope_type: scopeType,
    scope_key: scopeKey,
    amount_sgd: Math.round(amount * 100) / 100,
    updated_at: new Date().toISOString(),
  };
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.budgets = cfg.budgets || [];
      const idx = cfg.budgets.findIndex((b) =>
        b.id === payload.id
        || (b.year_month === payload.year_month && b.scope_type === payload.scope_type && b.scope_key === payload.scope_key),
      );
      if (idx >= 0) cfg.budgets[idx] = payload;
      else cfg.budgets.push(payload);
    },
    `feat(finance): save budget ${payload.year_month} ${payload.scope_type}:${payload.scope_key}`,
    '月度预算已保存',
  );
  if (ok) el('budgetDialog').close();
}

async function deleteBudget() {
  if (!state.editingBudgetId) return;
  const id = state.editingBudgetId;
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.budgets = (cfg.budgets || []).filter((b) => b.id !== id);
    },
    `feat(finance): delete budget ${id}`,
    '预算已删除',
  );
  if (ok) el('budgetDialog').close();
}

function syncRecurringFormUi() {
  const kind = el('recKind').value;
  const isTransfer = kind === 'transfer';
  el('recAccountLabel').textContent = isTransfer ? '转出账户' : '账户';
  el('recToAccountField').classList.toggle('hidden', !isTransfer);
  el('recCategoryField').classList.toggle('hidden', isTransfer);
  el('recToAmountField').classList.toggle('hidden', !isTransfer);

  const acc = getAccountMap().get(el('recAccount').value);
  el('recCurrencyTag').textContent = acc?.currency || 'SGD';

  if (!isTransfer) {
    const sel = el('recCategory');
    const prev = sel.value;
    sel.textContent = '';
    const cats = (state.config.categories || []).filter((c) => c.kind === kind && !Number(c.archived));
    for (const c of cats) sel.appendChild(new Option(`${c.group_name} · ${c.name}`, c.id));
    if (cats.some((c) => c.id === prev)) sel.value = prev;
  }
}

function openRecurringDialog(rec = null) {
  state.editingRecurringId = rec ? rec.id : null;
  el('recurringDialogTitle').textContent = rec ? '编辑固定收支模板' : '新增固定收支模板';
  el('recurringFormError').classList.add('hidden');
  el('recDeleteBtn').classList.toggle('hidden', !rec);

  const accs = (state.config.accounts || []).filter((a) => !Number(a.archived));
  const accSel = el('recAccount');
  const toSel = el('recToAccount');
  accSel.textContent = '';
  toSel.textContent = '';
  for (const a of accs) {
    accSel.appendChild(new Option(`${a.name} (${a.currency})`, a.id));
    toSel.appendChild(new Option(`${a.name} (${a.currency})`, a.id));
  }

  el('recName').value = rec?.name || '';
  el('recKind').value = rec?.kind || 'expense';
  el('recAccount').value = rec?.account_id || accs[0]?.id || '';
  el('recToAccount').value = rec?.to_account_id || accs[1]?.id || accs[0]?.id || '';
  syncRecurringFormUi();
  if (rec?.category_id) el('recCategory').value = rec.category_id;
  el('recAmount').value = rec ? String(rec.amount) : '';
  el('recToAmount').value = rec && rec.to_amount != null ? String(rec.to_amount) : '';
  el('recDay').value = String(rec?.day_of_month || 1);
  el('recNote').value = rec?.note || '';
  el('recEnabled').checked = rec ? Boolean(Number(rec.enabled ?? 1)) : true;
  el('recurringDialog').showModal();
}

async function saveRecurringForm(e) {
  e.preventDefault();
  const name = el('recName').value.trim();
  const amount = Number(el('recAmount').value);
  if (!name || !Number.isFinite(amount) || amount <= 0) {
    el('recurringFormError').textContent = '请填写模板名称和有效金额。';
    el('recurringFormError').classList.remove('hidden');
    return;
  }
  const kind = el('recKind').value;
  const accountId = el('recAccount').value;
  const acc = getAccountMap().get(accountId);
  const toAccountId = kind === 'transfer' ? el('recToAccount').value : null;
  const toAcc = toAccountId ? getAccountMap().get(toAccountId) : null;
  const rawTo = el('recToAmount').value.trim();

  const payload = {
    id: state.editingRecurringId || makeId('rec'),
    name,
    kind,
    category_id: kind === 'transfer' ? null : (el('recCategory').value || null),
    account_id: accountId,
    to_account_id: toAccountId,
    amount: Math.round(amount * 100) / 100,
    currency: acc?.currency || 'SGD',
    to_amount: kind === 'transfer' && rawTo ? Number(rawTo) : null,
    to_currency: kind === 'transfer' ? (toAcc?.currency || null) : null,
    day_of_month: Math.min(28, Math.max(1, Number(el('recDay').value || 1))),
    note: el('recNote').value.trim(),
    enabled: el('recEnabled').checked ? 1 : 0,
    sort_order: Number(el('recDay').value || 1),
    updated_at: new Date().toISOString(),
  };

  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.recurring = cfg.recurring || [];
      const idx = cfg.recurring.findIndex((r) => r.id === payload.id);
      if (idx >= 0) cfg.recurring[idx] = payload;
      else cfg.recurring.push(payload);
    },
    `feat(finance): ${state.editingRecurringId ? 'update' : 'add'} recurring ${payload.name}`,
    '固定收支模板已保存',
  );
  if (ok) el('recurringDialog').close();
}

async function deleteRecurring() {
  if (!state.editingRecurringId) return;
  const id = state.editingRecurringId;
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.recurring = (cfg.recurring || []).filter((r) => r.id !== id);
    },
    `feat(finance): delete recurring ${id}`,
    '模板已删除',
  );
  if (ok) el('recurringDialog').close();
}

async function saveFxRates() {
  const inputs = [...document.querySelectorAll('#fxList input[data-fx-currency]')];
  const nextRates = [];
  const nowIso = new Date().toISOString();
  for (const inp of inputs) {
    const code = inp.dataset.fxCurrency;
    const rate = code === 'SGD' ? 1.0 : Number(inp.value);
    if (!Number.isFinite(rate) || rate <= 0) {
      showToast(`币种 ${code} 汇率无效`, true);
      return;
    }
    nextRates.push({ currency: code, to_sgd: rate, updated_at: nowIso });
  }
  await updateFinanceConfig(
    (cfg) => { cfg.fx_rates = nextRates; },
    'feat(finance): update FX rates',
    '汇率已更新并重新折算',
  );
}

async function addFxCurrency() {
  const code = (prompt('请输入 3 位币种代码（例如 MYR、JPY、EUR）：') || '').trim().toUpperCase();
  if (!code || !/^[A-Z]{3,5}$/.test(code)) return;
  const rate = Number(prompt(`请输入 1 ${code} 折合 SGD 的汇率：`, '1.0'));
  if (!Number.isFinite(rate) || rate <= 0) return;
  await updateFinanceConfig(
    (cfg) => {
      cfg.fx_rates = cfg.fx_rates || [];
      const existing = cfg.fx_rates.find((r) => r.currency === code);
      if (existing) existing.to_sgd = rate;
      else cfg.fx_rates.push({ currency: code, to_sgd: rate, updated_at: new Date().toISOString() });
    },
    `feat(finance): add FX currency ${code}`,
    `已添加币种 ${code}`,
  );
}

async function addQuickNote(e) {
  e.preventDefault();
  const inp = el('quickNoteNewInput');
  const tag = inp.value.trim();
  if (!tag) return;
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.meta = cfg.meta || {};
      const list = cfg.meta.quick_notes || [];
      if (!list.includes(tag)) list.push(tag);
      cfg.meta.quick_notes = list;
    },
    `feat(finance): add quick note ${tag}`,
    '快捷标签已添加',
  );
  if (ok) inp.value = '';
}

async function removeQuickNote(tag) {
  await updateFinanceConfig(
    (cfg) => {
      cfg.meta = cfg.meta || {};
      cfg.meta.quick_notes = (cfg.meta.quick_notes || []).filter((t) => t !== tag);
    },
    `feat(finance): remove quick note ${tag}`,
    '已移除快捷标签',
  );
}

// ============================================================================
// Backup Exports (SQLite / CSV / JSON)
// ============================================================================

function exportSqlite() {
  if (!state.db) return;
  const bytes = state.db.export();
  const stamp = todayIsoDate();
  downloadBlob(`family-finance-${stamp}.sqlite`, new Blob([bytes], { type: 'application/x-sqlite3' }));
  showToast('已导出 SQLite 数据库');
}

function exportCsv() {
  const txs = getAllTransactions();
  const csv = transactionsToCsv(txs, getAccountMap(), getCategoryMap(), getFxMap());
  const stamp = todayIsoDate();
  downloadBlob(`family-finance-ledger-${stamp}.csv`, new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  showToast(`已导出 ${txs.length} 笔流水 CSV`);
}

function exportJson() {
  const payload = {
    exported_at: new Date().toISOString(),
    config: state.config,
    transactions: getAllTransactions(),
  };
  const stamp = todayIsoDate();
  downloadBlob(
    `family-finance-backup-${stamp}.json`,
    new Blob([JSON.stringify(payload, null, 2) + '\n'], { type: 'application/json;charset=utf-8' }),
  );
  showToast('已导出完整 JSON 快照');
}

// ============================================================================
// Event Wiring & App Bootstrap
// ============================================================================

function bindEvents() {
  // Tabs
  document.querySelectorAll('#financeSubnav .subnav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Top bar & FAB
  el('quickAddTopBtn').addEventListener('click', () => openTxDialog());
  el('quickAddFab').addEventListener('click', () => openTxDialog());
  el('syncNowBtn').addEventListener('click', () => syncFromRemote({ silent: false }));
  el('lockBtn').addEventListener('click', () => {
    clearSession();
    location.replace('/family/login/?next=family-finance');
  });

  // Ledger navigation & filters
  el('ledgerPrevMonth').addEventListener('click', () => {
    state.ledgerAllMonths = false;
    state.ledgerMonth = shiftYearMonth(state.ledgerMonth, -1);
    renderLedgerView();
  });
  el('ledgerNextMonth').addEventListener('click', () => {
    state.ledgerAllMonths = false;
    state.ledgerMonth = shiftYearMonth(state.ledgerMonth, 1);
    renderLedgerView();
  });
  el('ledgerMonthLabel').addEventListener('click', () => {
    state.ledgerAllMonths = false;
    state.ledgerMonth = currentYm;
    renderLedgerView();
  });
  el('ledgerAllMonthsBtn').addEventListener('click', () => {
    state.ledgerAllMonths = !state.ledgerAllMonths;
    renderLedgerView();
  });
  el('filterSearch').addEventListener('input', (e) => {
    state.filters.search = e.target.value;
    renderLedgerView();
  });
  el('filterKind').addEventListener('change', (e) => {
    state.filters.kind = e.target.value;
    renderLedgerView();
  });
  el('filterAccount').addEventListener('change', (e) => {
    state.filters.account = e.target.value;
    renderLedgerView();
  });
  el('filterCategory').addEventListener('change', (e) => {
    state.filters.category = e.target.value;
    renderLedgerView();
  });
  el('filterMember').addEventListener('change', (e) => {
    state.filters.member = e.target.value;
    renderLedgerView();
  });
  el('filterResetBtn').addEventListener('click', () => {
    state.filters = { search: '', kind: 'all', account: 'all', category: 'all', member: 'all' };
    el('filterSearch').value = '';
    el('filterKind').value = 'all';
    el('filterAccount').value = 'all';
    el('filterCategory').value = 'all';
    el('filterMember').value = 'all';
    renderLedgerView();
  });

  // Accounts view
  document.querySelectorAll('#accountOwnerTabs .chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.accountOwnerFilter = btn.dataset.owner;
      renderAccountsView();
    });
  });
  el('showArchivedAccounts').addEventListener('change', (e) => {
    state.showArchivedAccounts = e.target.checked;
    renderAccountsView();
  });
  el('addAccountBtn').addEventListener('click', () => openAccountDialog());
  el('settingsAddAccountBtn').addEventListener('click', () => openAccountDialog());

  // Reports view
  document.querySelectorAll('[data-report-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reportMode = btn.dataset.reportMode;
      renderReportsView();
    });
  });
  el('reportPrevBtn').addEventListener('click', () => {
    if (state.reportMode === 'year') state.reportYear = String(Number(state.reportYear) - 1);
    else state.reportMonth = shiftYearMonth(state.reportMonth, -1);
    renderReportsView();
  });
  el('reportNextBtn').addEventListener('click', () => {
    if (state.reportMode === 'year') state.reportYear = String(Number(state.reportYear) + 1);
    else state.reportMonth = shiftYearMonth(state.reportMonth, 1);
    renderReportsView();
  });
  el('addBudgetBtn').addEventListener('click', () => openBudgetDialog());

  // Recurring view
  el('addRecurringBtn').addEventListener('click', () => openRecurringDialog());
  el('postAllRecurringBtn').addEventListener('click', () => {
    const txs = getAllTransactions();
    const pending = (state.config.recurring || [])
      .filter((r) => Number(r.enabled ?? 1) && !isRecurringPostedInMonth(r, txs, currentYm));
    postRecurringItems(pending);
  });

  // Settings view
  el('exportSqliteBtn').addEventListener('click', exportSqlite);
  el('exportCsvBtn').addEventListener('click', exportCsv);
  el('exportJsonBtn').addEventListener('click', exportJson);
  el('saveFxBtn').addEventListener('click', saveFxRates);
  el('addFxBtn').addEventListener('click', addFxCurrency);
  el('quickNoteAddForm').addEventListener('submit', addQuickNote);
  el('addCategoryBtn').addEventListener('click', () => openCategoryDialog());
  document.querySelectorAll('[data-cat-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settingsCatKind = btn.dataset.catKind;
      renderSettingsView();
    });
  });

  // Dialog close buttons
  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => el(btn.dataset.closeDialog).close());
  });

  // Tx dialog events
  document.querySelectorAll('#txKindTabs .kind-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.txKind = btn.dataset.kind;
      syncTxKindUi();
    });
  });
  el('txAccount').addEventListener('change', syncTxCurrencyAndTransferUi);
  el('txToAccount').addEventListener('change', syncTxCurrencyAndTransferUi);
  el('txAmount').addEventListener('input', syncTxCurrencyAndTransferUi);
  el('txTimeAlt').addEventListener('input', (e) => { el('txTime').value = e.target.value; });
  el('txForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveTransaction({ keepOpen: false });
  });
  el('txSaveContinueBtn').addEventListener('click', () => saveTransaction({ keepOpen: true }));
  el('txDeleteBtn').addEventListener('click', deleteCurrentTransaction);

  // Other dialog forms
  el('accountForm').addEventListener('submit', saveAccountForm);
  el('categoryForm').addEventListener('submit', saveCategoryForm);
  el('budgetScopeType').addEventListener('change', syncBudgetScopeUi);
  el('budgetForm').addEventListener('submit', saveBudgetForm);
  el('budgetDeleteBtn').addEventListener('click', deleteBudget);
  el('recKind').addEventListener('change', syncRecurringFormUi);
  el('recAccount').addEventListener('change', syncRecurringFormUi);
  el('recurringForm').addEventListener('submit', saveRecurringForm);
  el('recDeleteBtn').addEventListener('click', deleteRecurring);
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }

  const session = await readSession();
  if (!session) {
    location.replace('/family/login/?next=family-finance');
    return;
  }

  state.member = session.member;
  let tokenKey;
  try {
    tokenKey = await deriveFamilyTokenKey(session.rawKey);
  } finally {
    session.rawKey.fill(0);
  }

  const { token } = await loadFamilyWriteToken(tokenKey);
  if (!token) {
    showAuthError(
      '尚未配置 meta_family 专属同步令牌（PAT）。请前往家庭设置完成一次性配置后再进入 Family Finance。',
      { showSettings: true },
    );
    return;
  }

  state.store = new FamilyGitHubStore(token, state.member);
  el('memberBadge').textContent = session.username || state.member;

  try {
    state.SQL = await loadSqlJs();
  } catch (err) {
    showAuthError(`SQLite 引擎初始化失败：${err.message || err}`);
    return;
  }

  bindEvents();

  const hasCache = await loadFromCacheFirst();
  el('appLoading').classList.add('hidden');
  el('financeApp').classList.remove('hidden');

  if (hasCache) {
    renderAll();
    setSyncStatus('syncing', '后台同步中…');
    syncFromRemote({ silent: true });
  } else {
    await syncFromRemote({ silent: true });
  }
}

init();
