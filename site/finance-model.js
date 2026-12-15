// Pure domain logic for Family Finance: formatting, FX conversion, shard naming,
// budget evaluation, monthly/annual report aggregation, and CSV/JSON export.

export const ACCOUNT_TYPES = [
  { key: 'debit', label: '借记卡 / 银行卡' },
  { key: 'credit', label: '信用卡' },
  { key: 'ewallet', label: '电子钱包' },
  { key: 'cash', label: '现金' },
  { key: 'investment', label: '投资账户' },
  { key: 'pension', label: '企业年金 / 公积金' },
  { key: 'equity', label: '股权激励' },
];

export const ACCOUNT_TYPE_MAP = new Map(ACCOUNT_TYPES.map((t) => [t.key, t.label]));

export const TX_KIND_LABELS = {
  expense: '支出',
  income: '收入',
  transfer: '转账',
  balance_update: '余额校准',
};

const CURRENCY_SYMBOLS = {
  SGD: 'S$',
  CNY: '¥',
  USD: '$',
  HKD: 'HK$',
  JPY: '¥',
  EUR: '€',
  GBP: '£',
  MYR: 'RM',
};

export function currencySymbol(code) {
  const upper = String(code || 'SGD').toUpperCase();
  return CURRENCY_SYMBOLS[upper] || `${upper} `;
}

export function formatMoney(amount, currency = 'SGD', { signed = false } = {}) {
  const num = Number(amount || 0);
  const abs = Math.abs(num);
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sym = currencySymbol(currency);
  if (num < -0.0001) return `-${sym}${formatted}`;
  if (signed && num > 0.0001) return `+${sym}${formatted}`;
  return `${sym}${formatted}`;
}

export function todayIsoDate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function nowTimeHm() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function shiftYearMonth(ym, deltaMonths) {
  const [y, m] = String(ym).split('-').map(Number);
  const d = new Date(y, (m - 1) + deltaMonths, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function ledgerShardPath(txDate, member) {
  const ym = String(txDate || todayIsoDate()).slice(0, 7);
  const cleanMember = member === 'S' ? 'S' : 'Z';
  return `finance/ledger/${ym}.${cleanMember}.jsonl`;
}

export function makeId(prefix = 'tx') {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function buildFxMap(fxRows) {
  const map = new Map([['SGD', 1.0]]);
  for (const row of fxRows || []) {
    if (!row?.currency) continue;
    const rate = Number(row.to_sgd);
    if (Number.isFinite(rate) && rate > 0) {
      map.set(String(row.currency).toUpperCase(), rate);
    }
  }
  return map;
}

export function toSgd(amount, currency, fxMap) {
  const code = String(currency || 'SGD').toUpperCase();
  const rate = fxMap.get(code) ?? 1.0;
  return Math.round(Number(amount || 0) * rate * 100) / 100;
}

export function txToSgd(tx, fxMap) {
  const locked = Number(tx?.fx_rate_to_sgd);
  if (Number.isFinite(locked) && locked > 0) {
    return Math.round(Number(tx?.amount || 0) * locked * 100) / 100;
  }
  return toSgd(tx?.amount, tx?.currency, fxMap);
}

export function summarizeNetWorth(accountBalances, ownerFilter = 'all', includeArchived = false) {
  let assets = 0;
  let liabilities = 0;
  const filtered = (accountBalances || []).filter((a) => {
    if (!includeArchived && Number(a.archived)) return false;
    if (ownerFilter !== 'all' && a.owner !== ownerFilter) return false;
    return true;
  });

  for (const acc of filtered) {
    const val = Number(acc.balance_sgd || 0);
    if (val >= 0) assets += val;
    else liabilities += Math.abs(val);
  }
  assets = Math.round(assets * 100) / 100;
  liabilities = Math.round(liabilities * 100) / 100;
  const netWorth = Math.round((assets - liabilities) * 100) / 100;
  return { assets, liabilities, netWorth, accounts: filtered };
}

export function evaluateBudgets(budgets, monthExpenses, yearMonth, categoryMap) {
  // Resolve effective budgets: month-specific overrides default for same (scope_type, scope_key)
  const resolved = new Map();
  for (const b of budgets || []) {
    if (b.year_month !== 'default' && b.year_month !== yearMonth) continue;
    const key = `${b.scope_type}:${b.scope_key}`;
    const prev = resolved.get(key);
    if (!prev || b.year_month === yearMonth) {
      resolved.set(key, b);
    }
  }

  const results = [];
  for (const b of resolved.values()) {
    let spent = 0;
    let label = '家庭月度总预算';
    if (b.scope_type === 'total') {
      spent = monthExpenses.reduce((sum, tx) => sum + tx.amount_sgd, 0);
    } else if (b.scope_type === 'group') {
      label = `大类 · ${b.scope_key}`;
      spent = monthExpenses
        .filter((tx) => categoryMap.get(tx.category_id)?.group_name === b.scope_key)
        .reduce((sum, tx) => sum + tx.amount_sgd, 0);
    } else if (b.scope_type === 'category') {
      const cat = categoryMap.get(b.scope_key);
      label = cat ? `${cat.group_name} / ${cat.name}` : b.scope_key;
      spent = monthExpenses
        .filter((tx) => tx.category_id === b.scope_key)
        .reduce((sum, tx) => sum + tx.amount_sgd, 0);
    }
    spent = Math.round(spent * 100) / 100;
    const limit = Number(b.amount_sgd || 0);
    const remaining = Math.round((limit - spent) * 100) / 100;
    const ratio = limit > 0 ? spent / limit : 0;
    const status = ratio > 1 ? 'over' : ratio >= 0.8 ? 'warn' : 'ok';
    results.push({ ...b, label, spent, remaining, ratio, status });
  }

  return results.sort((a, b) => {
    const order = { total: 0, group: 1, category: 2 };
    if (order[a.scope_type] !== order[b.scope_type]) return order[a.scope_type] - order[b.scope_type];
    return b.ratio - a.ratio;
  });
}

export function buildTrendSeries(monthlyRows, mode, period) {
  const byMonth = new Map((monthlyRows || []).map((r) => [r.year_month, r]));
  const months = [];
  if (mode === 'year') {
    const year = String(period).slice(0, 4);
    for (let m = 1; m <= 12; m += 1) {
      const ym = `${year}-${String(m).padStart(2, '0')}`;
      const row = byMonth.get(ym);
      months.push({
        year_month: ym,
        label: `${m}月`,
        income_sgd: Number(row?.income_sgd || 0),
        expense_sgd: Number(row?.expense_sgd || 0),
      });
    }
  } else {
    for (let offset = -5; offset <= 0; offset += 1) {
      const ym = shiftYearMonth(period, offset);
      const row = byMonth.get(ym);
      months.push({
        year_month: ym,
        label: ym.slice(5) + '月',
        income_sgd: Number(row?.income_sgd || 0),
        expense_sgd: Number(row?.expense_sgd || 0),
      });
    }
  }
  return months;
}

export function buildCategoryMatrix(transactions, categoryMap, fxMap, months, kind = 'expense') {
  const monthKeys = months.map((m) => m.year_month);
  const monthIdx = new Map(monthKeys.map((ym, i) => [ym, i]));
  const groupBuckets = new Map();

  for (const tx of transactions || []) {
    if (tx.kind !== kind || !Number(tx.include_in_stats)) continue;
    const ym = String(tx.tx_date || '').slice(0, 7);
    const idx = monthIdx.get(ym);
    if (idx === undefined) continue;
    const cat = categoryMap.get(tx.category_id);
    const groupName = cat?.group_name || '未分类';
    let arr = groupBuckets.get(groupName);
    if (!arr) {
      arr = new Array(monthKeys.length).fill(0);
      groupBuckets.set(groupName, arr);
    }
    arr[idx] = Math.round((arr[idx] + txToSgd(tx, fxMap)) * 100) / 100;
  }

  const rows = [...groupBuckets.entries()]
    .map(([group, values]) => {
      const total = Math.round(values.reduce((s, v) => s + v, 0) * 100) / 100;
      return { group, values, total, isFixed: group === '固定开支' };
    })
    .sort((a, b) => b.total - a.total);

  const totals = new Array(monthKeys.length).fill(0);
  const nonFixedTotals = new Array(monthKeys.length).fill(0);
  for (const row of rows) {
    for (let i = 0; i < monthKeys.length; i += 1) {
      totals[i] = Math.round((totals[i] + row.values[i]) * 100) / 100;
      if (!row.isFixed) {
        nonFixedTotals[i] = Math.round((nonFixedTotals[i] + row.values[i]) * 100) / 100;
      }
    }
  }
  const grandTotal = Math.round(totals.reduce((s, v) => s + v, 0) * 100) / 100;
  const nonFixedGrandTotal = Math.round(nonFixedTotals.reduce((s, v) => s + v, 0) * 100) / 100;
  const hasFixed = rows.some((r) => r.isFixed);

  return { months, rows, totals, grandTotal, nonFixedTotals, nonFixedGrandTotal, hasFixed };
}

export function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function transactionsToCsv(rows, accountMap, categoryMap, fxMap) {
  const header = [
    '日期', '时间', '类型', '大类', '二级分类', '账户', '转入账户',
    '原币金额', '币种', '锁定汇率', '折合SGD', '转入金额', '转入币种',
    '成员', '计入报表', '计入预算', '备注', 'ID',
  ];
  const lines = [header.map(csvEscape).join(',')];
  for (const tx of rows || []) {
    const cat = categoryMap.get(tx.category_id);
    const acc = accountMap.get(tx.account_id);
    const toAcc = accountMap.get(tx.to_account_id);
    const sgd = txToSgd(tx, fxMap);
    const rate = tx.fx_rate_to_sgd != null
      ? Number(tx.fx_rate_to_sgd)
      : (fxMap.get(String(tx.currency || 'SGD').toUpperCase()) ?? 1.0);
    lines.push([
      tx.tx_date,
      tx.tx_time || '00:00',
      TX_KIND_LABELS[tx.kind] || tx.kind,
      cat?.group_name || '',
      cat?.name || '',
      acc?.name || tx.account_id,
      toAcc?.name || tx.to_account_id || '',
      Number(tx.amount).toFixed(2),
      tx.currency,
      rate.toFixed(6),
      sgd.toFixed(2),
      tx.to_amount != null ? Number(tx.to_amount).toFixed(2) : '',
      tx.to_currency || '',
      tx.created_by || '',
      Number(tx.include_in_stats) ? '是' : '否',
      Number(tx.include_in_budget) ? '是' : '否',
      tx.note || '',
      tx.id,
    ].map(csvEscape).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function isRecurringPostedInMonth(rec, transactions, yearMonth) {
  const tag = `[固定:${rec.name}]`;
  return (transactions || []).some((tx) => {
    if (!String(tx.tx_date || '').startsWith(yearMonth)) return false;
    if (tx.kind !== rec.kind || tx.account_id !== rec.account_id) return false;
    if (tx.note && tx.note.includes(tag)) return true;
    return Math.abs(Number(tx.amount) - Number(rec.amount)) < 0.01
      && (rec.category_id ? tx.category_id === rec.category_id : true);
  });
}
