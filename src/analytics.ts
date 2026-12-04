/**
 * Dashboard analytics: monthly cashflow split into regular / one-off and fixed / variable,
 * money moved into investments, category drill-down, budgets, net worth over time,
 * recurring payments and data freshness.
 *
 * Scope: household cashflow accounts (checking, savings, cash, credit card), as everywhere else.
 * Amounts in the DB are integer cents; everything returned here is CHF.
 */
import type { DB } from "./db.js";
import { CASHFLOW_ACCOUNT_SQL, latestBalances, mortgageOverview, netWorth } from "./services.js";

const CHF = (c: number | null | undefined) => (c == null ? 0 : Math.round(c) / 100);
const round1 = (n: number) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------- dates

export function monthStart(iso: string) {
  return iso.slice(0, 7) + "-01";
}
export function addMonths(iso: string, n: number) {
  const d = new Date(monthStart(iso) + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}
export function monthEnd(iso: string) {
  const d = new Date(addMonths(iso, 1) + "T00:00:00Z");
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}
export function monthsBetween(from: string, to: string) {
  const out: string[] = [];
  for (let m = monthStart(from); m <= to; m = addMonths(m, 1)) out.push(m.slice(0, 7));
  return out;
}

// ---------------------------------------------------------------- invested flows

const IBAN_RE = /\bCH\d{2}(?:\s?[0-9A-Z]){17}\b/g;
const normIban = (s: string) => s.replace(/\s+/g, "").toUpperCase();

/**
 * Transfers from cashflow accounts into investment / 3a / mortgage accounts (positive = invested,
 * negative = withdrawn). The counterparty is taken from transfer pairing (note 'transfer:<id>')
 * or from an IBAN in the booking text that belongs to one of the own accounts.
 */
export function investedRows(db: DB, from: string, to: string) {
  const accounts = db.prepare("SELECT id, key, type, iban FROM accounts").all() as Array<{ id: number; key: string; type: string; iban: string | null }>;
  const byIban = new Map(accounts.filter((a) => a.iban).map((a) => [normIban(a.iban!), a]));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const target = new Set(["investment", "pillar3a", "mortgage"]);
  const rows = db
    .prepare(
      `SELECT t.id, t.account_id, t.booking_date, t.amount_cents, t.description, t.note, ct.account_id AS paired_account
       FROM transactions t JOIN categories c ON c.id = t.category_id
       LEFT JOIN transactions ct ON t.note LIKE 'transfer:%' AND ct.id = CAST(substr(t.note, 10) AS INTEGER)
       WHERE c.kind = 'transfer' AND t.booking_date BETWEEN ? AND ? AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}`,
    )
    .all(from, to) as Array<{ id: number; account_id: number; booking_date: string; amount_cents: number; description: string; note: string | null; paired_account: number | null }>;
  const out: Array<{ id: number; month: string; cents: number; to: string }> = [];
  for (const r of rows) {
    let cp = r.paired_account != null ? byId.get(r.paired_account) : undefined;
    if (!cp) {
      const own = byId.get(r.account_id)?.iban;
      for (const m of r.description.match(IBAN_RE) ?? []) {
        const a = byIban.get(normIban(m));
        if (a && (!own || normIban(own) !== normIban(m))) {
          cp = a;
          break;
        }
      }
    }
    if (cp && target.has(cp.type)) out.push({ id: r.id, month: r.booking_date.slice(0, 7), cents: -r.amount_cents, to: cp.key });
  }
  return out;
}

// ---------------------------------------------------------------- monthly series

export interface MonthRow {
  month: string;
  income: number; // regular income
  income_one_off: number;
  fixed: number;
  variable: number;
  one_off: number; // one-off spending
  spending: number; // fixed + variable (regular)
  invested: number;
  savings_rate: number | null; // (income - spending) / income, regular items only
}

/** SQL expression: is this booking one-off? (per-booking override wins over the category default) */
const ONE_OFF = "COALESCE(t.one_off, c.one_off, 0)";

export function monthlySeries(db: DB, from: string, to: string): MonthRow[] {
  const rows = db
    .prepare(
      `SELECT substr(t.booking_date,1,7) AS month,
         SUM(CASE WHEN c.kind = 'income' AND ${ONE_OFF} = 0 THEN t.amount_cents ELSE 0 END) AS inc,
         SUM(CASE WHEN c.kind = 'income' AND ${ONE_OFF} = 1 THEN t.amount_cents ELSE 0 END) AS inc_once,
         -SUM(CASE WHEN c.kind IN ('expense','mortgage_interest') AND ${ONE_OFF} = 0 AND c.cost_type = 'fixed' THEN t.amount_cents ELSE 0 END) AS fixed,
         -SUM(CASE WHEN (c.kind IN ('expense','mortgage_interest') OR c.kind IS NULL) AND ${ONE_OFF} = 0 AND COALESCE(c.cost_type,'variable') = 'variable'
                   AND (c.kind IS NOT NULL OR t.amount_cents < 0) THEN t.amount_cents ELSE 0 END) AS variable,
         -SUM(CASE WHEN c.kind IN ('expense','mortgage_interest') AND ${ONE_OFF} = 1 THEN t.amount_cents ELSE 0 END) AS once,
         -SUM(CASE WHEN c.kind IN ('investment','mortgage_amortization') THEN t.amount_cents ELSE 0 END) AS inv_cat
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
       WHERE t.booking_date BETWEEN ? AND ? AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}
       GROUP BY month`,
    )
    .all(from, to) as Array<{ month: string; inc: number; inc_once: number; fixed: number; variable: number; once: number; inv_cat: number }>;
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const inv = new Map<string, number>();
  for (const r of investedRows(db, from, to)) inv.set(r.month, (inv.get(r.month) ?? 0) + r.cents);
  return monthsBetween(from, to).map((m) => {
    const r = byMonth.get(m);
    const income = CHF(r?.inc);
    const fixed = CHF(r?.fixed);
    const variable = CHF(r?.variable);
    const spending = Math.round((fixed + variable) * 100) / 100;
    return {
      month: m,
      income,
      income_one_off: CHF(r?.inc_once),
      fixed,
      variable,
      one_off: CHF(r?.once),
      spending,
      invested: CHF((r?.inv_cat ?? 0) + (inv.get(m) ?? 0)),
      savings_rate: income > 0 ? round1(((income - spending) / income) * 100) : null,
    };
  });
}

function sumRows(rows: MonthRow[]) {
  const s = rows.reduce(
    (a, r) => ({
      income: a.income + r.income,
      income_one_off: a.income_one_off + r.income_one_off,
      fixed: a.fixed + r.fixed,
      variable: a.variable + r.variable,
      one_off: a.one_off + r.one_off,
      invested: a.invested + r.invested,
    }),
    { income: 0, income_one_off: 0, fixed: 0, variable: 0, one_off: 0, invested: 0 },
  );
  const spending = s.fixed + s.variable;
  const n = Math.max(rows.length, 1);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    months: rows.length,
    income: r2(s.income),
    income_one_off: r2(s.income_one_off),
    fixed: r2(s.fixed),
    variable: r2(s.variable),
    spending: r2(spending),
    one_off: r2(s.one_off),
    invested: r2(s.invested),
    avg: { income: r2(s.income / n), spending: r2(spending / n), fixed: r2(s.fixed / n), variable: r2(s.variable / n), one_off: r2(s.one_off / n), invested: r2(s.invested / n) },
    savings_rate: s.income > 0 ? round1(((s.income - spending) / s.income) * 100) : null,
    savings_rate_all_in: s.income + s.income_one_off > 0 ? round1(((s.income + s.income_one_off - spending - s.one_off) / (s.income + s.income_one_off)) * 100) : null,
  };
}

// ---------------------------------------------------------------- categories

/** Spending per parent group (and per category) for a period, with the monthly average over a reference period. */
export function categoryBreakdown(db: DB, period: { from: string; to: string }, ref: { from: string; to: string; months: number }) {
  const q = db.prepare(
    `SELECT COALESCE(c.parent, c.name, '(unkategorisiert)') AS grp, -SUM(t.amount_cents) AS c,
            -SUM(CASE WHEN ${ONE_OFF} = 1 THEN t.amount_cents ELSE 0 END) AS once,
            MAX(COALESCE(c.cost_type,'variable')) AS cost_type
     FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
     WHERE t.booking_date BETWEEN ? AND ? AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}
       AND (c.kind IN ('expense','mortgage_interest') OR (c.kind IS NULL AND t.amount_cents < 0))
     GROUP BY grp`,
  );
  const cur = q.all(period.from, period.to) as Array<{ grp: string; c: number; once: number; cost_type: string }>;
  const refRows = q.all(ref.from, ref.to) as Array<{ grp: string; c: number; once: number }>;
  const refMap = new Map(refRows.map((r) => [r.grp, r]));
  const keys = new Set([...cur.map((r) => r.grp), ...refRows.map((r) => r.grp)]);
  const curMap = new Map(cur.map((r) => [r.grp, r]));
  return [...keys]
    .map((k) => {
      const c = curMap.get(k);
      const r = refMap.get(k);
      return {
        group: k,
        spent: CHF(c?.c),
        one_off: CHF(c?.once),
        avg: CHF((r?.c ?? 0) / Math.max(ref.months, 1)),
        avg_regular: CHF(((r?.c ?? 0) - (r?.once ?? 0)) / Math.max(ref.months, 1)),
      };
    })
    .filter((g) => g.spent > 0 || g.avg > 0)
    .sort((a, b) => b.spent - a.spent || b.avg - a.avg);
}

/** Drill-down: one parent group (or single category) over a period. */
export function categoryDetail(db: DB, group: string, from: string, to: string, limit = 80) {
  const where = `(COALESCE(c.parent, c.name, '(unkategorisiert)') = @g)`;
  const base = `FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
     WHERE ${where} AND t.booking_date BETWEEN @from AND @to AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}
       AND (c.kind IN ('expense','mortgage_interest','income') OR c.kind IS NULL)`;
  const p = { g: group, from, to };
  const subs = db
    .prepare(`SELECT COALESCE(c.name, '(unkategorisiert)') AS k, -SUM(t.amount_cents) AS c, COUNT(*) AS n ${base} GROUP BY k ORDER BY c DESC`)
    .all(p) as Array<{ k: string; c: number; n: number }>;
  const monthly = db.prepare(`SELECT substr(t.booking_date,1,7) AS m, -SUM(t.amount_cents) AS c ${base} GROUP BY m`).all(p) as Array<{ m: string; c: number }>;
  const mm = new Map(monthly.map((r) => [r.m, r.c]));
  const payees = db
    .prepare(`SELECT COALESCE(t.payee, '(ohne Empfänger)') AS k, -SUM(t.amount_cents) AS c, COUNT(*) AS n ${base} GROUP BY k ORDER BY c DESC LIMIT 12`)
    .all(p) as Array<{ k: string; c: number; n: number }>;
  const tx = db
    .prepare(
      `SELECT t.id, t.booking_date, t.amount_cents, t.payee, t.description, a.name AS account, c.name AS category,
              ${ONE_OFF} AS one_off, t.one_off AS one_off_override
       ${base} ORDER BY t.booking_date DESC, t.id DESC LIMIT ${Number(limit)}`,
    )
    .all(p) as Array<Record<string, any>>;
  const total = subs.reduce((s, r) => s + r.c, 0);
  return {
    group,
    period: { from, to },
    total: CHF(total),
    count: subs.reduce((s, r) => s + r.n, 0),
    categories: subs.map((r) => ({ category: r.k, spent: CHF(r.c), count: r.n })),
    monthly: monthsBetween(from, to).map((m) => ({ month: m, spent: CHF(mm.get(m)) })),
    payees: payees.map((r) => ({ payee: r.k, spent: CHF(r.c), count: r.n })),
    transactions: tx.map((t) => ({
      id: t.id,
      date: t.booking_date,
      amount: CHF(t.amount_cents),
      payee: t.payee ?? t.description.slice(0, 60),
      account: t.account,
      category: t.category,
      one_off: Boolean(t.one_off),
      one_off_override: t.one_off_override == null ? null : Boolean(t.one_off_override),
    })),
  };
}

export function biggestBookings(db: DB, from: string, to: string, limit = 8) {
  return (
    db
      .prepare(
        `SELECT t.id, t.booking_date, t.amount_cents, t.payee, t.description, c.name AS category, ${ONE_OFF} AS one_off
         FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
         WHERE t.booking_date BETWEEN ? AND ? AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL} AND t.amount_cents < 0
           AND (c.kind IN ('expense','mortgage_interest') OR c.kind IS NULL)
         ORDER BY t.amount_cents ASC LIMIT ?`,
      )
      .all(from, to, limit) as Array<Record<string, any>>
  ).map((t) => ({ id: t.id, date: t.booking_date, amount: CHF(t.amount_cents), payee: t.payee ?? t.description.slice(0, 60), category: t.category, one_off: Boolean(t.one_off) }));
}

// ---------------------------------------------------------------- fixed costs & budgets

export function fixedCosts(db: DB, from: string, to: string, months: number) {
  const rows = db
    .prepare(
      `SELECT c.name, -SUM(t.amount_cents) AS c FROM transactions t JOIN categories c ON c.id = t.category_id
       WHERE c.cost_type = 'fixed' AND c.kind IN ('expense','mortgage_interest') AND COALESCE(t.one_off, c.one_off, 0) = 0
         AND t.booking_date BETWEEN ? AND ? AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}
       GROUP BY c.name ORDER BY c DESC`,
    )
    .all(from, to) as Array<{ name: string; c: number }>;
  const items = rows.map((r) => ({ category: r.name, monthly: CHF(r.c / Math.max(months, 1)), yearly: CHF((r.c / Math.max(months, 1)) * 12) }));
  return { monthly_total: Math.round(items.reduce((s, i) => s + i.monthly, 0) * 100) / 100, items };
}

/** Budgets for the current month with pace (share of the month elapsed). */
export function budgetStatus(db: DB, today: string) {
  const from = monthStart(today);
  const dim = Number(monthEnd(today).slice(8, 10));
  const pace = Math.round((Number(today.slice(8, 10)) / dim) * 1000) / 1000;
  const rows = db
    .prepare(
      `SELECT c.name, c.budget_monthly_cents AS budget,
              COALESCE((SELECT -SUM(t.amount_cents) FROM transactions t WHERE t.category_id = c.id AND t.booking_date BETWEEN ? AND ?
                          AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL} AND COALESCE(t.one_off, c.one_off, 0) = 0), 0) AS spent
       FROM categories c WHERE c.budget_monthly_cents IS NOT NULL ORDER BY c.name`,
    )
    .all(from, today) as Array<{ name: string; budget: number; spent: number }>;
  return {
    month: today.slice(0, 7),
    pace,
    items: rows.map((r) => ({ category: r.name, budget: CHF(r.budget), spent: CHF(r.spent), used_pct: r.budget ? Math.round((r.spent / r.budget) * 100) : null })),
  };
}

/** Budget proposal: median monthly spending (regular items) of the last `months` complete months, rounded up to 10. */
export function suggestBudgets(db: DB, today: string, months = 12) {
  const to = monthEnd(addMonths(today, -1));
  const from = addMonths(today, -months);
  const rows = db
    .prepare(
      `SELECT c.name, c.cost_type, c.budget_monthly_cents AS cur, substr(t.booking_date,1,7) AS m, -SUM(t.amount_cents) AS c
       FROM transactions t JOIN categories c ON c.id = t.category_id
       WHERE c.kind = 'expense' AND COALESCE(t.one_off, c.one_off, 0) = 0 AND t.booking_date BETWEEN ? AND ?
         AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}
       GROUP BY c.name, m`,
    )
    .all(from, to) as Array<{ name: string; cost_type: string; cur: number | null; m: string; c: number }>;
  const per = new Map<string, { cost_type: string; cur: number | null; vals: Map<string, number> }>();
  for (const r of rows) {
    const e = per.get(r.name) ?? { cost_type: r.cost_type, cur: r.cur, vals: new Map() };
    e.vals.set(r.m, r.c);
    per.set(r.name, e);
  }
  const allMonths = monthsBetween(from, to);
  const out = [...per.entries()].map(([name, e]) => {
    const series = allMonths.map((m) => Math.max(0, e.vals.get(m) ?? 0)).sort((a, b) => a - b);
    const mid = series.length / 2;
    const median = series.length % 2 ? series[Math.floor(mid)] : (series[mid - 1] + series[mid]) / 2;
    const mean = series.reduce((s, v) => s + v, 0) / Math.max(series.length, 1);
    const activeMonths = series.filter((v) => v > 0).length;
    return {
      category: name,
      cost_type: e.cost_type,
      active_months: activeMonths,
      median: CHF(median),
      average: CHF(mean),
      suggested: Math.ceil(CHF(Math.max(median, 0)) / 10) * 10,
      current: e.cur == null ? null : CHF(e.cur),
    };
  });
  return out.filter((b) => b.active_months >= Math.ceil(months / 2) && b.suggested > 0).sort((a, b) => b.suggested - a.suggested);
}

// ---------------------------------------------------------------- net worth over time

/**
 * Net worth at each month end. Accounts without a known value at a date carry their earliest known value
 * backwards (marked as estimated): investment holdings and the property value are only recorded at a few dates.
 */
export function netWorthHistory(db: DB, from: string, to: string) {
  const months = monthsBetween(from, to);
  const today = new Date().toISOString().slice(0, 10);
  const ends = months.map((m) => {
    const e = monthEnd(m + "-01");
    return e > today ? today : e;
  });
  const tranches = db.prepare("SELECT principal_cents, start_date FROM mortgage_tranches WHERE is_active = 1").all() as Array<{ principal_cents: number; start_date: string | null }>;
  const perDate = ends.map((d) => latestBalances(db, d));
  const keys = perDate[0]?.map((a) => a.account) ?? [];
  // Earliest known value per account (for backward carry). Taken from all data, not only the requested
  // range, so that a point's value does not depend on which range it was asked for in.
  const earliest = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT a.key, (SELECT s.balance_cents FROM balance_snapshots s WHERE s.account_id = a.id AND s.source <> 'holdings'
                       ORDER BY s.date, CASE s.source WHEN 'manual' THEN 0 ELSE 1 END LIMIT 1) AS c
       FROM accounts a WHERE a.type <> 'mortgage'`,
    )
    .all() as Array<{ key: string; c: number | null }>)
    if (r.c != null) earliest.set(r.key, r.c / 100);
  // Depot / 3a: before the first holdings record only the cash leg is known (bank CSV balance of the depot
  // account), which leaves out the securities. Carry the earliest market value back instead.
  // Bank accounts opened later (a new savings account): before their first known balance they held the
  // opening balance (first balance minus the bookings up to it), usually 0 — not their first balance.
  const opening = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT a.key, s.balance_cents - COALESCE((SELECT SUM(t.amount_cents) FROM transactions t WHERE t.account_id = a.id AND t.booking_date <= s.date), 0) AS open_c
       FROM accounts a JOIN balance_snapshots s ON s.account_id = a.id
       WHERE s.date = (SELECT MIN(date) FROM balance_snapshots x WHERE x.account_id = a.id AND x.source <> 'holdings') AND s.source <> 'holdings'
         AND EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = a.id)`,
    )
    .all() as Array<{ key: string; open_c: number }>)
    opening.set(r.key, r.open_c / 100);
  const isDepot = (type: string) => type === "investment" || type === "pillar3a";
  const firstHoldings = new Map<string, number>();
  for (const r of db
    .prepare(
      `SELECT a.key, SUM(h.market_value_cents) AS c FROM accounts a JOIN holdings h ON h.account_id = a.id
       WHERE h.date = (SELECT MIN(date) FROM holdings x WHERE x.account_id = a.id) GROUP BY a.id`,
    )
    .all() as Array<{ key: string; c: number }>)
    firstHoldings.set(r.key, r.c / 100);
  const groupOf = (type: string) =>
    ({ checking: "liquid", savings: "liquid", cash: "liquid", credit_card: "liquid", investment: "invested", pillar3a: "invested", other: "property", mortgage: "mortgage" })[type] ?? "liquid";
  return {
    points: perDate.map((accts, i) => {
      const date = ends[i];
      const g = { liquid: 0, invested: 0, property: 0, mortgage: 0 };
      let estimated = false;
      for (const a of accts) {
        let v = a.balance;
        if (a.type === "mortgage") {
          const started = tranches.filter((t) => !t.start_date || t.start_date <= date);
          const set = started.length ? started : tranches; // the loan existed before the current tranches started (refinancing)
          v = set.length ? -set.reduce((s, t) => s + t.principal_cents, 0) / 100 : v;
        } else if (isDepot(a.type) && a.source !== "holdings" && firstHoldings.has(a.account)) {
          v = firstHoldings.get(a.account)!;
          estimated = true;
        } else if (v == null && opening.has(a.account)) {
          v = opening.get(a.account)!;
        } else if (v == null && earliest.has(a.account)) {
          v = earliest.get(a.account)!;
          estimated = true;
        }
        if (v == null) continue;
        g[groupOf(a.type) as keyof typeof g] += v;
      }
      const r2 = (x: number) => Math.round(x * 100) / 100;
      return {
        month: months[i],
        date,
        liquid: r2(g.liquid),
        invested: r2(g.invested),
        property: r2(g.property),
        mortgage: r2(g.mortgage),
        net_worth: r2(g.liquid + g.invested + g.property + g.mortgage),
        estimated,
      };
    }),
    accounts: keys.length,
  };
}

// ---------------------------------------------------------------- recurring payments

/** Payee key that survives changing reference numbers ("PAYPAL *SPOTIFY*P4481C" -> "paypal spotify"). */
function recurringKey(payeeNorm: string | null, payee: string | null) {
  const base = (payeeNorm ?? payee ?? "").toLowerCase();
  return base
    .split(/\s+/)
    .filter((t) => t && !/\d/.test(t))
    .join(" ")
    .trim();
}

export function recurringPayments(db: DB, today: string, lookbackMonths = 15) {
  const from = addMonths(today, -lookbackMonths);
  const rows = db
    .prepare(
      `SELECT t.booking_date AS d, t.amount_cents AS c, t.payee, t.payee_norm, c.name AS category
       FROM transactions t JOIN categories c ON c.id = t.category_id
       WHERE t.amount_cents < 0 AND c.kind IN ('expense','mortgage_interest') AND t.booking_date BETWEEN ? AND ?
         AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL} AND COALESCE(t.tx_type,'') NOT IN ('cash','twint_p2p')
       ORDER BY t.booking_date`,
    )
    .all(from, today) as Array<{ d: string; c: number; payee: string | null; payee_norm: string | null; category: string }>;
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = recurringKey(r.payee_norm, r.payee);
    if (!k || k.length < 3) continue;
    const key = `${r.category}|${k}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
  }
  const day = (s: string) => Date.parse(s + "T00:00:00Z") / 86400000;
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length / 2;
    return s.length % 2 ? s[Math.floor(m)] : (s[m - 1] + s[m]) / 2;
  };
  const out: Array<{ payee: string; category: string; interval: string; amount: number; yearly: number; count: number; last: string; active: boolean }> = [];
  for (const [key, g] of groups) {
    if (g.length < 2) continue;
    const gaps = g.slice(1).map((r, i) => day(r.d) - day(g[i].d));
    const gap = median(gaps);
    let interval: "monatlich" | "quartalsweise" | "jährlich" | null = null;
    let perYear = 0;
    if (gap >= 25 && gap <= 35 && g.length >= 3) [interval, perYear] = ["monatlich", 12];
    else if (gap >= 80 && gap <= 100 && g.length >= 2) [interval, perYear] = ["quartalsweise", 4];
    else if (gap >= 340 && gap <= 390) [interval, perYear] = ["jährlich", 1];
    if (!interval) continue;
    const regular = gaps.filter((x) => Math.abs(x - gap) <= gap * 0.35).length / gaps.length;
    if (regular < 0.75) continue;
    const amounts = g.map((r) => -r.c);
    const med = median(amounts);
    const stable = amounts.filter((a) => Math.abs(a - med) <= Math.max(med * 0.2, 100)).length / amounts.length;
    if (stable < 0.75) continue;
    const last = g[g.length - 1];
    const active = day(today) - day(last.d) <= gap * 1.6;
    out.push({
      payee: last.payee ?? key.split("|")[1],
      category: last.category,
      interval,
      amount: CHF(med),
      yearly: CHF(med * perYear),
      count: g.length,
      last: last.d,
      active,
    });
  }
  out.sort((a, b) => Number(b.active) - Number(a.active) || b.yearly - a.yearly);
  const activeItems = out.filter((o) => o.active);
  return { yearly_total: Math.round(activeItems.reduce((s, o) => s + o.yearly, 0) * 100) / 100, items: out };
}

// ---------------------------------------------------------------- data freshness

export function dataFreshness(db: DB, today: string) {
  const accounts = db.prepare("SELECT id, key, name, type FROM accounts WHERE is_active = 1 ORDER BY type, key").all() as Array<{ id: number; key: string; name: string; type: string }>;
  const lastTx = db.prepare("SELECT MAX(booking_date) AS d FROM transactions WHERE account_id = ?");
  const lastSnap = db.prepare("SELECT MAX(date) AS d FROM balance_snapshots WHERE account_id = ?");
  const lastHold = db.prepare("SELECT MAX(date) AS d FROM holdings WHERE account_id = ?");
  const lastImport = db.prepare("SELECT MAX(substr(imported_at,1,10)) AS d FROM imports WHERE account_id = ?");
  const days = (d: string | null) => (d ? Math.round((Date.parse(today) - Date.parse(d)) / 86400000) : null);
  return accounts.map((a) => {
    const tx = (lastTx.get(a.id) as { d: string | null }).d;
    const snap = (lastSnap.get(a.id) as { d: string | null }).d;
    const hold = (lastHold.get(a.id) as { d: string | null }).d;
    const imp = (lastImport.get(a.id) as { d: string | null }).d;
    // an export is complete up to the day it was imported, even if the account had no bookings for months
    const latest = (...ds: Array<string | null>) => ds.filter(Boolean).sort().pop() ?? null;
    let basis: string | null;
    let limit: number | null;
    if (a.type === "investment") [basis, limit] = [latest(hold, imp && hold ? null : imp), 45];
    else if (a.type === "pillar3a") [basis, limit] = [latest(hold, snap, imp), 45];
    else if (a.type === "credit_card") [basis, limit] = [latest(snap, tx), 40];
    else if (a.type === "mortgage" || a.type === "other") [basis, limit] = [snap, null];
    else [basis, limit] = [latest(tx, snap, imp), 35];
    const age = days(basis);
    return {
      account: a.key,
      name: a.name,
      type: a.type,
      data_until: basis,
      last_import: imp,
      age_days: age,
      status: limit == null ? "manual" : basis == null ? "missing" : age! > limit ? "stale" : "ok",
    };
  });
}

// ---------------------------------------------------------------- dashboard

export function dashboard(db: DB, months: number, todayIso?: string) {
  const today = todayIso ?? new Date().toISOString().slice(0, 10);
  const curStart = monthStart(today);
  const lastStart = addMonths(today, -1);
  const lastEnd = monthEnd(lastStart);
  const y12From = addMonths(today, -12);
  const prevYearFrom = addMonths(today, -24);
  const prevYearTo = monthEnd(addMonths(today, -13));
  const chartFrom = addMonths(today, -(months - 1));

  const series = monthlySeries(db, addMonths(today, -Math.max(months - 1, 12)), today);
  const byMonth = new Map(series.map((r) => [r.month, r]));
  const last12 = series.filter((r) => r.month >= y12From.slice(0, 7) && r.month <= lastEnd.slice(0, 7));
  const prev12 = monthlySeries(db, prevYearFrom, prevYearTo);
  const current = byMonth.get(curStart.slice(0, 7))!;
  const lastMonth = byMonth.get(lastStart.slice(0, 7))!;
  const salaryPending = current.income === 0;

  const nwHistory = netWorthHistory(db, addMonths(today, -Math.max(months - 1, 12)), today);
  const nwNow = nwHistory.points[nwHistory.points.length - 1];
  const nwYearAgo = nwHistory.points.find((p) => p.month === addMonths(today, -12).slice(0, 7));

  // year to date: 1 January up to today (the current month counts with what is booked so far)
  const ytdFrom = `${today.slice(0, 4)}-01-01`;
  const ytdRows = monthlySeries(db, ytdFrom, today);
  const prevYearEnd = `${Number(today.slice(0, 4)) - 1}-12-31`;
  const nwYearStart = netWorthHistory(db, `${Number(today.slice(0, 4)) - 1}-12-01`, prevYearEnd).points[0];

  const lastBooking = (db.prepare("SELECT MAX(booking_date) AS d FROM transactions").get() as { d: string | null }).d;

  return {
    generated_at: new Date().toISOString(),
    today,
    range: { from: chartFrom, to: today, months },
    last_booking: lastBooking,
    kpis: {
      last_month: lastMonth,
      current_month: { ...current, salary_pending: salaryPending, through: today },
      rolling_12m: { from: y12From, to: lastEnd, ...sumRows(last12) },
      previous_12m: { from: prevYearFrom, to: prevYearTo, ...sumRows(prev12) },
      ytd: { from: ytdFrom, to: today, ...sumRows(ytdRows) },
      net_worth: {
        now: nwNow?.net_worth ?? null,
        year_ago: nwYearAgo?.net_worth ?? null,
        change_12m: nwNow && nwYearAgo ? Math.round((nwNow.net_worth - nwYearAgo.net_worth) * 100) / 100 : null,
        year_start: nwYearStart?.net_worth ?? null,
        change_ytd: nwNow && nwYearStart ? Math.round((nwNow.net_worth - nwYearStart.net_worth) * 100) / 100 : null,
      },
    },
    monthly: series.filter((r) => r.month >= chartFrom.slice(0, 7)),
    categories: {
      // default view: last complete month vs. 12-month average
      month: lastStart.slice(0, 7),
      groups: categoryBreakdown(db, { from: lastStart, to: lastEnd }, { from: y12From, to: lastEnd, months: 12 }),
    },
    biggest: biggestBookings(db, lastStart, lastEnd),
    fixed_costs: fixedCosts(db, y12From, lastEnd, 12),
    budgets: budgetStatus(db, today),
    net_worth_history: nwHistory.points.filter((p) => p.month >= chartFrom.slice(0, 7)),
    net_worth_long: netWorthLongHistory(db, today),
    forecast: forecastNetWorth(db, {}, today),
    net_worth: netWorth(db),
    mortgage: mortgageOverview(db),
    recurring: recurringPayments(db, today),
    freshness: dataFreshness(db, today),
  };
}

/** Category view for an arbitrary month ("YYYY-MM") or the rolling 12 months ("12m"). */
export function categoriesFor(db: DB, period: string, todayIso?: string) {
  const today = todayIso ?? new Date().toISOString().slice(0, 10);
  const lastEnd = monthEnd(addMonths(today, -1));
  const ref = { from: addMonths(today, -12), to: lastEnd, months: 12 };
  if (period === "12m") {
    const groups = categoryBreakdown(db, ref, ref).map((g) => ({ ...g, spent: g.avg, one_off: Math.round((g.avg - g.avg_regular) * 100) / 100 }));
    return { month: "12m", label: "Ø pro Monat (12M)", groups, biggest: biggestBookings(db, ref.from, ref.to) };
  }
  const from = `${period}-01`;
  const to = monthEnd(from) > today ? today : monthEnd(from);
  return { month: period, label: period, groups: categoryBreakdown(db, { from, to }, ref), biggest: biggestBookings(db, from, to) };
}

// ---------------------------------------------------------------- long-term history & forecast

/** Net worth at every month end since the first booking (sampled every `step` months for long ranges). */
export function netWorthLongHistory(db: DB, todayIso?: string) {
  const today = todayIso ?? new Date().toISOString().slice(0, 10);
  const first = (db.prepare("SELECT MIN(booking_date) AS d FROM transactions").get() as { d: string | null }).d;
  if (!first) return [];
  return netWorthHistory(db, first, today).points;
}

export interface ForecastAssumptions {
  years: number;
  simulations: number;
  /** Expected annual return of depot / 3a (nominal, %). */
  invest_return_pct: number;
  /** Annual volatility of depot / 3a (%). */
  invest_volatility_pct: number;
  /** Interest on cash (%). */
  cash_return_pct: number;
  /** Annual property value growth (%) and its volatility. */
  property_growth_pct: number;
  property_volatility_pct: number;
  /** Monthly savings (regular income − all spending incl. one-offs). Default: mean of the last 24 complete months. */
  savings_per_month?: number;
  /** Standard deviation of monthly savings. Default: from the same history. */
  savings_sd?: number;
  /** Share of savings moved into depot / 3a. Default: historical invested / saved, 0…1. */
  invest_share?: number;
  /** Mortgage amortisation per year that reduces the debt directly (indirect amortisation via 3a: 0). */
  amortisation_per_year: number;
}

export const DEFAULT_ASSUMPTIONS: ForecastAssumptions = {
  years: 10,
  simulations: 2000,
  invest_return_pct: 5,
  invest_volatility_pct: 12,
  cash_return_pct: 0.5,
  property_growth_pct: 1.5,
  property_volatility_pct: 3,
  amortisation_per_year: 0,
};

/** Small deterministic PRNG (mulberry32) + Box–Muller, so the forecast does not jump on every reload. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare: number | null = null;
  const normal = () => {
    if (spare != null) {
      const s = spare;
      spare = null;
      return s;
    }
    let u = 0, v = 0;
    while (u === 0) u = next();
    while (v === 0) v = next();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  return normal;
}

/**
 * Monte Carlo projection of net worth. Each simulated month: savings ~ Normal(mean, sd) from history,
 * a share of it goes into depot / 3a; depot returns are log-normal (annual mean / volatility), cash earns a
 * fixed rate, the property value follows a log-normal path, the mortgage only shrinks by direct amortisation.
 */
export function forecastNetWorth(db: DB, overrides: Partial<ForecastAssumptions> = {}, todayIso?: string) {
  const today = todayIso ?? new Date().toISOString().slice(0, 10);
  const a: ForecastAssumptions = { ...DEFAULT_ASSUMPTIONS, ...overrides };
  a.years = Math.min(Math.max(Math.round(a.years), 1), 40);
  a.simulations = Math.min(Math.max(Math.round(a.simulations), 100), 10000);

  // history: last 24 complete months
  const first = (db.prepare(`SELECT MIN(booking_date) AS d FROM transactions WHERE account_id IN ${CASHFLOW_ACCOUNT_SQL}`).get() as { d: string | null }).d ?? today;
  const histFrom = addMonths(today, -24) > first ? addMonths(today, -24) : addMonths(first, 1); // skip a partial first month
  const hist = monthlySeries(db, histFrom, monthEnd(addMonths(today, -1)));
  // one-off income (gifts, inheritances) does not repeat; one-off spending does, in some form, so it stays in
  const saved = hist.map((r) => r.income - r.spending - r.one_off);
  const mean = saved.reduce((s, v) => s + v, 0) / Math.max(saved.length, 1);
  const sd = Math.sqrt(saved.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(saved.length - 1, 1));
  const investedTotal = hist.reduce((s, r) => s + r.invested, 0);
  const savedTotal = saved.reduce((s, v) => s + v, 0);
  const savings = a.savings_per_month ?? Math.round(mean);
  const savingsSd = a.savings_sd ?? Math.round(sd);
  const positiveSaved = saved.reduce((s, v) => s + Math.max(v, 0), 0);
  const investShare = a.invest_share ?? (positiveSaved > 0 ? Math.min(1, Math.max(0, investedTotal / positiveSaved)) : 0);
  void savedTotal;

  const nw = netWorthHistory(db, today, today).points[0];
  const start = { liquid: nw.liquid, invested: nw.invested, property: nw.property, mortgage: nw.mortgage };

  const months = a.years * 12;
  const mu = a.invest_return_pct / 100, sig = a.invest_volatility_pct / 100;
  const pmu = a.property_growth_pct / 100, psig = a.property_volatility_pct / 100;
  // monthly log-normal parameters so that the expected annual return equals mu
  const im = Math.log(1 + mu) / 12 - (sig * sig) / 24, is = sig / Math.sqrt(12);
  const pm = Math.log(1 + pmu) / 12 - (psig * psig) / 24, ps = psig / Math.sqrt(12);
  const cashM = Math.pow(1 + a.cash_return_pct / 100, 1 / 12) - 1;
  const amortM = a.amortisation_per_year / 12;

  const normal = rng(20261203);
  const yearly: number[][] = Array.from({ length: a.years + 1 }, () => []);
  const finals = { liquid: [] as number[], invested: [] as number[], property: [] as number[] };
  let ruin = 0;
  for (let s = 0; s < a.simulations; s++) {
    let L = start.liquid, I = start.invested, P = start.property, M = start.mortgage;
    yearly[0].push(L + I + P + M);
    let dipped = false;
    for (let m = 1; m <= months; m++) {
      const sv = savings + savingsSd * normal();
      const toInvest = sv > 0 ? sv * investShare : 0;
      L = L * (1 + cashM) + sv - toInvest - amortM;
      I = I * Math.exp(im + is * normal()) + toInvest;
      P = P * Math.exp(pm + ps * normal());
      M = Math.min(0, M + amortM);
      if (L < 0) {
        // cash cannot stay negative: sell investments to cover the gap
        dipped = true;
        const sell = Math.min(-L, Math.max(I, 0));
        I -= sell;
        L += sell;
      }
      if (m % 12 === 0) yearly[m / 12].push(L + I + P + M);
    }
    if (dipped) ruin++;
    finals.liquid.push(L);
    finals.invested.push(I);
    finals.property.push(P);
  }
  const q = (xs: number[], p: number) => {
    const s = [...xs].sort((x, y) => x - y);
    const i = (s.length - 1) * p;
    const lo = Math.floor(i), hi = Math.ceil(i);
    return Math.round(s[lo] + (s[hi] - s[lo]) * (i - lo));
  };
  const startYear = Number(today.slice(0, 4));
  return {
    as_of: today,
    assumptions: { ...a, savings_per_month: savings, savings_sd: savingsSd, invest_share: Math.round(investShare * 100) / 100 },
    basis: { months_of_history: hist.length, mean_monthly_savings: Math.round(mean), sd_monthly_savings: Math.round(sd) },
    start: { ...start, net_worth: Math.round(start.liquid + start.invested + start.property + start.mortgage) },
    years: yearly.map((v, i) => ({ year: startYear + i, offset: i, p10: q(v, 0.1), p25: q(v, 0.25), p50: q(v, 0.5), p75: q(v, 0.75), p90: q(v, 0.9) })),
    final_median: { liquid: q(finals.liquid, 0.5), invested: q(finals.invested, 0.5), property: q(finals.property, 0.5) },
    /** share of paths in which cash ran out and investments had to be sold */
    probability_cash_below_zero: Math.round((ruin / a.simulations) * 1000) / 10,
    note: "Nominal CHF, no inflation, no taxes. Savings and their spread come from the last 24 complete months (regular income minus all spending incl. one-offs; one-off income such as gifts left out); returns are assumptions, not predictions.",
  };
}
