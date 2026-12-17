import { clearSession, readSession } from '/family/session.js?v=3';
import { deriveFamilyTokenKey, loadFamilyWriteToken } from '/family/write-token.js?v=1';
import {
  FamilyGitHubStore,
  hydrateFinanceDb,
  loadSqlJs,
  parseJsonl,
  queryRows,
} from '/family/family-db.js?v=3';
import {
  ACCOUNT_TYPE_MAP,
  ACCOUNT_TYPES,
  TX_KIND_LABELS,
  buildCategoryMatrix,
  buildFxMap,
  buildTrendSeries,
  evaluateBudgets,
  formatMoney,
  ledgerShardPath,
  makeId,
  nowTimeHm,
  shiftYearMonth,
  summarizeNetWorth,
  toSgd,
  todayIsoDate,
  transactionsToCsv,
  txToSgd,
} from './finance-model.js?v=3';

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
  matrixKind: 'expense',
  matrixExcludeFixed: true,
  budgetMonth: currentYm,
  settingsCatKind: 'expense',
  templateGroupFilter: 'all',
  txTemplateGroupFilter: 'all',
  editingTxId: null,
  txKind: 'template',
  editingAccountId: null,
  editingAccountBalance: null,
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

const FINANCE_CONFIG_SHARDS = {
  meta: 'finance/config/meta.json',
  fx_rates: 'finance/config/fx_rates.json',
  accounts: 'finance/config/accounts.json',
  categories: 'finance/config/categories.json',
  recurring: 'finance/config/recurring.json',
  budgets: 'finance/config/budgets.json',
};

function assembleFinanceConfig(docs) {
  const metaDoc = docs.meta || {};
  const fxDoc = docs.fx_rates || {};
  const accDoc = docs.accounts || {};
  const catDoc = docs.categories || {};
  const recDoc = docs.recurring || {};
  const budDoc = docs.budgets || {};

  const meta = { ...(metaDoc.meta || {}) };
  if (fxDoc.source) meta.fx_source = fxDoc.source;
  if (fxDoc.updated_at) meta.fx_auto_updated_at = fxDoc.updated_at;

  const timestamps = [metaDoc, fxDoc, accDoc, catDoc, recDoc, budDoc]
    .map((d) => String(d.updated_at || ''))
    .filter(Boolean)
    .sort();

  return {
    version: metaDoc.version || 1,
    updated_at: timestamps[timestamps.length - 1] || new Date().toISOString(),
    meta,
    fx_rates: fxDoc.rates || [],
    accounts: accDoc.items || [],
    categories: catDoc.items || [],
    recurring: recDoc.items || [],
    budgets: budDoc.items || [],
  };
}

function stripFxMeta(meta) {
  const clean = { ...(meta || {}) };
  delete clean.fx_source;
  delete clean.fx_auto_updated_at;
  return clean;
}

async function loadFromCacheFirst() {
  const cached = await state.store.readCachedPrefix('finance/');
  if (!cached.length) return false;
  const byPath = new Map(cached.map((f) => [f.path, f]));
  try {
    const hasShards = Object.values(FINANCE_CONFIG_SHARDS).some((p) => byPath.has(p));
    if (hasShards) {
      const docs = {};
      for (const [key, path] of Object.entries(FINANCE_CONFIG_SHARDS)) {
        const hit = byPath.get(path);
        docs[key] = hit ? JSON.parse(hit.text) : {};
      }
      state.config = assembleFinanceConfig(docs);
    } else {
      const legacy = byPath.get('finance/config.json');
      if (!legacy) return false;
      state.config = JSON.parse(legacy.text);
    }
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
    const shardEntries = Object.entries(FINANCE_CONFIG_SHARDS);
    const [shardResults, events] = await Promise.all([
      Promise.all(shardEntries.map(([, path]) => state.store.readFile(path))),
      state.store.loadDomainShards('finance/ledger'),
    ]);
    const hasShards = shardResults.some(Boolean);
    if (hasShards) {
      const docs = {};
      shardEntries.forEach(([key], idx) => {
        docs[key] = shardResults[idx] ? JSON.parse(shardResults[idx].text) : {};
      });
      state.config = assembleFinanceConfig(docs);
    } else {
      const legacy = await state.store.readFile('finance/config.json');
      if (!legacy) {
        throw new Error('meta_family 缺少 finance/config/ 配置目录，请先初始化账本配置。');
      }
      state.config = JSON.parse(legacy.text);
    }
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
    if (active) btn.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  });
  ['ledger', 'accounts', 'trends', 'budgets', 'categories', 'templates', 'settings'].forEach((name) => {
    el(`view-${name}`).classList.toggle('hidden', name !== tab);
  });
  renderAll();
}

function renderAll() {
  if (!state.config || !state.db) return;
  populateFilterSelects();
  if (state.activeTab === 'ledger') renderLedgerView();
  if (state.activeTab === 'accounts') renderAccountsView();
  if (state.activeTab === 'trends') renderTrendsView();
  if (state.activeTab === 'budgets') renderBudgetsView();
  if (state.activeTab === 'categories') renderCategoriesView();
  if (state.activeTab === 'templates') renderTemplatesView();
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
    const sgd = txToSgd(tx, fxMap);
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
      const sgd = txToSgd(tx, fxMap);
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
        const sgd = txToSgd(tx, fxMap);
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
    grid.dataset.accountType = typeInfo.key;
    for (const acc of list) {
      const card = node('article', `account-card${Number(acc.archived) ? ' archived' : ''}`);
      card.dataset.accountId = acc.id;
      card.draggable = true;

      const top = node('div', 'account-card-top');
      const left = node('div');
      left.appendChild(node('div', 'account-name', acc.name));
      const tags = node('div', 'account-tags');
      tags.appendChild(node('span', `tx-badge ${acc.owner === 'S' ? 'tx-badge-s' : acc.owner === 'Z' ? 'tx-badge-z' : 'tx-badge-muted'}`, acc.owner));
      tags.appendChild(node('span', 'tx-badge tx-badge-muted', acc.currency));
      if (Number(acc.archived)) tags.appendChild(node('span', 'tx-badge tx-badge-muted', '已归档'));
      left.appendChild(tags);
      top.appendChild(left);

      const handle = node('button', 'drag-handle', '⋮⋮');
      handle.type = 'button';
      handle.title = '按住拖动调整账户顺序';
      handle.setAttribute('aria-label', `拖动调整 ${acc.name} 顺序`);
      top.appendChild(handle);
      card.appendChild(top);

      const balEl = node('div', `account-balance${Number(acc.balance) < 0 ? ' negative' : ''}`, formatMoney(acc.balance, acc.currency));
      card.appendChild(balEl);

      const subParts = [];
      if (acc.currency !== 'SGD') subParts.push(`折合 ${formatMoney(acc.balance_sgd, 'SGD')}`);
      subParts.push(acc.last_calibrated_date ? `校准于 ${acc.last_calibrated_date}` : '未校准初始余额');
      card.appendChild(node('div', 'account-balance-sub', subParts.join(' · ')));

      const actions = node('div', 'account-card-actions');
      const editBtn = node('button', 'btn-secondary btn-sm', '编辑 / 更新余额');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openAccountDialog(getAccountMap().get(acc.id), acc));
      actions.appendChild(editBtn);

      const ledgerBtn = node('button', 'btn-ghost btn-sm', '看流水');
      ledgerBtn.type = 'button';
      ledgerBtn.addEventListener('click', () => {
        state.filters.account = acc.id;
        state.ledgerAllMonths = true;
        switchTab('ledger');
      });
      actions.appendChild(ledgerBtn);

      card.appendChild(actions);
      grid.appendChild(card);
    }
    wireAccountGridDrag(grid);
    section.appendChild(grid);
    container.appendChild(section);
  }

  if (!renderedCount) {
    container.appendChild(node('div', 'empty-state', '当前筛选下没有账户。'));
  }
}

function wireAccountGridDrag(grid) {
  let draggedCard = null;
  let initialOrder = '';

  const snapshotOrder = () => [...grid.querySelectorAll('.account-card')].map((c) => c.dataset.accountId).join(',');

  // Desktop HTML5 Drag & Drop
  grid.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.account-card');
    if (!card || !grid.contains(card)) return;
    draggedCard = card;
    initialOrder = snapshotOrder();
    card.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', card.dataset.accountId || '');
    }
  });

  grid.addEventListener('dragover', (e) => {
    if (!draggedCard) return;
    e.preventDefault();
    const target = e.target.closest('.account-card');
    if (!target || target === draggedCard || !grid.contains(target)) return;
    grid.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
    target.classList.add('drag-over');
    const rect = target.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2 || e.clientX > rect.left + rect.width / 2;
    grid.insertBefore(draggedCard, after ? target.nextSibling : target);
  });

  grid.addEventListener('dragend', () => {
    if (!draggedCard) return;
    draggedCard.classList.remove('dragging');
    grid.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
    const nextOrder = snapshotOrder();
    draggedCard = null;
    if (nextOrder && nextOrder !== initialOrder) {
      persistAccountOrder(grid);
    }
  });

  // Touch / Mobile Pointer Drag on handle
  grid.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const handle = e.target.closest('.drag-handle');
    if (!handle) return;
    const card = handle.closest('.account-card');
    if (!card || !grid.contains(card)) return;
    e.preventDefault();
    draggedCard = card;
    initialOrder = snapshotOrder();
    card.classList.add('dragging');
    handle.setPointerCapture?.(e.pointerId);

    const onMove = (ev) => {
      if (!draggedCard) return;
      const elAtPoint = document.elementFromPoint(ev.clientX, ev.clientY);
      const target = elAtPoint?.closest?.('.account-card');
      if (!target || target === draggedCard || !grid.contains(target)) return;
      const rect = target.getBoundingClientRect();
      const after = ev.clientY > rect.top + rect.height / 2;
      grid.insertBefore(draggedCard, after ? target.nextSibling : target);
    };

    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      if (!draggedCard) return;
      draggedCard.classList.remove('dragging');
      const nextOrder = snapshotOrder();
      draggedCard = null;
      if (nextOrder && nextOrder !== initialOrder) {
        persistAccountOrder(grid);
      }
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });
}

async function persistAccountOrder(grid) {
  const orderedIds = [...grid.querySelectorAll('.account-card')].map((c) => c.dataset.accountId).filter(Boolean);
  if (orderedIds.length < 2) return;

  await updateFinanceConfig(
    (cfg) => {
      const accounts = cfg.accounts || [];
      const currentSlots = orderedIds
        .map((id) => accounts.find((a) => a.id === id)?.sort_order ?? 0)
        .sort((a, b) => a - b);
      // Ensure strictly increasing sort_order slots
      for (let i = 1; i < currentSlots.length; i += 1) {
        if (currentSlots[i] <= currentSlots[i - 1]) currentSlots[i] = currentSlots[i - 1] + 1;
      }
      orderedIds.forEach((id, idx) => {
        const acc = accounts.find((a) => a.id === id);
        if (acc) {
          acc.sort_order = currentSlots[idx];
          acc.updated_at = new Date().toISOString();
        }
      });
    },
    'feat(finance): reorder accounts via drag-and-drop',
    '账户顺序已保存',
  );
}

// ============================================================================
// View 3: Trends Analysis (KPI + Breakdown + Monthly Trend + Category Matrix)
// ============================================================================

function renderTrendsView() {
  const isYear = state.reportMode === 'year';
  const period = isYear ? state.reportYear : state.reportMonth;
  el('reportPeriodLabel').textContent = isYear ? `${period} 年` : period;
  document.querySelectorAll('[data-report-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.reportMode === state.reportMode);
  });
  document.querySelectorAll('[data-matrix-kind]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.matrixKind === state.matrixKind);
  });

  const fxMap = getFxMap();
  const catMap = getCategoryMap();
  const allTxs = getAllTransactions();

  const periodTxs = allTxs.filter((tx) => String(tx.tx_date || '').startsWith(period) && Number(tx.include_in_stats));
  let expTotal = 0;
  let incTotal = 0;
  const catTotals = new Map();
  const memberTotals = { Z: { amount: 0, count: 0 }, S: { amount: 0, count: 0 }, import: { amount: 0, count: 0 } };

  for (const tx of periodTxs) {
    const sgd = txToSgd(tx, fxMap);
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

  // Overall income/expense trend chart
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

  // Category × Month comparison matrix
  const matrixKindLabel = state.matrixKind === 'income' ? '收入' : '支出';
  const isExpenseMatrix = state.matrixKind === 'expense';
  el('matrixExcludeFixedWrap').classList.toggle('hidden', !isExpenseMatrix);
  el('matrixExcludeFixed').checked = state.matrixExcludeFixed;
  el('matrixTitle').textContent = isYear
    ? `${period} 年${matrixKindLabel}分类月度对比矩阵（SGD）`
    : `近 6 个月${matrixKindLabel}分类月度对比矩阵（SGD）`;
  el('matrixSubtitle').textContent = !isExpenseMatrix
    ? '按一级大类横向对比各月收入金额'
    : (state.matrixExcludeFixed
      ? '已排除「固定开支」大类，直观呈现各月日常弹性支出'
      : '按一级大类横向对比各月支出金额（含固定开支与不含固定开支小计）');
  renderCategoryMatrix(allTxs, catMap, fxMap, series, state.matrixKind);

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
}

function renderCategoryMatrix(allTxs, catMap, fxMap, months, kind) {
  const box = el('reportCategoryMatrix');
  box.textContent = '';
  const matrix = buildCategoryMatrix(allTxs, catMap, fxMap, months, kind);
  const excludeFixed = kind === 'expense' && state.matrixExcludeFixed;
  const visibleRows = excludeFixed ? matrix.rows.filter((r) => !r.isFixed) : matrix.rows;

  if (!visibleRows.length) {
    const msg = excludeFixed && matrix.hasFixed
      ? '该周期内排除「固定开支」后暂无其他支出数据。'
      : `该周期内暂无计入报表的${kind === 'income' ? '收入' : '支出'}数据。`;
    box.appendChild(node('div', 'empty-state', msg));
    return;
  }

  const fmtCell = (val) => (val === 0 ? '—' : Number(val).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }));

  const table = node('table', 'matrix-table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.appendChild(node('th', '', kind === 'income' ? '收入大类' : '支出大类'));
  for (const m of matrix.months) {
    headRow.appendChild(node('th', '', m.label));
  }
  headRow.appendChild(node('th', 'matrix-total-col', '周期合计'));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const row of visibleRows) {
    const tr = node('tr', row.isFixed ? 'matrix-row-fixed' : '');
    const nameTd = document.createElement('td');
    nameTd.textContent = row.group;
    if (row.isFixed) nameTd.appendChild(node('span', 'matrix-tag', '固定'));
    tr.appendChild(nameTd);
    for (const v of row.values) {
      const td = node('td', v === 0 ? 'matrix-zero' : '', fmtCell(v));
      if (v !== 0) td.title = formatMoney(v, 'SGD');
      tr.appendChild(td);
    }
    const totTd = node('td', 'matrix-total-col', fmtCell(row.total));
    totTd.title = formatMoney(row.total, 'SGD');
    tr.appendChild(totTd);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  const tfoot = document.createElement('tfoot');
  if (excludeFixed) {
    const nfTr = node('tr', 'matrix-row-nonfixed');
    nfTr.appendChild(node('td', '', '日常支出合计（不含固定开支）'));
    for (const v of matrix.nonFixedTotals) {
      const td = node('td', '', fmtCell(v));
      td.title = formatMoney(v, 'SGD');
      nfTr.appendChild(td);
    }
    const nfGrand = node('td', 'matrix-total-col', fmtCell(matrix.nonFixedGrandTotal));
    nfGrand.title = formatMoney(matrix.nonFixedGrandTotal, 'SGD');
    nfTr.appendChild(nfGrand);
    tfoot.appendChild(nfTr);
  } else {
    const sumTr = document.createElement('tr');
    sumTr.appendChild(node('td', '', kind === 'income' ? '全部收入合计' : '全部支出合计'));
    for (const v of matrix.totals) {
      const td = node('td', '', fmtCell(v));
      td.title = formatMoney(v, 'SGD');
      sumTr.appendChild(td);
    }
    const grandTd = node('td', 'matrix-total-col', fmtCell(matrix.grandTotal));
    grandTd.title = formatMoney(matrix.grandTotal, 'SGD');
    sumTr.appendChild(grandTd);
    tfoot.appendChild(sumTr);

    if (kind === 'expense' && matrix.hasFixed) {
      const nfTr = node('tr', 'matrix-row-nonfixed');
      nfTr.appendChild(node('td', '', '不含固定开支'));
      for (const v of matrix.nonFixedTotals) {
        const td = node('td', '', fmtCell(v));
        td.title = formatMoney(v, 'SGD');
        nfTr.appendChild(td);
      }
      const nfGrand = node('td', 'matrix-total-col', fmtCell(matrix.nonFixedGrandTotal));
      nfGrand.title = formatMoney(matrix.nonFixedGrandTotal, 'SGD');
      nfTr.appendChild(nfGrand);
      tfoot.appendChild(nfTr);
    }
  }

  table.appendChild(tfoot);
  box.appendChild(table);
}

// ============================================================================
// View 4: Budgets Management
// ============================================================================

function renderBudgetsView() {
  const period = state.budgetMonth;
  el('budgetMonthLabel').textContent = period;
  el('budgetPeriodHint').textContent = `${period} 预算进度（当月专属预算优先于每月默认预算）`;

  const fxMap = getFxMap();
  const catMap = getCategoryMap();
  const allTxs = getAllTransactions();
  const monthBudgetExpenses = [];
  for (const tx of allTxs) {
    if (tx.kind === 'expense' && Number(tx.include_in_budget) && String(tx.tx_date || '').startsWith(period)) {
      monthBudgetExpenses.push({ ...tx, amount_sgd: txToSgd(tx, fxMap) });
    }
  }

  const listBox = el('budgetList');
  listBox.textContent = '';
  const evaluated = evaluateBudgets(state.config.budgets || [], monthBudgetExpenses, period, catMap);
  if (!evaluated.length) {
    listBox.appendChild(node('div', 'empty-state', '尚未设置月度预算，点击右上角「+ 设置预算」即可添加。'));
    return;
  }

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

// ============================================================================
// View 5: Categories Management (Tree Structure)
// ============================================================================

function renderCategoriesView() {
  document.querySelectorAll('[data-cat-kind]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.catKind === state.settingsCatKind);
  });

  const catBox = el('categoryManageList');
  catBox.textContent = '';
  const cats = (state.config.categories || [])
    .filter((c) => c.kind === state.settingsCatKind)
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  const groups = new Map();
  for (const c of cats) {
    const g = c.group_name || '其他';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(c);
  }

  const activeCount = cats.filter((c) => !Number(c.archived)).length;
  el('catTreeStats').textContent = `${groups.size} 个大类 · ${activeCount} 个启用子类（按住 ⋮⋮ 可拖拽排序）`;

  if (!groups.size) {
    catBox.appendChild(node('div', 'empty-state', '暂无分类，点击右上角「+ 新增分类」开始创建。'));
    return;
  }

  for (const [groupName, children] of groups.entries()) {
    const details = document.createElement('details');
    details.className = 'cat-tree-group';
    details.dataset.groupName = groupName;
    details.open = true;

    const summary = document.createElement('summary');
    summary.className = 'cat-tree-summary';
    summary.draggable = true;

    const left = node('div', 'cat-tree-head-left');
    const grpHandle = node('span', 'drag-handle cat-group-handle', '⋮⋮');
    grpHandle.title = '拖动调整大类顺序';
    grpHandle.setAttribute('aria-label', `拖动调整大类 ${groupName} 顺序`);
    grpHandle.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    left.appendChild(grpHandle);
    left.appendChild(node('span', 'cat-tree-chevron', '▸'));
    left.appendChild(node('span', 'cat-tree-group-name', groupName));
    left.appendChild(node('span', 'cat-tree-count', `${children.length} 项`));
    summary.appendChild(left);

    const headActions = node('div', 'cat-tree-head-actions');
    const renameGrpBtn = node('button', 'btn-ghost btn-sm', '改名');
    renameGrpBtn.type = 'button';
    renameGrpBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      renameCategoryGroup(state.settingsCatKind, groupName);
    });
    headActions.appendChild(renameGrpBtn);

    const addSubBtn = node('button', 'btn-ghost btn-sm', '+ 添加子类');
    addSubBtn.type = 'button';
    addSubBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openCategoryDialog(null, { kind: state.settingsCatKind, group_name: groupName });
    });
    headActions.appendChild(addSubBtn);

    const delGrpBtn = node('button', 'btn-ghost btn-sm btn-ghost-danger', '删除');
    delGrpBtn.type = 'button';
    delGrpBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      deleteCategoryGroup(state.settingsCatKind, groupName);
    });
    headActions.appendChild(delGrpBtn);
    summary.appendChild(headActions);
    details.appendChild(summary);

    const childrenBox = node('div', 'cat-tree-children');
    childrenBox.dataset.groupName = groupName;
    for (const c of children) {
      const archived = Boolean(Number(c.archived));
      const row = node('div', `cat-tree-node${archived ? ' archived' : ''}`);
      row.dataset.catId = c.id;
      row.draggable = true;

      const nodeLeft = node('div', 'cat-tree-node-left');
      const leafHandle = node('span', 'drag-handle cat-leaf-handle', '⋮⋮');
      leafHandle.title = '拖动调整子类顺序或跨大类移动';
      leafHandle.setAttribute('aria-label', `拖动调整分类 ${c.name} 顺序`);
      nodeLeft.appendChild(leafHandle);
      nodeLeft.appendChild(node('span', 'cat-tree-leaf-name', c.name));
      if (archived) nodeLeft.appendChild(node('span', 'tx-badge tx-badge-muted', '已归档'));
      row.appendChild(nodeLeft);

      const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openCategoryDialog(c));
      row.appendChild(editBtn);
      childrenBox.appendChild(row);
    }

    details.appendChild(childrenBox);
    catBox.appendChild(details);
  }

  wireCategoryTreeDrag(catBox);
}

function snapshotCategoryTree(catBox) {
  return [...catBox.querySelectorAll('.cat-tree-group')].map((grp) => {
    const gName = grp.dataset.groupName || '';
    const ids = [...grp.querySelectorAll('.cat-tree-node')].map((n) => n.dataset.catId).join(',');
    return `${gName}:[${ids}]`;
  }).join('|');
}

function wireCategoryTreeDrag(catBox) {
  if (catBox.dataset.dragWired) return;
  catBox.dataset.dragWired = '1';
  let dragType = null; // 'group' | 'leaf'
  let draggedEl = null;
  let initialSnap = '';

  const clearDragStyles = () => {
    catBox.querySelectorAll('.dragging, .drag-over').forEach((n) => {
      n.classList.remove('dragging', 'drag-over');
    });
  };

  // Desktop HTML5 Drag & Drop
  catBox.addEventListener('dragstart', (e) => {
    const leaf = e.target.closest('.cat-tree-node');
    if (leaf && catBox.contains(leaf)) {
      e.stopPropagation();
      dragType = 'leaf';
      draggedEl = leaf;
      initialSnap = snapshotCategoryTree(catBox);
      leaf.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', leaf.dataset.catId || '');
      }
      return;
    }
    const summary = e.target.closest('.cat-tree-summary');
    const grp = summary?.closest('.cat-tree-group');
    if (grp && catBox.contains(grp)) {
      dragType = 'group';
      draggedEl = grp;
      initialSnap = snapshotCategoryTree(catBox);
      grp.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', grp.dataset.groupName || '');
      }
    }
  });

  catBox.addEventListener('dragover', (e) => {
    if (!draggedEl || !dragType) return;
    e.preventDefault();
    catBox.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));

    if (dragType === 'group') {
      const targetGrp = e.target.closest('.cat-tree-group');
      if (!targetGrp || targetGrp === draggedEl || !catBox.contains(targetGrp)) return;
      targetGrp.classList.add('drag-over');
      const rect = targetGrp.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      catBox.insertBefore(draggedEl, after ? targetGrp.nextSibling : targetGrp);
      return;
    }

    if (dragType === 'leaf') {
      const targetLeaf = e.target.closest('.cat-tree-node');
      if (targetLeaf && targetLeaf !== draggedEl && catBox.contains(targetLeaf)) {
        targetLeaf.classList.add('drag-over');
        const container = targetLeaf.parentElement;
        const rect = targetLeaf.getBoundingClientRect();
        const after = e.clientY > rect.top + rect.height / 2;
        container.insertBefore(draggedEl, after ? targetLeaf.nextSibling : targetLeaf);
        return;
      }
      const targetGrp = e.target.closest('.cat-tree-group');
      if (targetGrp && catBox.contains(targetGrp)) {
        targetGrp.classList.add('drag-over');
        const container = targetGrp.querySelector('.cat-tree-children');
        if (container && draggedEl.parentElement !== container) {
          targetGrp.open = true;
          container.appendChild(draggedEl);
        }
      }
    }
  });

  catBox.addEventListener('dragend', () => {
    if (!draggedEl) return;
    clearDragStyles();
    const nextSnap = snapshotCategoryTree(catBox);
    draggedEl = null;
    dragType = null;
    if (nextSnap && nextSnap !== initialSnap) {
      persistCategoryTreeOrder(catBox);
    }
  });

  // Mobile / Touch Pointer Drag on handles
  catBox.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const leafHandle = e.target.closest('.cat-leaf-handle');
    const grpHandle = e.target.closest('.cat-group-handle');
    const handle = leafHandle || grpHandle;
    if (!handle) return;

    const targetItem = leafHandle ? handle.closest('.cat-tree-node') : handle.closest('.cat-tree-group');
    if (!targetItem || !catBox.contains(targetItem)) return;

    e.preventDefault();
    e.stopPropagation();
    dragType = leafHandle ? 'leaf' : 'group';
    draggedEl = targetItem;
    initialSnap = snapshotCategoryTree(catBox);
    targetItem.classList.add('dragging');
    handle.setPointerCapture?.(e.pointerId);

    const onMove = (ev) => {
      if (!draggedEl) return;
      const elAt = document.elementFromPoint(ev.clientX, ev.clientY);
      if (!elAt) return;
      if (dragType === 'group') {
        const targetGrp = elAt.closest?.('.cat-tree-group');
        if (!targetGrp || targetGrp === draggedEl || !catBox.contains(targetGrp)) return;
        const rect = targetGrp.getBoundingClientRect();
        const after = ev.clientY > rect.top + rect.height / 2;
        catBox.insertBefore(draggedEl, after ? targetGrp.nextSibling : targetGrp);
      } else {
        const targetLeaf = elAt.closest?.('.cat-tree-node');
        if (targetLeaf && targetLeaf !== draggedEl && catBox.contains(targetLeaf)) {
          const container = targetLeaf.parentElement;
          const rect = targetLeaf.getBoundingClientRect();
          const after = ev.clientY > rect.top + rect.height / 2;
          container.insertBefore(draggedEl, after ? targetLeaf.nextSibling : targetLeaf);
          return;
        }
        const targetGrp = elAt.closest?.('.cat-tree-group');
        if (targetGrp && catBox.contains(targetGrp)) {
          const container = targetGrp.querySelector('.cat-tree-children');
          if (container && draggedEl.parentElement !== container) {
            targetGrp.open = true;
            container.appendChild(draggedEl);
          }
        }
      }
    };

    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      if (!draggedEl) return;
      clearDragStyles();
      const nextSnap = snapshotCategoryTree(catBox);
      draggedEl = null;
      dragType = null;
      if (nextSnap && nextSnap !== initialSnap) {
        persistCategoryTreeOrder(catBox);
      }
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });
}

async function persistCategoryTreeOrder(catBox) {
  const kind = state.settingsCatKind;
  const baseOrder = kind === 'income' ? 1000 : 10;
  const updates = [];
  let seq = 0;

  for (const grp of catBox.querySelectorAll('.cat-tree-group')) {
    const groupName = grp.dataset.groupName || '其他';
    for (const leaf of grp.querySelectorAll('.cat-tree-node')) {
      const catId = leaf.dataset.catId;
      if (!catId) continue;
      updates.push({ id: catId, group_name: groupName, sort_order: baseOrder + seq });
      seq += 1;
    }
  }
  if (!updates.length) return;

  const updateMap = new Map(updates.map((u) => [u.id, u]));
  const nowIso = new Date().toISOString();
  await updateFinanceConfig(
    (cfg) => {
      for (const cat of cfg.categories || []) {
        const u = updateMap.get(cat.id);
        if (u) {
          cat.group_name = u.group_name;
          cat.sort_order = u.sort_order;
          cat.updated_at = nowIso;
        }
      }
    },
    `feat(finance): reorder ${kind} category tree`,
    '分类顺序已保存',
  );
}

// ============================================================================
// View 6: Manual Templates Management (with Custom Categories & Drag Reorder)
// ============================================================================

const UNGROUPED_TEMPLATE_KEY = '__ungrouped__';

function getTemplateGroups() {
  const seen = new Set();
  const groups = [];
  for (const raw of (state.config.meta?.template_groups || [])) {
    const g = String(raw || '').trim();
    if (g && !seen.has(g)) {
      seen.add(g);
      groups.push(g);
    }
  }
  for (const rec of (state.config.recurring || [])) {
    const g = String(rec.group_name || '').trim();
    if (g && !seen.has(g)) {
      seen.add(g);
      groups.push(g);
    }
  }
  return groups;
}

async function addTemplateGroup() {
  const raw = prompt('请输入新的模板分类名称（例如：日常高频、固定开支、收入理财）：');
  if (raw === null) return;
  const name = raw.trim();
  if (!name) {
    showToast('模板分类名称不能为空', true);
    return;
  }
  if (name === '未分组' || name === '全部') {
    showToast('该名称为系统保留名，请换一个名称', true);
    return;
  }
  const existing = getTemplateGroups();
  if (existing.includes(name)) {
    showToast(`模板分类「${name}」已存在`, true);
    return;
  }
  await updateFinanceConfig(
    (cfg) => {
      cfg.meta = cfg.meta || {};
      const list = Array.isArray(cfg.meta.template_groups) ? [...cfg.meta.template_groups] : [];
      if (!list.includes(name)) list.push(name);
      cfg.meta.template_groups = list;
    },
    `feat(finance): add template group ${name}`,
    `已新增模板分类「${name}」`,
  );
}

async function renameTemplateGroup(oldName) {
  const raw = prompt(`将模板分类「${oldName}」重命名为：`, oldName);
  if (raw === null) return;
  const nextName = raw.trim();
  if (!nextName || nextName === oldName) return;
  if (nextName === '未分组' || nextName === '全部') {
    showToast('该名称为系统保留名，请换一个名称', true);
    return;
  }
  const existing = getTemplateGroups();
  if (existing.includes(nextName)) {
    showToast(`模板分类「${nextName}」已存在`, true);
    return;
  }

  const nowIso = new Date().toISOString();
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.meta = cfg.meta || {};
      const list = Array.isArray(cfg.meta.template_groups) ? [...cfg.meta.template_groups] : [];
      const idx = list.indexOf(oldName);
      if (idx >= 0) list[idx] = nextName;
      else list.push(nextName);
      cfg.meta.template_groups = list;
      for (const r of (cfg.recurring || [])) {
        if (String(r.group_name || '').trim() === oldName) {
          r.group_name = nextName;
          r.updated_at = nowIso;
        }
      }
    },
    `feat(finance): rename template group ${oldName} -> ${nextName}`,
    `模板分类已更名为「${nextName}」`,
  );
  if (ok && state.templateGroupFilter === oldName) state.templateGroupFilter = nextName;
  if (ok && state.txTemplateGroupFilter === oldName) state.txTemplateGroupFilter = nextName;
}

async function deleteTemplateGroup(groupName) {
  const affected = (state.config.recurring || []).filter(
    (r) => String(r.group_name || '').trim() === groupName,
  ).length;
  const msg = affected > 0
    ? `确认删除模板分类「${groupName}」？该分类下的 ${affected} 个模板不会被删除，将移至「未分组」。`
    : `确认删除空的模板分类「${groupName}」？`;
  if (!confirm(msg)) return;

  const nowIso = new Date().toISOString();
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.meta = cfg.meta || {};
      cfg.meta.template_groups = (cfg.meta.template_groups || []).filter((g) => String(g).trim() !== groupName);
      for (const r of (cfg.recurring || [])) {
        if (String(r.group_name || '').trim() === groupName) {
          r.group_name = '';
          r.updated_at = nowIso;
        }
      }
    },
    `feat(finance): delete template group ${groupName}`,
    `已删除模板分类「${groupName}」`,
  );
  if (ok && state.templateGroupFilter === groupName) state.templateGroupFilter = 'all';
  if (ok && state.txTemplateGroupFilter === groupName) state.txTemplateGroupFilter = 'all';
}

function buildTemplateCard(rec, accMap, catMap) {
  const enabled = Number(rec.enabled ?? 1) === 1;
  const acc = accMap.get(rec.account_id);
  const toAcc = accMap.get(rec.to_account_id);
  const cat = catMap.get(rec.category_id);

  const card = node('article', `recurring-card${enabled ? '' : ' disabled'}`);
  card.draggable = true;
  card.dataset.recurringId = rec.id;

  const top = node('div', 'recurring-top');
  const topLeft = node('div', 'recurring-top-left');
  const handle = node('span', 'drag-handle', '⋮⋮');
  handle.title = '拖拽调整模板顺序或跨分类移动';
  handle.setAttribute('aria-label', '拖拽调整模板顺序');
  topLeft.appendChild(handle);

  const info = node('div');
  info.appendChild(node('strong', '', rec.name));
  const sub = [
    TX_KIND_LABELS[rec.kind] || rec.kind,
    cat ? `${cat.group_name}/${cat.name}` : '',
    rec.kind === 'transfer' ? `${acc?.name || ''} → ${toAcc?.name || ''}` : (acc?.name || ''),
  ].filter(Boolean).join(' · ');
  info.appendChild(node('div', 'panel-sub', sub));
  topLeft.appendChild(info);
  top.appendChild(topLeft);

  const amtCls = rec.kind === 'income' ? 'amount-income' : rec.kind === 'transfer' ? 'amount-transfer' : 'amount-expense';
  const amtText = formatMoney(Number(rec.amount) || 0, rec.currency);
  top.appendChild(node('strong', `tx-amount ${amtCls}`, amtText));
  card.appendChild(top);

  if (!enabled || rec.note) {
    const badges = node('div', 'tx-title-line');
    if (!enabled) badges.appendChild(node('span', 'tx-badge tx-badge-muted', '已停用'));
    if (rec.note) badges.appendChild(node('span', 'panel-sub', rec.note));
    card.appendChild(badges);
  }

  const actions = node('div', 'recurring-actions');
  const useBtn = node('button', 'btn-primary btn-sm', '使用模板记账');
  useBtn.type = 'button';
  useBtn.addEventListener('click', () => {
    openTxDialog(null, {
      templateName: rec.name,
      kind: rec.kind,
      accountId: rec.account_id,
      toAccountId: rec.to_account_id || '',
      categoryId: rec.category_id || '',
      amount: Number(rec.amount) > 0 ? rec.amount : null,
      toAmount: rec.to_amount,
      note: rec.note || rec.name,
    });
  });
  actions.appendChild(useBtn);

  const editBtn = node('button', 'btn-ghost btn-sm', '编辑');
  editBtn.type = 'button';
  editBtn.addEventListener('click', () => openRecurringDialog(rec));
  actions.appendChild(editBtn);

  card.appendChild(actions);
  return card;
}

function renderTemplatesView() {
  const list = [...(state.config.recurring || [])].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  const groups = getTemplateGroups();
  const hasUngrouped = list.some((r) => !String(r.group_name || '').trim());

  // Validate active filter
  if (
    state.templateGroupFilter !== 'all'
    && state.templateGroupFilter !== UNGROUPED_TEMPLATE_KEY
    && !groups.includes(state.templateGroupFilter)
  ) {
    state.templateGroupFilter = 'all';
  }
  if (state.templateGroupFilter === UNGROUPED_TEMPLATE_KEY && !hasUngrouped) {
    state.templateGroupFilter = 'all';
  }

  // Render filter bar
  const filterBar = el('templateGroupFilterBar');
  filterBar.textContent = '';
  if (groups.length > 0) {
    filterBar.classList.remove('hidden');
    const filterItems = [
      { key: 'all', label: `全部（${list.length}）` },
      ...groups.map((g) => ({
        key: g,
        label: `${g}（${list.filter((r) => String(r.group_name || '').trim() === g).length}）`,
      })),
    ];
    if (hasUngrouped) {
      filterItems.push({
        key: UNGROUPED_TEMPLATE_KEY,
        label: `未分组（${list.filter((r) => !String(r.group_name || '').trim()).length}）`,
      });
    }
    for (const item of filterItems) {
      const btn = node('button', `chip-btn${state.templateGroupFilter === item.key ? ' active' : ''}`, item.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.templateGroupFilter = item.key;
        renderTemplatesView();
      });
      filterBar.appendChild(btn);
    }
  } else {
    filterBar.classList.add('hidden');
  }

  const accMap = getAccountMap();
  const catMap = getCategoryMap();
  const container = el('recurringList');
  container.textContent = '';

  if (!list.length && !groups.length) {
    container.appendChild(node('div', 'empty-state', '尚未配置记账模板。可先点击右上角「+ 新增模板分类」整理分组，再添加常用房租、水电煤、订餐、工资等模板。'));
    return;
  }

  // Determine sections to render
  const sections = [];
  if (state.templateGroupFilter === 'all') {
    for (const g of groups) {
      sections.push({
        key: g,
        label: g,
        isNamed: true,
        items: list.filter((r) => String(r.group_name || '').trim() === g),
      });
    }
    if (hasUngrouped || !groups.length) {
      sections.push({
        key: '',
        label: groups.length ? '未分组' : '全部模板',
        isNamed: false,
        items: list.filter((r) => !String(r.group_name || '').trim()),
      });
    }
  } else if (state.templateGroupFilter === UNGROUPED_TEMPLATE_KEY) {
    sections.push({
      key: '',
      label: '未分组',
      isNamed: false,
      items: list.filter((r) => !String(r.group_name || '').trim()),
    });
  } else {
    const g = state.templateGroupFilter;
    sections.push({
      key: g,
      label: g,
      isNamed: true,
      items: list.filter((r) => String(r.group_name || '').trim() === g),
    });
  }

  for (const sec of sections) {
    const secEl = node('section', 'template-group-section');
    const canDragGroup = sec.isNamed && state.templateGroupFilter === 'all' && groups.length > 1;
    if (sec.isNamed) secEl.dataset.groupKey = sec.key;
    if (canDragGroup) secEl.draggable = true;
    if (groups.length > 0 || sec.isNamed) {
      const head = node('div', 'template-group-head');
      const title = node('div', 'template-group-title');
      if (canDragGroup) {
        const gHandle = node('span', 'drag-handle group-drag-handle', '⋮⋮');
        gHandle.title = '拖拽调整模板分类顺序';
        gHandle.setAttribute('aria-label', '拖拽调整模板分类顺序');
        title.appendChild(gHandle);
      }
      title.appendChild(node('span', '', sec.label));
      title.appendChild(node('span', 'tx-badge tx-badge-muted', `${sec.items.length} 个`));
      head.appendChild(title);

      if (sec.isNamed) {
        const gActions = node('div', 'template-group-actions');
        const renBtn = node('button', 'btn-ghost btn-sm', '重命名');
        renBtn.type = 'button';
        renBtn.addEventListener('click', () => renameTemplateGroup(sec.key));
        gActions.appendChild(renBtn);

        const delBtn = node('button', 'btn-ghost btn-sm', '删除分类');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => deleteTemplateGroup(sec.key));
        gActions.appendChild(delBtn);
        head.appendChild(gActions);
      }
      secEl.appendChild(head);
    }

    const grid = node('div', 'recurring-list');
    grid.dataset.templateGroup = sec.key;
    if (!sec.items.length) {
      grid.appendChild(node('div', 'empty-state', '该分类暂无模板，可点击「+ 新增模板」或拖拽其他模板至此。'));
    } else {
      for (const rec of sec.items) {
        grid.appendChild(buildTemplateCard(rec, accMap, catMap));
      }
    }
    secEl.appendChild(grid);
    container.appendChild(secEl);
  }

  wireTemplateListDrag(container);
}

function wireTemplateListDrag(container) {
  if (container.dataset.dragWired) return;
  container.dataset.dragWired = '1';

  let draggedCard = null;
  let draggedGroup = null;
  let initialSnap = '';

  const snapshotOrder = () => {
    const groupOrder = [...container.querySelectorAll('.template-group-section[data-group-key]')]
      .map((s) => s.dataset.groupKey).join('|');
    const cards = [...container.querySelectorAll('.recurring-list')].flatMap((grid) => {
      const g = grid.dataset.templateGroup || '';
      return [...grid.querySelectorAll('.recurring-card')].map((c) => `${c.dataset.recurringId}:${g}`);
    }).join(',');
    return `${groupOrder}#${cards}`;
  };

  const clearDragStyles = () => {
    container.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
    container.querySelectorAll('.drag-over-group').forEach((n) => n.classList.remove('drag-over-group'));
  };

  // Move dragged group section relative to the named section under the pointer.
  // Ungrouped section always stays at the end, so only named sections are valid targets.
  const moveGroupTo = (clientY, elAtPoint) => {
    const target = elAtPoint?.closest?.('.template-group-section[data-group-key]');
    if (!target || target === draggedGroup || !container.contains(target)) return;
    clearDragStyles();
    target.classList.add('drag-over');
    const rect = target.getBoundingClientRect();
    const after = clientY > rect.top + rect.height / 2;
    container.insertBefore(draggedGroup, after ? target.nextSibling : target);
  };

  const moveCardTo = (clientX, clientY, elAtPoint, useX) => {
    const targetCard = elAtPoint?.closest?.('.recurring-card');
    if (targetCard && targetCard !== draggedCard && container.contains(targetCard)) {
      clearDragStyles();
      targetCard.classList.add('drag-over');
      const grid = targetCard.parentElement;
      const rect = targetCard.getBoundingClientRect();
      const after = clientY > rect.top + rect.height / 2 || (useX && clientX > rect.left + rect.width / 2);
      grid.insertBefore(draggedCard, after ? targetCard.nextSibling : targetCard);
      return;
    }
    const targetGrid = elAtPoint?.closest?.('.recurring-list');
    if (targetGrid && container.contains(targetGrid) && draggedCard.parentElement !== targetGrid) {
      clearDragStyles();
      targetGrid.classList.add('drag-over-group');
      const emptyHint = targetGrid.querySelector('.empty-state');
      if (emptyHint) emptyHint.remove();
      targetGrid.appendChild(draggedCard);
    }
  };

  const finishDrag = () => {
    const moved = draggedCard || draggedGroup;
    if (!moved) return;
    moved.classList.remove('dragging');
    clearDragStyles();
    const nextSnap = snapshotOrder();
    draggedCard = null;
    draggedGroup = null;
    if (nextSnap && nextSnap !== initialSnap) {
      persistTemplateOrder(container);
    }
  };

  // Desktop HTML5 Drag & Drop (cards within/across groups, and whole group sections)
  container.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.recurring-card');
    if (card && container.contains(card)) {
      draggedCard = card;
      initialSnap = snapshotOrder();
      card.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.dataset.recurringId || '');
      }
      return;
    }
    const section = e.target.closest('.template-group-section[data-group-key]');
    if (section && section.draggable && container.contains(section)) {
      draggedGroup = section;
      initialSnap = snapshotOrder();
      section.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', section.dataset.groupKey || '');
      }
    }
  });

  container.addEventListener('dragover', (e) => {
    if (!draggedCard && !draggedGroup) return;
    e.preventDefault();
    if (draggedGroup) moveGroupTo(e.clientY, e.target);
    else moveCardTo(e.clientX, e.clientY, e.target, true);
  });

  container.addEventListener('dragend', finishDrag);

  // Touch / Mobile Pointer Drag on handles
  container.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const handle = e.target.closest('.drag-handle');
    if (!handle) return;

    if (handle.classList.contains('group-drag-handle')) {
      const section = handle.closest('.template-group-section[data-group-key]');
      if (!section || !container.contains(section)) return;
      draggedGroup = section;
    } else {
      const card = handle.closest('.recurring-card');
      if (!card || !container.contains(card)) return;
      draggedCard = card;
    }
    e.preventDefault();
    initialSnap = snapshotOrder();
    (draggedCard || draggedGroup).classList.add('dragging');
    handle.setPointerCapture?.(e.pointerId);

    const onMove = (ev) => {
      const elAtPoint = document.elementFromPoint(ev.clientX, ev.clientY);
      if (!elAtPoint) return;
      if (draggedGroup) moveGroupTo(ev.clientY, elAtPoint);
      else if (draggedCard) moveCardTo(ev.clientX, ev.clientY, elAtPoint, false);
    };

    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      finishDrag();
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });
}

async function persistTemplateOrder(container) {
  const orderedEntries = [];
  for (const grid of container.querySelectorAll('.recurring-list')) {
    const groupName = grid.dataset.templateGroup || '';
    for (const card of grid.querySelectorAll('.recurring-card')) {
      const id = card.dataset.recurringId;
      if (id) orderedEntries.push({ id, groupName });
    }
  }
  const isFullView = state.templateGroupFilter === 'all';
  const groupOrder = isFullView
    ? [...container.querySelectorAll('.template-group-section[data-group-key]')].map((s) => s.dataset.groupKey)
    : null;
  if (!orderedEntries.length && !(groupOrder && groupOrder.length)) return;

  const nowIso = new Date().toISOString();
  await updateFinanceConfig(
    (cfg) => {
      const list = cfg.recurring || [];
      if (isFullView) {
        // Persist category order (keep any categories not rendered, appended at the end)
        cfg.meta = cfg.meta || {};
        const prev = Array.isArray(cfg.meta.template_groups) ? cfg.meta.template_groups : [];
        cfg.meta.template_groups = [...groupOrder, ...prev.filter((g) => !groupOrder.includes(g))];

        // Full view DOM order == category order then card order, so quick entry "全部" stays in sync
        orderedEntries.forEach(({ id, groupName }, idx) => {
          const rec = list.find((r) => r.id === id);
          if (rec) {
            rec.sort_order = idx + 1;
            rec.group_name = groupName;
            rec.updated_at = nowIso;
          }
        });
      } else {
        const slots = orderedEntries
          .map(({ id }) => list.find((r) => r.id === id)?.sort_order ?? 0)
          .sort((a, b) => a - b);
        for (let i = 1; i < slots.length; i += 1) {
          if (slots[i] <= slots[i - 1]) slots[i] = slots[i - 1] + 1;
        }
        orderedEntries.forEach(({ id, groupName }, idx) => {
          const rec = list.find((r) => r.id === id);
          if (rec) {
            rec.sort_order = slots[idx];
            rec.group_name = groupName;
            rec.updated_at = nowIso;
          }
        });
      }
    },
    'feat(finance): reorder templates and template categories via drag-and-drop',
    '模板顺序已保存',
  );
}

// ============================================================================
// View 7: Other Settings & Backup Export
// ============================================================================

function renderSettingsView() {
  const txs = getAllTransactions();
  el('dbStatsHint').textContent = `当前 SQLite 含 ${(state.config.accounts || []).length} 个账户、${(state.config.categories || []).length} 个分类、${txs.length} 笔流水`;

  // FX auto-update meta hint
  const fxSource = state.config.meta?.fx_source;
  const fxUpdated = state.config.meta?.fx_auto_updated_at;
  if (fxSource && fxUpdated) {
    el('fxAutoMetaHint').textContent = `最近自动更新：${fxUpdated.slice(0, 10)}（来源 ${fxSource}）。净资产按每日最新汇率折算，单笔交易记账后永久锁定当日汇率。`;
  }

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
    if (fx.updated_at && fx.currency !== 'SGD') {
      row.appendChild(node('span', 'fx-updated-tag', String(fx.updated_at).slice(0, 10)));
    }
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
}

// ============================================================================
// Shared Cascading Select Helpers (Account & Category)
// ============================================================================

const PREFERRED_CURRENCY_ORDER = ['SGD', 'CNY', 'USD', 'MYR', 'JPY'];

function populateCurrencyFilter(sel, preferred = 'all') {
  const curSet = new Set();
  for (const a of (state.config.accounts || [])) {
    if (!Number(a.archived) && a.currency) {
      curSet.add(String(a.currency).toUpperCase());
    }
  }
  const prefUpper = preferred && preferred !== 'all' ? String(preferred).toUpperCase() : 'all';
  if (prefUpper !== 'all') curSet.add(prefUpper);

  const ordered = [
    ...PREFERRED_CURRENCY_ORDER.filter((c) => curSet.has(c)),
    ...[...curSet].filter((c) => !PREFERRED_CURRENCY_ORDER.includes(c)).sort(),
  ];

  sel.textContent = '';
  sel.appendChild(new Option('全部币种', 'all'));
  for (const c of ordered) {
    sel.appendChild(new Option(c, c));
  }
  sel.value = ordered.includes(prefUpper) ? prefUpper : 'all';
}

function populateFilteredAccounts(
  sel,
  { owner = 'all', currency = 'all', accountType = 'all', includeAccountId = null, preferredId = '' } = {},
) {
  const filtered = (state.config.accounts || [])
    .filter((a) => {
      if (Number(a.archived) && a.id !== includeAccountId) return false;
      if (owner && owner !== 'all' && a.owner !== owner) return false;
      if (currency && currency !== 'all' && String(a.currency || '').toUpperCase() !== currency) return false;
      if (accountType && accountType !== 'all' && a.account_type !== accountType) return false;
      return true;
    })
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  sel.textContent = '';
  if (!filtered.length) {
    const emptyOpt = new Option('当前筛选下无匹配账户', '');
    emptyOpt.disabled = true;
    sel.appendChild(emptyOpt);
    sel.value = '';
    return;
  }

  for (const a of filtered) {
    sel.appendChild(new Option(`${a.name} (${a.currency})`, a.id));
  }
  if (preferredId && filtered.some((a) => a.id === preferredId)) {
    sel.value = preferredId;
  } else {
    sel.value = filtered[0].id;
  }
}

function populateCascadingCategories(
  groupSel,
  subSel,
  kind,
  { preferredCatId = '', preferredGroup = '', includeCategoryId = null } = {},
) {
  const cats = (state.config.categories || [])
    .filter((c) => c.kind === kind && (!Number(c.archived) || (includeCategoryId && c.id === includeCategoryId)))
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  const byGroup = new Map();
  for (const c of cats) {
    const g = c.group_name || '未分组';
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(c);
  }

  groupSel.textContent = '';
  subSel.textContent = '';

  if (!byGroup.size) {
    const gOpt = new Option('暂无大类', '');
    gOpt.disabled = true;
    groupSel.appendChild(gOpt);
    const sOpt = new Option('暂无二级分类', '');
    sOpt.disabled = true;
    subSel.appendChild(sOpt);
    return;
  }

  const groups = [...byGroup.keys()];
  for (const g of groups) {
    groupSel.appendChild(new Option(g, g));
  }

  let targetGroup = '';
  if (preferredCatId) {
    const matched = cats.find((c) => c.id === preferredCatId);
    if (matched) targetGroup = matched.group_name || '未分组';
  }
  if (!targetGroup && preferredGroup && byGroup.has(preferredGroup)) {
    targetGroup = preferredGroup;
  }
  if (!targetGroup) {
    targetGroup = groups[0];
  }
  groupSel.value = targetGroup;

  const subItems = byGroup.get(targetGroup) || [];
  for (const c of subItems) {
    subSel.appendChild(new Option(c.name, c.id));
  }
  if (preferredCatId && subItems.some((c) => c.id === preferredCatId)) {
    subSel.value = preferredCatId;
  } else if (subItems.length) {
    subSel.value = subItems[0].id;
  }
}

function applyAccountFiltersFor(memberSel, currencySel, typeSel, accId, fallbackMember) {
  const acc = accId ? getAccountMap().get(accId) : null;
  if (acc) {
    memberSel.value = (acc.owner === 'Z' || acc.owner === 'S') ? acc.owner : fallbackMember;
    populateCurrencyFilter(currencySel, acc.currency || 'all');
    typeSel.value = acc.account_type || 'all';
  } else {
    memberSel.value = fallbackMember;
    populateCurrencyFilter(currencySel, 'all');
    typeSel.value = 'all';
  }
}

// ============================================================================
// Dialog 1: Quick Entry / Edit Transaction
// ============================================================================

function syncTxAccountDropdown(preferredId = '') {
  const editingTx = state.editingTxId
    ? getAllTransactions().find((t) => t.id === state.editingTxId)
    : null;
  populateFilteredAccounts(el('txAccount'), {
    owner: el('txMemberFilter').value,
    currency: el('txCurrencyFilter').value,
    accountType: el('txAccountTypeFilter').value,
    includeAccountId: editingTx?.account_id || null,
    preferredId: preferredId || el('txAccount').value,
  });
}

function syncTxCategoryDropdowns(preferredCatId = '', preferredGroup = '') {
  if (state.txKind !== 'expense' && state.txKind !== 'income') return;
  const editingTx = state.editingTxId
    ? getAllTransactions().find((t) => t.id === state.editingTxId)
    : null;
  populateCascadingCategories(el('txCategoryGroup'), el('txCategoryId'), state.txKind, {
    preferredCatId,
    preferredGroup,
    includeCategoryId: editingTx?.category_id || null,
  });
}

function openTxDialog(tx = null, preset = {}) {
  if (tx?.kind === 'balance_update') {
    const acc = getAccountMap().get(tx.account_id);
    const balRow = getAccountBalances().find((b) => b.id === tx.account_id);
    if (acc) {
      openAccountDialog(acc, balRow || null);
      return;
    }
  }

  state.editingTxId = tx ? tx.id : null;
  state.txKind = tx ? tx.kind : (preset.kind || 'template');

  el('txDialogTitle').textContent = tx
    ? '编辑流水'
    : (preset.templateName ? `模板记账 · ${preset.templateName}` : '记一笔');
  el('txFormError').classList.add('hidden');
  el('txDeleteBtn').classList.toggle('hidden', !tx);
  el('txSaveContinueBtn').classList.toggle('hidden', Boolean(tx));
  el('txTemplateTab').classList.toggle('hidden', Boolean(tx));

  // Populate transfer destination accounts (all active accounts, since transfers can cross owner/currency/type)
  const activeAccounts = (state.config.accounts || [])
    .filter((a) => !Number(a.archived) || (tx && (a.id === tx.account_id || a.id === tx.to_account_id)))
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  const toAccSel = el('txToAccount');
  toAccSel.textContent = '';
  for (const a of activeAccounts) {
    toAccSel.appendChild(new Option(`${a.name} (${a.currency})`, a.id));
  }

  // Initialize cascading filters for primary account
  const targetAccId = preset.accountId || tx?.account_id || '';
  const fallbackMember = (tx?.created_by === 'Z' || tx?.created_by === 'S') ? tx.created_by : state.member;
  applyAccountFiltersFor(
    el('txMemberFilter'),
    el('txCurrencyFilter'),
    el('txAccountTypeFilter'),
    targetAccId,
    fallbackMember,
  );
  syncTxAccountDropdown(targetAccId);

  const selectedAccId = el('txAccount').value;
  if (tx?.to_account_id) {
    toAccSel.value = tx.to_account_id;
  } else if (preset.toAccountId) {
    toAccSel.value = preset.toAccountId;
  } else if (activeAccounts.length > 1) {
    toAccSel.value = activeAccounts.find((a) => a.id !== selectedAccId)?.id || activeAccounts[0].id;
  }

  el('txAmount').value = tx ? String(tx.amount) : (preset.amount != null ? String(preset.amount) : '');
  el('txToAmount').value = tx && tx.to_amount != null
    ? String(tx.to_amount)
    : (preset.toAmount != null ? String(preset.toAmount) : '');
  el('txDate').value = tx ? tx.tx_date : todayIsoDate();
  el('txNote').value = tx ? (tx.note || '') : (preset.note || '');

  renderQuickNoteChips();
  syncTxKindUi(tx?.category_id || preset.categoryId || '');
  el('txDialog').showModal();
  if (state.txKind !== 'template') {
    setTimeout(() => el('txAmount').focus(), 40);
  }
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

function renderTxTemplatePicker() {
  const box = el('txTemplatePicker');
  const tabsBox = el('txTemplateGroupTabs');
  box.textContent = '';
  tabsBox.textContent = '';

  const allEnabled = [...(state.config.recurring || [])]
    .filter((r) => Number(r.enabled ?? 1) === 1)
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  if (!allEnabled.length) {
    tabsBox.classList.add('hidden');
    const empty = node('div', 'empty-state', '尚未配置可用模板。');
    const goBtn = node('button', 'btn-secondary btn-sm', '前往模版设置新增');
    goBtn.type = 'button';
    goBtn.addEventListener('click', () => {
      el('txDialog').close();
      switchTab('templates');
    });
    box.appendChild(empty);
    box.appendChild(goBtn);
    return;
  }

  const allGroups = getTemplateGroups();
  const activeGroups = allGroups.filter((g) => allEnabled.some((r) => String(r.group_name || '').trim() === g));
  const hasUngrouped = allEnabled.some((r) => !String(r.group_name || '').trim());

  if (
    state.txTemplateGroupFilter !== 'all'
    && state.txTemplateGroupFilter !== UNGROUPED_TEMPLATE_KEY
    && !activeGroups.includes(state.txTemplateGroupFilter)
  ) {
    state.txTemplateGroupFilter = 'all';
  }
  if (state.txTemplateGroupFilter === UNGROUPED_TEMPLATE_KEY && !hasUngrouped) {
    state.txTemplateGroupFilter = 'all';
  }

  if (activeGroups.length > 0) {
    tabsBox.classList.remove('hidden');
    const tabItems = [
      { key: 'all', label: `全部（${allEnabled.length}）` },
      ...activeGroups.map((g) => ({
        key: g,
        label: `${g}（${allEnabled.filter((r) => String(r.group_name || '').trim() === g).length}）`,
      })),
    ];
    if (hasUngrouped) {
      tabItems.push({
        key: UNGROUPED_TEMPLATE_KEY,
        label: `未分组（${allEnabled.filter((r) => !String(r.group_name || '').trim()).length}）`,
      });
    }
    for (const item of tabItems) {
      const tabBtn = node('button', `chip-btn${state.txTemplateGroupFilter === item.key ? ' active' : ''}`, item.label);
      tabBtn.type = 'button';
      tabBtn.addEventListener('click', () => {
        state.txTemplateGroupFilter = item.key;
        renderTxTemplatePicker();
      });
      tabsBox.appendChild(tabBtn);
    }
  } else {
    tabsBox.classList.add('hidden');
  }

  const list = state.txTemplateGroupFilter === 'all'
    ? allEnabled
    : state.txTemplateGroupFilter === UNGROUPED_TEMPLATE_KEY
      ? allEnabled.filter((r) => !String(r.group_name || '').trim())
      : allEnabled.filter((r) => String(r.group_name || '').trim() === state.txTemplateGroupFilter);

  const accMap = getAccountMap();
  const catMap = getCategoryMap();
  for (const rec of list) {
    const acc = accMap.get(rec.account_id);
    const toAcc = accMap.get(rec.to_account_id);
    const cat = catMap.get(rec.category_id);
    const groupLabel = String(rec.group_name || '').trim();

    const btn = node('button', 'tx-template-item');
    btn.type = 'button';
    const info = node('div', 'tx-template-item-info');
    info.appendChild(node('strong', '', rec.name));
    const meta = [
      groupLabel && state.txTemplateGroupFilter === 'all' ? `[${groupLabel}]` : '',
      TX_KIND_LABELS[rec.kind] || rec.kind,
      cat ? `${cat.group_name}/${cat.name}` : '',
      rec.kind === 'transfer' ? `${acc?.name || ''} → ${toAcc?.name || ''}` : (acc?.name || ''),
    ].filter(Boolean).join(' · ');
    info.appendChild(node('span', '', meta));
    btn.appendChild(info);

    const amtCls = rec.kind === 'income' ? 'amount-income' : rec.kind === 'transfer' ? 'amount-transfer' : 'amount-expense';
    const amtText = formatMoney(Number(rec.amount) || 0, rec.currency);
    btn.appendChild(node('strong', `tx-amount ${amtCls}`, amtText));

    btn.addEventListener('click', () => {
      state.txKind = rec.kind || 'expense';
      el('txDialogTitle').textContent = `模板记账 · ${rec.name}`;
      applyAccountFiltersFor(
        el('txMemberFilter'),
        el('txCurrencyFilter'),
        el('txAccountTypeFilter'),
        rec.account_id || '',
        state.member,
      );
      syncTxAccountDropdown(rec.account_id || '');
      if (rec.to_account_id) el('txToAccount').value = rec.to_account_id;
      el('txAmount').value = Number(rec.amount) > 0 ? String(rec.amount) : '';
      el('txToAmount').value = rec.to_amount != null ? String(rec.to_amount) : '';
      el('txNote').value = rec.note || rec.name || '';
      syncTxKindUi(rec.category_id || '');
      setTimeout(() => el('txAmount').focus(), 20);
    });
    box.appendChild(btn);
  }
}

function syncTxKindUi(preferredCatId = '') {
  document.querySelectorAll('#txKindTabs .kind-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.kind === state.txKind);
  });
  const isTemplate = state.txKind === 'template';
  el('txTemplateSection').classList.toggle('hidden', !isTemplate);
  el('txMainFields').classList.toggle('hidden', isTemplate);
  if (isTemplate) {
    renderTxTemplatePicker();
    return;
  }
  const isTransfer = state.txKind === 'transfer';
  el('txAccountLabel').textContent = isTransfer ? '转出账户' : '账户';
  el('txToAccountField').classList.toggle('hidden', !isTransfer);
  el('txCategorySection').classList.toggle('hidden', isTransfer);
  syncTxCategoryDropdowns(preferredCatId || el('txCategoryId').value);
  syncTxCurrencyAndTransferUi();
}

async function saveTransaction({ keepOpen = false } = {}) {
  const errEl = el('txFormError');
  errEl.classList.add('hidden');

  const rawAmount = Number(el('txAmount').value);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    errEl.textContent = '请输入大于 0 的金额。';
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
  const nowIso = new Date().toISOString();
  const existing = state.editingTxId
    ? getAllTransactions().find((t) => t.id === state.editingTxId)
    : null;
  const txTime = existing?.tx_time || nowTimeHm();
  const fxMap = getFxMap();
  const currencyCode = String(fromAcc.currency || 'SGD').toUpperCase();
  const existingRate = Number(existing?.fx_rate_to_sgd);
  const lockedFxRate = existing && String(existing.currency || '').toUpperCase() === currencyCode
    && Number.isFinite(existingRate) && existingRate > 0
    ? existingRate
    : (fxMap.get(currencyCode) ?? 1.0);

  const selectedMember = el('txMemberFilter').value;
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
    fx_rate_to_sgd: lockedFxRate,
    to_amount: toAmount,
    to_currency: toCurrency,
    note: el('txNote').value.trim(),
    created_by: (selectedMember === 'Z' || selectedMember === 'S') ? selectedMember : (existing?.created_by || state.member),
    include_in_stats: existing ? Number(existing.include_in_stats ?? 1) : 1,
    include_in_budget: existing ? Number(existing.include_in_budget ?? 1) : 1,
    updated_at: nowIso,
    updated_by: state.member,
  };

  const shardPath = ledgerShardPath(txDate, state.member);
  const commitMsg = `feat(finance): ${state.member} ${state.editingTxId ? 'update' : 'add'} ${event.kind} ${event.amount} ${event.currency}`;

  // Optimistic local update: apply immediately to in-memory events & SQLite (<10ms)
  state.events.push(event);
  if (state.db) {
    state.db.run(
      'INSERT OR REPLACE INTO fin_transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        event.id, event.tx_date, event.tx_time || '00:00', event.kind, event.category_id || null,
        event.account_id, event.to_account_id || null, Number(event.amount), event.currency,
        event.fx_rate_to_sgd != null ? Number(event.fx_rate_to_sgd) : null,
        event.to_amount != null ? Number(event.to_amount) : null, event.to_currency || null,
        event.note || '', event.created_by || event.updated_by || 'Z',
        Number(event.include_in_stats ?? 1), Number(event.include_in_budget ?? 1),
        event.updated_at, event.updated_by || event.created_by || 'Z',
      ],
    );
  } else {
    rehydrateDb();
  }
  renderAll();
  showToast(state.editingTxId ? '流水已更新' : '已保存一笔记录');

  if (keepOpen) {
    el('txAmount').value = '';
    el('txToAmount').value = '';
    el('txNote').value = '';
    el('txAmount').focus();
  } else {
    el('txDialog').close();
  }

  queueTxShardFlush(shardPath, event, commitMsg);
}

const pendingTxByShard = new Map();
let txFlushTimer = null;
let txFlushRunning = false;

function queueTxShardFlush(shardPath, event, commitMsg) {
  let bucket = pendingTxByShard.get(shardPath);
  if (!bucket) {
    bucket = { events: new Map(), msg: commitMsg };
    pendingTxByShard.set(shardPath, bucket);
  }
  bucket.events.set(event.id, event);
  bucket.msg = bucket.events.size > 1
    ? `feat(finance): ${state.member} batch sync ${bucket.events.size} transactions`
    : commitMsg;
  setSyncStatus('syncing', `待同步 (${pendingTxByShard.size})…`);
  clearTimeout(txFlushTimer);
  txFlushTimer = setTimeout(() => { flushPendingTxShards(); }, 1200);
}

async function flushPendingTxShards() {
  if (txFlushRunning || !pendingTxByShard.size || !state.store) return;
  txFlushRunning = true;
  clearTimeout(txFlushTimer);
  try {
    while (pendingTxByShard.size) {
      const [shardPath, bucket] = pendingTxByShard.entries().next().value;
      pendingTxByShard.delete(shardPath);
      const batch = [...bucket.events.values()];
      setSyncStatus('syncing', `同步中 (${batch.length})…`);
      try {
        await state.store.upsertShardEvents(shardPath, batch, bucket.msg, (r) => r.id);
      } catch (err) {
        // Re-queue on failure so no records are lost
        const existingBucket = pendingTxByShard.get(shardPath) || { events: new Map(), msg: bucket.msg };
        for (const ev of batch) {
          if (!existingBucket.events.has(ev.id)) existingBucket.events.set(ev.id, ev);
        }
        pendingTxByShard.set(shardPath, existingBucket);
        setSyncStatus('error', '同步失败，稍后重试');
        showToast(`云端同步失败：${err.message || err}`);
        return;
      }
    }
    setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
  } finally {
    txFlushRunning = false;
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
    const before = structuredClone(state.config || {});
    const preview = structuredClone(before);
    const nowIso = new Date().toISOString();
    preview.updated_at = nowIso;
    mutator(preview);

    const changedKeys = [];
    if (JSON.stringify(stripFxMeta(before.meta)) !== JSON.stringify(stripFxMeta(preview.meta))) {
      changedKeys.push('meta');
    }
    if (JSON.stringify(before.fx_rates || []) !== JSON.stringify(preview.fx_rates || [])) {
      changedKeys.push('fx_rates');
    }
    for (const key of ['accounts', 'categories', 'recurring', 'budgets']) {
      if (JSON.stringify(before[key] || []) !== JSON.stringify(preview[key] || [])) {
        changedKeys.push(key);
      }
    }

    const updatedDocs = {};
    for (const key of changedKeys) {
      const path = FINANCE_CONFIG_SHARDS[key];
      updatedDocs[key] = await state.store.updateJson(
        path,
        (currentDoc) => {
          const baseCfg = structuredClone(state.config || {});
          if (key === 'meta') {
            baseCfg.meta = { ...(currentDoc?.meta || {}), fx_source: baseCfg.meta?.fx_source, fx_auto_updated_at: baseCfg.meta?.fx_auto_updated_at };
          } else if (key === 'fx_rates') {
            baseCfg.fx_rates = currentDoc?.rates || [];
          } else {
            baseCfg[key] = currentDoc?.items || [];
          }
          mutator(baseCfg);
          if (key === 'meta') {
            return {
              version: currentDoc?.version || baseCfg.version || 1,
              updated_at: nowIso,
              meta: stripFxMeta(baseCfg.meta),
            };
          }
          if (key === 'fx_rates') {
            return {
              updated_at: nowIso,
              source: baseCfg.meta?.fx_source || currentDoc?.source || 'manual',
              rates: baseCfg.fx_rates || [],
            };
          }
          return {
            updated_at: nowIso,
            items: baseCfg[key] || [],
          };
        },
        commitMsg,
      );
    }

    const nextCfg = structuredClone(preview);
    if (updatedDocs.meta) {
      nextCfg.meta = { ...updatedDocs.meta.meta, fx_source: nextCfg.meta?.fx_source, fx_auto_updated_at: nextCfg.meta?.fx_auto_updated_at };
    }
    if (updatedDocs.fx_rates) {
      nextCfg.fx_rates = updatedDocs.fx_rates.rates || [];
      nextCfg.meta = { ...(nextCfg.meta || {}), fx_source: updatedDocs.fx_rates.source, fx_auto_updated_at: updatedDocs.fx_rates.updated_at };
    }
    for (const key of ['accounts', 'categories', 'recurring', 'budgets']) {
      if (updatedDocs[key]) nextCfg[key] = updatedDocs[key].items || [];
    }
    state.config = nextCfg;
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

function openAccountDialog(acc = null, balanceInfo = null) {
  state.editingAccountId = acc ? acc.id : null;
  const resolvedBal = balanceInfo
    ? Number(balanceInfo.balance)
    : (acc ? Number(getAccountBalances().find((b) => b.id === acc.id)?.balance ?? 0) : null);
  state.editingAccountBalance = resolvedBal;

  el('accountDialogTitle').textContent = acc ? '编辑账户与余额' : '新增账户';
  el('accountFormError').classList.add('hidden');
  el('accName').value = acc?.name || '';
  el('accOwner').value = acc?.owner === 'S' ? 'S' : (acc?.owner === 'Z' ? 'Z' : state.member);
  el('accType').value = ['cash', 'debit', 'credit', 'asset'].includes(acc?.account_type) ? acc.account_type : 'debit';
  const cur = String(acc?.currency || 'SGD').toUpperCase();
  const curSel = el('accCurrency');
  const commonCurrencies = [
    ['SGD', 'SGD · 新加坡元'],
    ['CNY', 'CNY · 人民币'],
    ['USD', 'USD · 美元'],
    ['MYR', 'MYR · 马来西亚林吉特'],
    ['JPY', 'JPY · 日元'],
  ];
  const seen = new Set();
  curSel.textContent = '';
  for (const [code, label] of commonCurrencies) {
    seen.add(code);
    curSel.appendChild(new Option(label, code));
  }
  for (const fx of state.config.fx_rates || []) {
    const code = String(fx.currency || '').toUpperCase();
    if (code && !seen.has(code)) {
      seen.add(code);
      curSel.appendChild(new Option(code, code));
    }
  }
  if (!seen.has(cur)) curSel.appendChild(new Option(cur, cur));
  curSel.value = cur;
  el('accBalanceCurrency').textContent = cur;
  el('accBalance').value = acc && resolvedBal !== null ? String(resolvedBal) : '';
  el('accBalanceDate').value = todayIsoDate();
  el('accNotes').value = acc?.notes || '';
  el('accArchived').checked = Boolean(Number(acc?.archived || 0));
  el('accArchivedWrap').classList.toggle('hidden', !acc);
  el('accDeleteBtn').classList.toggle('hidden', !acc);
  el('accountDialog').showModal();
}

async function saveAccountForm(e) {
  e.preventDefault();
  const errEl = el('accountFormError');
  errEl.classList.add('hidden');
  const name = el('accName').value.trim();
  const currency = el('accCurrency').value.trim().toUpperCase();
  if (!name || !currency) {
    errEl.textContent = '请填写账户名称和币种。';
    errEl.classList.remove('hidden');
    return;
  }

  const dup = (state.config.accounts || []).find(
    (a) => a.id !== state.editingAccountId && !Number(a.archived) && a.name.trim() === name,
  );
  if (dup) {
    errEl.textContent = `已存在同名账户「${name}」，请勿重复创建。`;
    errEl.classList.remove('hidden');
    return;
  }

  const rawBalText = el('accBalance').value.trim();
  let targetBalance = null;
  if (rawBalText !== '') {
    targetBalance = Number(rawBalText);
    if (!Number.isFinite(targetBalance)) {
      errEl.textContent = '请输入有效的余额数字。';
      errEl.classList.remove('hidden');
      return;
    }
    targetBalance = Math.round(targetBalance * 100) / 100;
  }

  const isNew = !state.editingAccountId;
  const nowIso = new Date().toISOString();
  const existingAcc = state.editingAccountId ? getAccountMap().get(state.editingAccountId) : null;
  const maxOrder = Math.max(0, ...(state.config.accounts || []).map((a) => Number(a.sort_order || 0)));
  const payload = {
    id: state.editingAccountId || makeId('acc'),
    name,
    owner: el('accOwner').value === 'S' ? 'S' : 'Z',
    account_type: el('accType').value,
    currency,
    sort_order: existingAcc ? Number(existingAcc.sort_order || 0) : (maxOrder + 1),
    archived: el('accArchived').checked ? 1 : 0,
    notes: el('accNotes').value.trim(),
    updated_at: nowIso,
  };

  const shouldCalibrate = targetBalance !== null
    && (isNew || state.editingAccountBalance === null || Math.abs(targetBalance - state.editingAccountBalance) > 0.0001);

  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.accounts = cfg.accounts || [];
      const idx = cfg.accounts.findIndex((a) => a.id === payload.id);
      if (idx >= 0) cfg.accounts[idx] = payload;
      else cfg.accounts.push(payload);
      cfg.fx_rates = cfg.fx_rates || [];
      if (!cfg.fx_rates.some((f) => f.currency === currency)) {
        cfg.fx_rates.push({ currency, to_sgd: 1.0, updated_at: nowIso });
      }
    },
    `feat(finance): ${isNew ? 'add' : 'update'} account ${payload.name}`,
    shouldCalibrate ? '' : '账户已保存',
  );
  if (!ok) return;

  if (shouldCalibrate) {
    const balDate = el('accBalanceDate').value || todayIsoDate();
    const fxMap = getFxMap();
    const calEvent = {
      op: 'upsert',
      id: makeId('tx'),
      tx_date: balDate,
      tx_time: nowTimeHm(),
      kind: 'balance_update',
      category_id: null,
      account_id: payload.id,
      to_account_id: null,
      amount: targetBalance,
      currency,
      fx_rate_to_sgd: fxMap.get(currency) ?? 1.0,
      to_amount: null,
      to_currency: null,
      note: '账户余额校准',
      created_by: state.member,
      include_in_stats: 0,
      include_in_budget: 0,
      updated_at: new Date().toISOString(),
      updated_by: state.member,
    };
    try {
      setSyncStatus('syncing', '保存余额…');
      await state.store.upsertShardEvents(
        ledgerShardPath(balDate, state.member),
        [calEvent],
        `feat(finance): ${state.member} calibrate ${payload.name} to ${targetBalance} ${currency}`,
        (r) => r.id,
      );
      state.events.push(calEvent);
      rehydrateDb();
      renderAll();
      setSyncStatus('ok', `已同步 ${nowTimeHm()}`);
      showToast('账户与最新余额已保存');
    } catch (err) {
      setSyncStatus('error', '余额校准失败');
      errEl.textContent = err.message || '账户信息已保存，但余额校准写入失败，请重试。';
      errEl.classList.remove('hidden');
      return;
    }
  }
  el('accountDialog').close();
}

async function deleteAccount() {
  if (!state.editingAccountId) return;
  const id = state.editingAccountId;
  const acc = getAccountMap().get(id);
  const errEl = el('accountFormError');
  errEl.classList.add('hidden');

  const linkedTxCount = getAllTransactions().filter((t) => t.account_id === id || t.to_account_id === id).length;
  if (linkedTxCount > 0) {
    errEl.textContent = `该账户已有 ${linkedTxCount} 笔关联流水或余额记录，为保护账本完整无法直接删除；请勾选上方「归档该账户」，或先删除对应流水后再试。`;
    errEl.classList.remove('hidden');
    return;
  }

  const linkedRec = (state.config.recurring || []).filter((r) => r.account_id === id || r.to_account_id === id);
  if (linkedRec.length > 0) {
    errEl.textContent = `该账户仍被 ${linkedRec.length} 个记账模板引用，请先在「模版设置」中修改或删除相关模板。`;
    errEl.classList.remove('hidden');
    return;
  }

  if (!confirm(`确认永久删除账户「${acc?.name || id}」？`)) return;
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.accounts = (cfg.accounts || []).filter((a) => a.id !== id);
    },
    `feat(finance): delete account ${acc?.name || id}`,
    '账户已删除',
  );
  if (ok) el('accountDialog').close();
}

function syncCategoryGroupSuggestions(preferredGroup = '') {
  const kind = el('catKind').value;
  const sel = el('catGroupName');
  const prev = preferredGroup || sel.value;
  sel.textContent = '';
  const groups = [...new Set(
    (state.config.categories || [])
      .filter((c) => c.kind === kind)
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0))
      .map((c) => c.group_name),
  )];
  if (preferredGroup && !groups.includes(preferredGroup)) {
    groups.push(preferredGroup);
  }
  for (const g of groups) {
    sel.appendChild(new Option(g, g));
  }
  if (groups.includes(prev)) {
    sel.value = prev;
  } else if (groups.length) {
    sel.value = groups[0];
  }
}

function openCategoryDialog(cat = null, preset = {}) {
  state.editingCategoryId = cat ? cat.id : null;
  el('categoryDialogTitle').textContent = cat ? '编辑分类' : '新增子类';
  el('categoryFormError').classList.add('hidden');
  el('catKind').value = cat?.kind || preset.kind || state.settingsCatKind;
  syncCategoryGroupSuggestions(cat?.group_name || preset.group_name || '');
  el('catName').value = cat?.name || '';
  el('catArchived').checked = Boolean(Number(cat?.archived || 0));
  el('catArchivedWrap').classList.toggle('hidden', !cat);
  el('catDeleteBtn').classList.toggle('hidden', !cat);
  el('categoryDialog').showModal();
}

async function deleteCategory() {
  if (!state.editingCategoryId) return;
  const id = state.editingCategoryId;
  const cat = getCategoryMap().get(id);
  const errEl = el('categoryFormError');
  errEl.classList.add('hidden');

  const txCount = getAllTransactions().filter((t) => t.category_id === id).length;
  if (txCount > 0) {
    errEl.textContent = `该分类已有 ${txCount} 笔历史流水，为保护账本完整无法直接删除；请勾选上方「归档该分类」。`;
    errEl.classList.remove('hidden');
    return;
  }
  const recCount = (state.config.recurring || []).filter((r) => r.category_id === id).length;
  if (recCount > 0) {
    errEl.textContent = `该分类仍被 ${recCount} 个记账模板引用，请先修改或删除相关模板。`;
    errEl.classList.remove('hidden');
    return;
  }

  if (!confirm(`确认永久删除分类「${cat ? `${cat.group_name} / ${cat.name}` : id}」？`)) return;
  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.categories = (cfg.categories || []).filter((c) => c.id !== id);
      cfg.budgets = (cfg.budgets || []).filter((b) => !(b.scope_type === 'category' && b.scope_key === id));
    },
    `feat(finance): delete category ${cat ? `${cat.group_name}/${cat.name}` : id}`,
    '分类已删除',
  );
  if (ok) el('categoryDialog').close();
}

async function deleteCategoryGroup(kind, groupName) {
  const members = (state.config.categories || []).filter((c) => c.kind === kind && c.group_name === groupName);
  const ids = new Set(members.map((c) => c.id));
  const txCount = getAllTransactions().filter((t) => ids.has(t.category_id)).length;
  if (txCount > 0) {
    showToast(`大类「${groupName}」下已有 ${txCount} 笔历史流水，无法直接删除；请先归档或将子类移至其他大类。`, true);
    return;
  }
  const recCount = (state.config.recurring || []).filter((r) => ids.has(r.category_id)).length;
  if (recCount > 0) {
    showToast(`大类「${groupName}」仍被 ${recCount} 个记账模板引用，请先修改或删除相关模板。`, true);
    return;
  }
  if (!confirm(`确认永久删除一级大类「${groupName}」及其下全部 ${members.length} 个二级分类？`)) return;
  await updateFinanceConfig(
    (cfg) => {
      cfg.categories = (cfg.categories || []).filter((c) => !(c.kind === kind && c.group_name === groupName));
      cfg.budgets = (cfg.budgets || []).filter((b) => !(
        (b.scope_type === 'group' && b.scope_key === groupName)
        || (b.scope_type === 'category' && ids.has(b.scope_key))
      ));
    },
    `feat(finance): delete category group ${groupName}`,
    `已删除大类「${groupName}」`,
  );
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
  const kind = el('catKind').value;
  const existingCat = state.editingCategoryId ? getCategoryMap().get(state.editingCategoryId) : null;
  const sameKindCats = (state.config.categories || []).filter((c) => c.kind === kind);
  const sameGroupCats = sameKindCats.filter((c) => c.group_name === groupName);
  const baseDefault = kind === 'income' ? 1000 : 10;
  const nextOrder = existingCat
    ? Number(existingCat.sort_order || baseDefault)
    : (sameGroupCats.length
      ? Math.max(...sameGroupCats.map((c) => Number(c.sort_order || baseDefault))) + 1
      : Math.max(baseDefault, ...sameKindCats.map((c) => Number(c.sort_order || baseDefault))) + 10);

  const payload = {
    id: state.editingCategoryId || makeId('cat'),
    kind,
    group_name: groupName,
    name,
    sort_order: nextOrder,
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

async function addCategoryGroup() {
  const kind = state.settingsCatKind;
  const kindLabel = kind === 'income' ? '收入' : '支出';
  const groupName = (prompt(`请输入新的${kindLabel}大类名称（例如：育儿、旅行、投资）：`) || '').trim();
  if (!groupName) return;
  if (groupName.length > 24) {
    showToast('大类名称请控制在 24 字以内', true);
    return;
  }
  const exists = (state.config.categories || []).some((c) => c.kind === kind && c.group_name === groupName);
  if (exists) {
    showToast(`${kindLabel}大类「${groupName}」已存在`, true);
    return;
  }
  const firstLeafRaw = prompt(`请为「${groupName}」输入首个二级分类名称（留空默认「常规」）：`, '');
  if (firstLeafRaw === null) return;
  const firstLeaf = firstLeafRaw.trim() || '常规';

  const sameKindCats = (state.config.categories || []).filter((c) => c.kind === kind);
  const baseDefault = kind === 'income' ? 1000 : 10;
  const nextOrder = Math.max(baseDefault, ...sameKindCats.map((c) => Number(c.sort_order || baseDefault))) + 10;
  const payload = {
    id: makeId('cat'),
    kind,
    group_name: groupName,
    name: firstLeaf.slice(0, 24),
    sort_order: nextOrder,
    archived: 0,
    updated_at: new Date().toISOString(),
  };

  await updateFinanceConfig(
    (cfg) => {
      cfg.categories = cfg.categories || [];
      cfg.categories.push(payload);
    },
    `feat(finance): add category group ${groupName}/${payload.name}`,
    `已新增大类「${groupName}」`,
  );
}

async function renameCategoryGroup(kind, oldName) {
  const nextRaw = prompt(`修改大类「${oldName}」的名称：`, oldName);
  if (nextRaw === null) return;
  const newName = nextRaw.trim();
  if (!newName || newName === oldName) return;
  if (newName.length > 24) {
    showToast('大类名称请控制在 24 字以内', true);
    return;
  }
  const nowIso = new Date().toISOString();
  await updateFinanceConfig(
    (cfg) => {
      for (const cat of cfg.categories || []) {
        if (cat.kind === kind && cat.group_name === oldName) {
          cat.group_name = newName;
          cat.updated_at = nowIso;
        }
      }
      if (kind === 'expense') {
        for (const b of cfg.budgets || []) {
          if (b.scope_type === 'group' && b.scope_key === oldName) {
            b.scope_key = newName;
            b.updated_at = nowIso;
          }
        }
      }
    },
    `feat(finance): rename category group ${oldName} -> ${newName}`,
    `大类已更名为「${newName}」`,
  );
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
  const yearMonth = el('budgetYearMonthMode').value === 'month' ? state.budgetMonth : 'default';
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

function syncRecAccountDropdown(preferredId = '') {
  populateFilteredAccounts(el('recAccount'), {
    owner: el('recMemberFilter').value,
    currency: el('recCurrencyFilter').value,
    accountType: el('recAccountTypeFilter').value,
    preferredId: preferredId || el('recAccount').value,
  });
}

function syncRecCategoryDropdowns(preferredCatId = '', preferredGroup = '') {
  const kind = el('recKind').value;
  if (kind === 'transfer') return;
  populateCascadingCategories(el('recCategoryGroup'), el('recCategory'), kind, {
    preferredCatId,
    preferredGroup,
  });
}

function syncRecurringFormUi(preferredCatId = '') {
  const kind = el('recKind').value;
  const isTransfer = kind === 'transfer';
  el('recAccountLabel').textContent = isTransfer ? '转出账户' : '账户';
  el('recToAccountField').classList.toggle('hidden', !isTransfer);
  el('recCategoryField').classList.toggle('hidden', isTransfer);
  el('recToAmountField').classList.toggle('hidden', !isTransfer);

  const acc = getAccountMap().get(el('recAccount').value);
  el('recCurrencyTag').textContent = acc?.currency || 'SGD';

  if (!isTransfer) {
    syncRecCategoryDropdowns(preferredCatId || el('recCategory').value);
  }
}

function openRecurringDialog(rec = null) {
  state.editingRecurringId = rec ? rec.id : null;
  el('recurringDialogTitle').textContent = rec ? '编辑记账模板' : '新增记账模板';
  el('recurringFormError').classList.add('hidden');
  el('recDeleteBtn').classList.toggle('hidden', !rec);

  const accs = (state.config.accounts || [])
    .filter((a) => !Number(a.archived))
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  const toSel = el('recToAccount');
  toSel.textContent = '';
  for (const a of accs) {
    toSel.appendChild(new Option(`${a.name} (${a.currency})`, a.id));
  }

  applyAccountFiltersFor(
    el('recMemberFilter'),
    el('recCurrencyFilter'),
    el('recAccountTypeFilter'),
    rec?.account_id || '',
    state.member,
  );
  syncRecAccountDropdown(rec?.account_id || '');

  el('recName').value = rec?.name || '';
  el('recKind').value = rec?.kind || 'expense';

  const recGroupSel = el('recGroup');
  recGroupSel.textContent = '';
  recGroupSel.appendChild(new Option('未分组', ''));
  const tplGroups = getTemplateGroups();
  for (const g of tplGroups) {
    recGroupSel.appendChild(new Option(g, g));
  }
  const defaultGroup = rec
    ? String(rec.group_name || '').trim()
    : (state.templateGroupFilter !== 'all' && state.templateGroupFilter !== UNGROUPED_TEMPLATE_KEY ? state.templateGroupFilter : '');
  recGroupSel.value = tplGroups.includes(defaultGroup) ? defaultGroup : '';

  const selectedRecAcc = el('recAccount').value;
  if (rec?.to_account_id) {
    toSel.value = rec.to_account_id;
  } else if (accs.length > 1) {
    toSel.value = accs.find((a) => a.id !== selectedRecAcc)?.id || accs[0].id;
  } else {
    toSel.value = accs[0]?.id || '';
  }

  syncRecurringFormUi(rec?.category_id || '');
  el('recAmount').value = rec ? String(rec.amount) : '';
  el('recToAmount').value = rec && rec.to_amount != null ? String(rec.to_amount) : '';
  el('recNote').value = rec?.note || '';
  el('recEnabled').checked = rec ? Boolean(Number(rec.enabled ?? 1)) : true;
  el('recurringDialog').showModal();
}

async function saveRecurringForm(e) {
  e.preventDefault();
  const name = el('recName').value.trim();
  const rawAmt = el('recAmount').value.trim();
  const amount = rawAmt === '' ? 0 : Number(rawAmt);
  if (!name || !Number.isFinite(amount) || amount < 0) {
    el('recurringFormError').textContent = '请填写模板名称和有效的非负金额（可填 0）。';
    el('recurringFormError').classList.remove('hidden');
    return;
  }
  const kind = el('recKind').value;
  const accountId = el('recAccount').value;
  const acc = getAccountMap().get(accountId);
  if (!accountId || !acc) {
    el('recurringFormError').textContent = '请选择有效账户。';
    el('recurringFormError').classList.remove('hidden');
    return;
  }
  const toAccountId = kind === 'transfer' ? el('recToAccount').value : null;
  const toAcc = toAccountId ? getAccountMap().get(toAccountId) : null;
  const rawTo = el('recToAmount').value.trim();
  const existingIdx = (state.config.recurring || []).findIndex((r) => r.id === state.editingRecurringId);
  const sortOrder = existingIdx >= 0
    ? Number(state.config.recurring[existingIdx].sort_order || existingIdx + 1)
    : ((state.config.recurring?.length || 0) + 1);

  const payload = {
    id: state.editingRecurringId || makeId('rec'),
    name,
    group_name: el('recGroup').value || '',
    kind,
    category_id: kind === 'transfer' ? null : (el('recCategory').value || null),
    account_id: accountId,
    to_account_id: toAccountId,
    amount: Math.round(amount * 100) / 100,
    currency: acc?.currency || 'SGD',
    to_amount: kind === 'transfer' && rawTo ? Number(rawTo) : null,
    to_currency: kind === 'transfer' ? (toAcc?.currency || null) : null,
    day_of_month: 1,
    note: el('recNote').value.trim(),
    enabled: el('recEnabled').checked ? 1 : 0,
    sort_order: sortOrder,
    updated_at: new Date().toISOString(),
  };

  const ok = await updateFinanceConfig(
    (cfg) => {
      cfg.recurring = cfg.recurring || [];
      const idx = cfg.recurring.findIndex((r) => r.id === payload.id);
      if (idx >= 0) cfg.recurring[idx] = payload;
      else cfg.recurring.push(payload);
    },
    `feat(finance): ${state.editingRecurringId ? 'update' : 'add'} template ${payload.name}`,
    '记账模板已保存',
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
    `feat(finance): delete template ${id}`,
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
    '汇率已更新（仅影响净资产及未来新交易，已记历史交易汇率保持不变）',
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
  el('lockBtn').addEventListener('click', () => {
    clearSession();
    location.replace('/family/login/?next=family-finance');
  });

  // Silent background sync when returning to the app
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.store && !state.syncing) {
      syncFromRemote({ silent: true });
    }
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
  let searchDebounceTimer = null;
  el('filterSearch').addEventListener('input', (e) => {
    if (e.isComposing) return;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      state.filters.search = e.target.value;
      renderLedgerView();
    }, 150);
  });
  el('filterSearch').addEventListener('compositionend', (e) => {
    clearTimeout(searchDebounceTimer);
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

  // Trends view
  document.querySelectorAll('[data-report-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reportMode = btn.dataset.reportMode;
      renderTrendsView();
    });
  });
  document.querySelectorAll('[data-matrix-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.matrixKind = btn.dataset.matrixKind;
      renderTrendsView();
    });
  });
  el('matrixExcludeFixed').addEventListener('change', (e) => {
    state.matrixExcludeFixed = e.target.checked;
    renderTrendsView();
  });
  el('reportPrevBtn').addEventListener('click', () => {
    if (state.reportMode === 'year') state.reportYear = String(Number(state.reportYear) - 1);
    else state.reportMonth = shiftYearMonth(state.reportMonth, -1);
    renderTrendsView();
  });
  el('reportNextBtn').addEventListener('click', () => {
    if (state.reportMode === 'year') state.reportYear = String(Number(state.reportYear) + 1);
    else state.reportMonth = shiftYearMonth(state.reportMonth, 1);
    renderTrendsView();
  });

  // Budgets view
  el('budgetPrevBtn').addEventListener('click', () => {
    state.budgetMonth = shiftYearMonth(state.budgetMonth, -1);
    renderBudgetsView();
  });
  el('budgetNextBtn').addEventListener('click', () => {
    state.budgetMonth = shiftYearMonth(state.budgetMonth, 1);
    renderBudgetsView();
  });
  el('addBudgetBtn').addEventListener('click', () => openBudgetDialog());

  // Categories view
  el('addCategoryGroupBtn').addEventListener('click', addCategoryGroup);
  el('addCategoryBtn').addEventListener('click', () => openCategoryDialog());
  document.querySelectorAll('[data-cat-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settingsCatKind = btn.dataset.catKind;
      renderCategoriesView();
    });
  });

  // Templates view
  el('addTemplateGroupBtn').addEventListener('click', addTemplateGroup);
  el('addRecurringBtn').addEventListener('click', () => openRecurringDialog());

  // Settings view
  el('exportSqliteBtn').addEventListener('click', exportSqlite);
  el('exportCsvBtn').addEventListener('click', exportCsv);
  el('exportJsonBtn').addEventListener('click', exportJson);
  el('saveFxBtn').addEventListener('click', saveFxRates);
  el('addFxBtn').addEventListener('click', addFxCurrency);
  el('quickNoteAddForm').addEventListener('submit', addQuickNote);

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
  for (const id of ['txMemberFilter', 'txCurrencyFilter', 'txAccountTypeFilter']) {
    el(id).addEventListener('change', () => {
      syncTxAccountDropdown();
      syncTxCurrencyAndTransferUi();
    });
  }
  el('txCategoryGroup').addEventListener('change', () => {
    syncTxCategoryDropdowns('', el('txCategoryGroup').value);
  });
  el('txAccount').addEventListener('change', syncTxCurrencyAndTransferUi);
  el('txToAccount').addEventListener('change', syncTxCurrencyAndTransferUi);
  el('txAmount').addEventListener('input', syncTxCurrencyAndTransferUi);
  el('txForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveTransaction({ keepOpen: false });
  });
  el('txSaveContinueBtn').addEventListener('click', () => saveTransaction({ keepOpen: true }));
  el('txDeleteBtn').addEventListener('click', deleteCurrentTransaction);

  // Other dialog forms
  el('accCurrency').addEventListener('change', (e) => {
    el('accBalanceCurrency').textContent = (e.target.value.trim().toUpperCase() || 'SGD');
  });
  el('accountForm').addEventListener('submit', saveAccountForm);
  el('accDeleteBtn').addEventListener('click', deleteAccount);
  el('catKind').addEventListener('change', () => syncCategoryGroupSuggestions());
  el('categoryForm').addEventListener('submit', saveCategoryForm);
  el('catDeleteBtn').addEventListener('click', deleteCategory);
  el('budgetScopeType').addEventListener('change', syncBudgetScopeUi);
  el('budgetForm').addEventListener('submit', saveBudgetForm);
  el('budgetDeleteBtn').addEventListener('click', deleteBudget);
  for (const id of ['recMemberFilter', 'recCurrencyFilter', 'recAccountTypeFilter']) {
    el(id).addEventListener('change', () => {
      syncRecAccountDropdown();
      syncRecurringFormUi();
    });
  }
  el('recCategoryGroup').addEventListener('change', () => {
    syncRecCategoryDropdowns('', el('recCategoryGroup').value);
  });
  el('recKind').addEventListener('change', () => syncRecurringFormUi());
  el('recAccount').addEventListener('change', () => syncRecurringFormUi());
  el('recurringForm').addEventListener('submit', saveRecurringForm);
  el('recDeleteBtn').addEventListener('click', deleteRecurring);
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }

  const sqlPromise = loadSqlJs();
  const session = await readSession();
  if (!session) {
    location.replace('/family/login/?next=family-finance');
    return;
  }

  let expiryTimer = null;
  const lockSession = () => {
    clearTimeout(expiryTimer);
    clearSession();
    el('financeApp')?.classList.add('hidden');
    location.replace('/family/login/?next=family-finance');
  };
  if (Number.isFinite(session.expires)) {
    const remaining = Math.max(0, session.expires - Date.now());
    if (remaining <= 2147483647) {
      expiryTimer = setTimeout(lockSession, remaining);
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingTxShards();
  });
  window.addEventListener('pagehide', () => {
    flushPendingTxShards();
    clearTimeout(expiryTimer);
    el('financeApp')?.classList.add('hidden');
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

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
    state.SQL = await sqlPromise;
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
