import type { DB } from "./db.js";
import { toCents } from "./db.js";

export type AccountType = "checking" | "savings" | "credit_card" | "investment" | "pillar3a" | "mortgage" | "cash" | "other";

export interface AccountRow {
  id: number;
  key: string;
  name: string;
  type: AccountType;
  institution: string | null;
  iban: string | null;
  currency: string;
  owner: string | null;
  is_active: number;
  notes: string | null;
}

export function resolveAccount(db: DB, ref: string | number | undefined): AccountRow {
  let row: AccountRow | undefined;
  if (ref === undefined || ref === "") {
    row = db.prepare("SELECT * FROM accounts WHERE type = 'checking' AND is_active = 1 ORDER BY id LIMIT 1").get() as AccountRow | undefined;
    if (!row) throw new Error("No account given and no default checking account exists. Create one with upsert_account.");
    return row;
  }
  row = (typeof ref === "number" || /^\d+$/.test(String(ref))
    ? db.prepare("SELECT * FROM accounts WHERE id = ?").get(Number(ref))
    : db.prepare("SELECT * FROM accounts WHERE key = ? OR iban = ? OR name = ?").get(ref, String(ref).replace(/\s/g, ""), ref)) as AccountRow | undefined;
  if (!row) throw new Error(`Unknown account "${ref}"`);
  return row;
}

export function resolveCategory(db: DB, name: string): { id: number; name: string; kind: string } {
  const row = db.prepare("SELECT id, name, kind FROM categories WHERE name = ? COLLATE NOCASE").get(name) as
    | { id: number; name: string; kind: string }
    | undefined;
  if (!row) {
    const all = (db.prepare("SELECT name FROM categories ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    throw new Error(`Unknown category "${name}". Existing: ${all.join(", ")}`);
  }
  return row;
}

const chf = (c: number | null | undefined) => (c == null ? null : Math.round(c) / 100);

// ---------------------------------------------------------------- transactions

export interface TxFilter {
  account?: string;
  from?: string;
  to?: string;
  category?: string;
  uncategorized?: boolean;
  search?: string;
  minAmount?: number;
  maxAmount?: number;
  direction?: "debit" | "credit";
  limit?: number;
  offset?: number;
}

export function listTransactions(db: DB, f: TxFilter) {
  const where: string[] = [];
  const p: unknown[] = [];
  if (f.account) {
    where.push("t.account_id = ?");
    p.push(resolveAccount(db, f.account).id);
  }
  if (f.from) (where.push("t.booking_date >= ?"), p.push(f.from));
  if (f.to) (where.push("t.booking_date <= ?"), p.push(f.to));
  if (f.uncategorized) where.push("t.category_id IS NULL");
  if (f.category) {
    where.push("(c.name = ? COLLATE NOCASE OR c.parent = ? COLLATE NOCASE)");
    p.push(f.category, f.category);
  }
  if (f.search) {
    where.push("(t.payee LIKE ? OR t.description LIKE ? OR t.note LIKE ?)");
    const s = `%${f.search}%`;
    p.push(s, s, s);
  }
  if (f.direction === "debit") where.push("t.amount_cents < 0");
  if (f.direction === "credit") where.push("t.amount_cents > 0");
  if (f.minAmount != null) (where.push("ABS(t.amount_cents) >= ?"), p.push(toCents(f.minAmount)));
  if (f.maxAmount != null) (where.push("ABS(t.amount_cents) <= ?"), p.push(toCents(f.maxAmount)));
  const limit = Math.min(f.limit ?? 100, 1000);
  const sql = `SELECT t.id, a.key AS account, t.booking_date, t.tx_date, t.amount_cents, t.currency, t.orig_amount_cents, t.orig_currency,
      t.tx_type, t.payee, t.description, t.card_last4, c.name AS category, c.kind AS category_kind, t.category_source,
      sc.name AS suggested_category, t.suggestion_confidence, t.note
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN categories sc ON sc.id = t.suggested_category_id
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY t.booking_date DESC, t.id DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...p, limit, f.offset ?? 0) as Array<Record<string, any>>;
  return rows.map((r) => ({
    id: r.id,
    account: r.account,
    date: r.tx_date ?? r.booking_date,
    booking_date: r.booking_date,
    amount: chf(r.amount_cents),
    currency: r.currency,
    original: r.orig_currency ? `${r.orig_currency} ${chf(r.orig_amount_cents)}` : undefined,
    type: r.tx_type,
    payee: r.payee,
    description: r.description,
    card: r.card_last4 ?? undefined,
    category: r.category ?? null,
    category_source: r.category_source ?? undefined,
    suggestion: r.suggested_category ? { category: r.suggested_category, confidence: r.suggestion_confidence } : undefined,
    note: r.note ?? undefined,
  }));
}

export function setCategory(db: DB, ids: number[], categoryName: string | null, source: "claude" | "manual" | "llm" = "claude") {
  const cat = categoryName ? resolveCategory(db, categoryName) : null;
  const stmt = db.prepare(
    `UPDATE transactions SET category_id = ?, category_source = ?, rule_id = NULL,
       suggested_category_id = NULL, suggestion_source = NULL, suggestion_confidence = NULL WHERE id = ?`,
  );
  let n = 0;
  db.transaction(() => {
    for (const id of ids) n += stmt.run(cat?.id ?? null, cat ? source : null, id).changes;
  })();
  return n;
}

export function acceptSuggestions(db: DB, ids?: number[], minConfidence = 0) {
  const where = ids?.length ? `AND id IN (${ids.map(() => "?").join(",")})` : "";
  const r = db
    .prepare(
      `UPDATE transactions SET category_id = suggested_category_id, category_source = suggestion_source,
         suggested_category_id = NULL, suggestion_source = NULL, suggestion_confidence = NULL
       WHERE suggested_category_id IS NOT NULL AND category_id IS NULL AND COALESCE(suggestion_confidence, 1) >= ? ${where}`,
    )
    .run(minConfidence, ...(ids ?? []));
  return r.changes;
}

// ---------------------------------------------------------------- summaries

const KINDS_SPENDING = "('expense','mortgage_interest')";
/**
 * Accounts whose bookings are household cashflow. Investment / 3a / mortgage
 * ledgers (fund purchases, drawdowns, fees inside the depot) are tracked via
 * holdings and tranches instead and would otherwise distort spending.
 */
export const CASHFLOW_ACCOUNT_SQL = "(SELECT id FROM accounts WHERE type IN ('checking','savings','cash','credit_card'))";

export function summary(db: DB, opts: { from: string; to: string; groupBy: "category" | "parent" | "month" | "payee" | "account" | "kind"; account?: string; includeTransfers?: boolean; top?: number }) {
  const p: unknown[] = [opts.from, opts.to];
  let accountClause = `AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}`;
  if (opts.account) {
    accountClause = "AND t.account_id = ?";
    p.push(resolveAccount(db, opts.account).id);
  }
  const transferClause = opts.includeTransfers ? "" : "AND COALESCE(c.kind,'') NOT IN ('transfer','ignore')";
  const key = {
    category: "COALESCE(c.name, '(unkategorisiert)')",
    parent: "COALESCE(c.parent, c.name, '(unkategorisiert)')",
    month: "substr(t.booking_date, 1, 7)",
    payee: "COALESCE(t.payee, '(unbekannt)')",
    account: "a.key",
    kind: "COALESCE(c.kind, 'uncategorized')",
  }[opts.groupBy];
  const rows = db
    .prepare(
      `SELECT ${key} AS k,
              SUM(CASE WHEN t.amount_cents < 0 THEN -t.amount_cents ELSE 0 END) AS out_c,
              SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents ELSE 0 END) AS in_c,
              SUM(t.amount_cents) AS net_c, COUNT(*) AS n
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE t.booking_date BETWEEN ? AND ? ${accountClause} ${transferClause}
       GROUP BY k ORDER BY ${opts.groupBy === "month" ? "k" : "out_c DESC"} ${opts.top ? "LIMIT " + Number(opts.top) : ""}`,
    )
    .all(...p) as Array<{ k: string; out_c: number; in_c: number; net_c: number; n: number }>;

  const totals = db
    .prepare(
      `SELECT
         SUM(CASE WHEN c.kind = 'income' OR (c.kind IS NULL AND t.amount_cents > 0) THEN t.amount_cents ELSE 0 END) AS income_c,
         -SUM(CASE WHEN c.kind IN ${KINDS_SPENDING} OR (c.kind IS NULL AND t.amount_cents < 0) THEN t.amount_cents ELSE 0 END) AS spending_c,
         -SUM(CASE WHEN c.kind IN ('investment','mortgage_amortization') THEN t.amount_cents ELSE 0 END) AS saved_c,
         SUM(CASE WHEN t.category_id IS NULL THEN 1 ELSE 0 END) AS uncategorized
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
       WHERE t.booking_date BETWEEN ? AND ? ${accountClause}`,
    )
    .get(...p) as { income_c: number | null; spending_c: number | null; saved_c: number | null; uncategorized: number };

  const income = chf(totals.income_c ?? 0)!;
  const spending = chf(totals.spending_c ?? 0)!;
  return {
    period: { from: opts.from, to: opts.to },
    totals: {
      income,
      spending,
      saved_and_amortised: chf(totals.saved_c ?? 0),
      net_cashflow: Math.round((income - spending) * 100) / 100,
      savings_rate: income > 0 ? Math.round(((income - spending) / income) * 1000) / 10 : null,
      uncategorized_count: totals.uncategorized,
    },
    groups: rows.map((r) => ({ key: r.k, out: chf(r.out_c), in: chf(r.in_c), net: chf(r.net_c), count: r.n })),
  };
}

// ---------------------------------------------------------------- balances & net worth

export function latestBalances(db: DB, asOf?: string) {
  const date = asOf ?? "9999-12-31";
  const accounts = db.prepare("SELECT * FROM accounts WHERE is_active = 1 ORDER BY type, key").all() as AccountRow[];
  return accounts.map((a) => {
    let balance: number | null = null;
    let as_of: string | null = null;
    let source: string | null = null;
    if (a.type === "mortgage") {
      const t = db.prepare("SELECT SUM(principal_cents) AS p FROM mortgage_tranches WHERE account_id = ? AND is_active = 1").get(a.id) as { p: number | null };
      if (t.p != null) {
        balance = -t.p / 100;
        source = "tranches";
      }
    }
    if (balance == null && (a.type === "investment" || a.type === "pillar3a")) {
      const h = db
        .prepare(
          `SELECT date, SUM(market_value_cents) AS v FROM holdings WHERE account_id = ? AND date = (SELECT MAX(date) FROM holdings WHERE account_id = ? AND date <= ?)`,
        )
        .get(a.id, a.id, date) as { date: string | null; v: number | null };
      if (h.v != null) {
        balance = h.v / 100;
        as_of = h.date;
        source = "holdings";
      }
    }
    if (balance == null) {
      const s = db
        .prepare("SELECT date, balance_cents, source FROM balance_snapshots WHERE account_id = ? AND date <= ? ORDER BY date DESC, CASE source WHEN 'manual' THEN 0 ELSE 1 END LIMIT 1")
        .get(a.id, date) as { date: string; balance_cents: number; source: string } | undefined;
      if (s) {
        balance = s.balance_cents / 100;
        as_of = s.date;
        source = s.source;
      }
    }
    return { account: a.key, name: a.name, type: a.type, currency: a.currency, balance, as_of, source };
  });
}

export function netWorth(db: DB, asOf?: string) {
  const balances = latestBalances(db, asOf);
  const sum = (types: string[]) =>
    Math.round(balances.filter((b) => types.includes(b.type) && b.balance != null).reduce((s, b) => s + b.balance! * 100, 0)) / 100;
  const liquid = sum(["checking", "savings", "cash"]);
  const invested = sum(["investment", "pillar3a"]);
  const creditCards = sum(["credit_card"]);
  const mortgages = sum(["mortgage"]);
  const other = sum(["other"]);
  return {
    as_of: asOf ?? "latest",
    liquid,
    invested,
    credit_cards: creditCards,
    mortgages,
    other,
    net_worth: Math.round((liquid + invested + creditCards + mortgages + other) * 100) / 100,
    note: other
      ? "Includes 'other' accounts (e.g. property value as recorded manually); mortgages are liabilities."
      : "Property value not recorded; add an 'other' account with record_balance to include it. Mortgages are liabilities.",
    accounts: balances,
  };
}

export function balanceHistory(db: DB, accountKey: string | undefined, from: string, to: string) {
  const a = resolveAccount(db, accountKey);
  const rows = db
    .prepare(
      `SELECT s.date, s.balance_cents FROM balance_snapshots s
       WHERE s.account_id = ? AND s.date BETWEEN ? AND ?
         AND s.id = (SELECT s2.id FROM balance_snapshots s2 WHERE s2.account_id = s.account_id AND s2.date = s.date
                     ORDER BY CASE s2.source WHEN 'manual' THEN 0 ELSE 1 END LIMIT 1)
       ORDER BY s.date`,
    )
    .all(a.id, from, to) as Array<{ date: string; balance_cents: number }>;
  return { account: a.key, points: rows.map((r) => ({ date: r.date, balance: r.balance_cents / 100 })) };
}

// ---------------------------------------------------------------- investments

export function portfolio(db: DB, accountKey?: string) {
  const accounts = (accountKey
    ? [resolveAccount(db, accountKey)]
    : (db.prepare("SELECT * FROM accounts WHERE type IN ('investment','pillar3a') AND is_active = 1").all() as AccountRow[]));
  return accounts.map((a) => {
    const last = db.prepare("SELECT MAX(date) AS d FROM holdings WHERE account_id = ?").get(a.id) as { d: string | null };
    const positions = last.d
      ? (db.prepare("SELECT * FROM holdings WHERE account_id = ? AND date = ? ORDER BY market_value_cents DESC").all(a.id, last.d) as Array<Record<string, any>>)
      : [];
    const total = positions.reduce((s, p) => s + p.market_value_cents, 0);
    const cost = positions.every((p) => p.cost_basis_cents != null) ? positions.reduce((s, p) => s + p.cost_basis_cents, 0) : null;
    const byClass: Record<string, number> = {};
    for (const p of positions) byClass[p.asset_class ?? "other"] = (byClass[p.asset_class ?? "other"] ?? 0) + p.market_value_cents;
    const flows = db
      .prepare(
        `SELECT kind, SUM(amount_cents) AS c FROM trades WHERE account_id = ? AND date >= date('now','-1 year') GROUP BY kind`,
      )
      .all(a.id) as Array<{ kind: string; c: number }>;
    return {
      account: a.key,
      name: a.name,
      type: a.type,
      as_of: last.d,
      market_value: total / 100,
      cost_basis: cost == null ? null : cost / 100,
      unrealised_gain: cost == null ? null : (total - cost) / 100,
      allocation: Object.fromEntries(Object.entries(byClass).map(([k, v]) => [k, { value: v / 100, pct: total ? Math.round((v / total) * 1000) / 10 : 0 }])),
      positions: positions.map((p) => ({
        isin: p.isin,
        symbol: p.symbol,
        name: p.name,
        asset_class: p.asset_class,
        quantity: p.quantity,
        price: p.price,
        currency: p.currency,
        market_value: p.market_value_cents / 100,
        cost_basis: p.cost_basis_cents == null ? null : p.cost_basis_cents / 100,
      })),
      last_12_months: Object.fromEntries(flows.map((f) => [f.kind, f.c / 100])),
    };
  });
}

// ---------------------------------------------------------------- mortgage

export function mortgageOverview(db: DB, accountKey?: string) {
  const where = accountKey ? "AND m.account_id = ?" : "";
  const params = accountKey ? [resolveAccount(db, accountKey).id] : [];
  const tranches = db
    .prepare(
      `SELECT m.*, a.key AS account FROM mortgage_tranches m JOIN accounts a ON a.id = m.account_id
       WHERE m.is_active = 1 ${where} ORDER BY m.maturity_date IS NULL, m.maturity_date`,
    )
    .all(...params) as Array<Record<string, any>>;
  const today = new Date().toISOString().slice(0, 10);
  const total = tranches.reduce((s, t) => s + t.principal_cents, 0);
  const annualInterest = tranches.reduce((s, t) => s + (t.principal_cents * t.rate_pct) / 100, 0);
  const amort = tranches.reduce((s, t) => s + (t.amortization_cents_per_year ?? 0), 0);

  const paidStmt = db.prepare(
    `SELECT c.kind, -SUM(t.amount_cents) AS c FROM transactions t JOIN categories c ON c.id = t.category_id
     WHERE c.kind IN ('mortgage_interest','mortgage_amortization') AND t.booking_date >= date('now','-1 year')
       AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL} GROUP BY c.kind`,
  );
  const paid = Object.fromEntries((paidStmt.all() as Array<{ kind: string; c: number }>).map((r) => [r.kind, r.c / 100]));

  return {
    total_principal: total / 100,
    weighted_rate_pct: total ? Math.round((annualInterest / total) * 10000) / 100 : null,
    expected_annual_interest: Math.round(annualInterest) / 100,
    expected_monthly_interest: Math.round(annualInterest / 12) / 100,
    annual_amortization: amort / 100,
    paid_last_12_months: { interest: paid.mortgage_interest ?? 0, amortization: paid.mortgage_amortization ?? 0 },
    tranches: tranches.map((t) => {
      const daysLeft = t.maturity_date ? Math.round((Date.parse(t.maturity_date) - Date.parse(today)) / 86400000) : null;
      return {
        id: t.id,
        account: t.account,
        name: t.name,
        product: t.product,
        property: t.property,
        principal: t.principal_cents / 100,
        rate_pct: t.rate_pct,
        margin_pct: t.margin_pct,
        start_date: t.start_date,
        maturity_date: t.maturity_date,
        days_to_maturity: daysLeft,
        renewal_window: daysLeft != null && daysLeft <= 365 ? "within 12 months — start comparing offers" : undefined,
        annual_interest: Math.round((t.principal_cents * t.rate_pct) / 100) / 100,
        interest_interval: t.interest_interval,
        amortization: t.amortization,
        amortization_per_year: t.amortization_cents_per_year == null ? null : t.amortization_cents_per_year / 100,
        notes: t.notes,
      };
    }),
  };
}

// ---------------------------------------------------------------- transfer matching

/**
 * Pair debits and credits of the same amount between two of the user's own
 * accounts within `days` days and mark both as 'Umbuchung'. Only touches rows
 * without a category, in the "unknown recipient" bucket, or already marked as
 * transfer on the other side, so real spending is never reclassified.
 */
/**
 * Pair debits and credits of equal amount between two own accounts and mark both as 'Umbuchung'.
 * Window: ±`days` days, or ±`cardDays` when one side is a credit card account (the bank debits the bill
 * a few days after the statement date, while the card statement books the payment on the statement date).
 * Rows auto-categorised as 'Kreditkarte (Abrechnung)' count as open: once the card account itself is
 * imported, the bill payment is a transfer and the card bookings carry the real spending.
 */
export function matchTransfers(db: DB, days = 3, cardDays = 10) {
  const umb = db.prepare("SELECT id FROM categories WHERE name = 'Umbuchung'").get() as { id: number } | undefined;
  if (!umb) return { matched: 0 };
  const openIds = (
    db.prepare("SELECT id FROM categories WHERE name IN ('Unbekannt (Export ohne Empfänger)', 'Kreditkarte (Abrechnung)')").all() as Array<{ id: number }>
  ).map((r) => r.id);
  const open = `(t.category_id IS NULL OR t.category_id IN (${[umb.id, ...openIds].join(",")}))`;
  // on card accounts only the bill payment is a transfer; purchases that happen to match a credit elsewhere are not
  const cardOnlyPayments = "(a.type <> 'credit_card' OR t.tx_type = 'transfer')";
  const debits = db
    .prepare(
      `SELECT t.id, t.account_id, t.amount_cents, t.booking_date, t.category_id, a.type FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.amount_cents < 0 AND ${open} AND ${cardOnlyPayments} AND (t.note IS NULL OR t.note NOT LIKE 'transfer:%')
       ORDER BY t.booking_date`,
    )
    .all() as Array<{ id: number; account_id: number; amount_cents: number; booking_date: string; category_id: number | null; type: string }>;
  const findCredit = db.prepare(
    `SELECT t.id, t.category_id FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.amount_cents = @amount AND t.account_id <> @account AND ${open} AND ${cardOnlyPayments}
       AND ABS(julianday(t.booking_date) - julianday(@date)) <= CASE WHEN a.type = 'credit_card' OR @type = 'credit_card' THEN @cardDays ELSE @days END
       AND (t.note IS NULL OR t.note NOT LIKE 'transfer:%')
     ORDER BY ABS(julianday(t.booking_date) - julianday(@date)), t.id LIMIT 1`,
  );
  const mark = db.prepare(
    "UPDATE transactions SET category_id = ?, category_source = 'transfer', note = COALESCE(note, 'transfer:' || ?) WHERE id = ? AND COALESCE(category_source,'') NOT IN ('claude','manual')",
  );
  let matched = 0;
  db.transaction(() => {
    for (const d of debits) {
      const c = findCredit.get({ amount: -d.amount_cents, account: d.account_id, date: d.booking_date, type: d.type, days, cardDays }) as
        | { id: number; category_id: number | null }
        | undefined;
      if (!c) continue;
      // a debit already categorised as Umbuchung by a rule only needs pairing if the credit side is open
      if (d.category_id === umb.id && c.category_id === umb.id) continue;
      mark.run(umb.id, c.id, d.id);
      mark.run(umb.id, d.id, c.id);
      matched++;
    }
  })();
  return { matched };
}

// ---------------------------------------------------------------- undo imports

/**
 * Remove everything an import wrote: its transactions (incl. transfer pairing on
 * the counterpart), holdings snapshot, the import record and the uploaded file
 * entry, then rebuild the account's end-of-day balances from what remains.
 */
export function deleteImport(db: DB, importId: number) {
  const imp = db.prepare("SELECT id, account_id, source, filename FROM imports WHERE id = ?").get(importId) as
    | { id: number; account_id: number; source: string; filename: string | null }
    | undefined;
  if (!imp) throw new Error(`No import #${importId}`);
  let tx = 0;
  let holdings = 0;
  db.transaction(() => {
    const ids = (db.prepare("SELECT id FROM transactions WHERE import_id = ?").all(importId) as Array<{ id: number }>).map((r) => r.id);
    // undo transfer pairing on counterparts in other imports
    const unpair = db.prepare(
      "UPDATE transactions SET category_id = NULL, category_source = NULL, note = NULL WHERE note = 'transfer:' || ? AND category_source = 'transfer'",
    );
    for (const id of ids) unpair.run(id);
    db.prepare("UPDATE trades SET transaction_id = NULL WHERE transaction_id IN (SELECT id FROM transactions WHERE import_id = ?)").run(importId);
    // statement snapshots (credit card bills) are keyed by the statement date carried in bank_ref "viseca:<acct>:<date>:<n>"
    const refs = db.prepare("SELECT bank_ref FROM transactions WHERE import_id = ? AND bank_ref LIKE 'viseca:%'").all(importId) as Array<{ bank_ref: string }>;
    const stmtDates = new Set(refs.map((r) => r.bank_ref.match(/:(\d{4}-\d{2}-\d{2}):\d+$/)?.[1]).filter(Boolean) as string[]);
    for (const d of stmtDates) db.prepare("DELETE FROM balance_snapshots WHERE account_id = ? AND date = ? AND source = 'statement'").run(imp.account_id, d);
    tx = db.prepare("DELETE FROM transactions WHERE import_id = ?").run(importId).changes;
    if (imp.source === "lukb-positionen") {
      const day = db.prepare("SELECT substr(imported_at,1,10) d FROM imports WHERE id = ?").get(importId) as { d: string };
      holdings = db.prepare("DELETE FROM holdings WHERE account_id = ? AND date = ?").run(imp.account_id, day.d).changes;
      db.prepare("DELETE FROM balance_snapshots WHERE account_id = ? AND date = ? AND source = 'holdings'").run(imp.account_id, day.d);
    }
    db.prepare("DELETE FROM inbox_files WHERE message LIKE ?").run(`import #${importId}:%`);
    db.prepare("DELETE FROM imports WHERE id = ?").run(importId);
    // rebuild csv balance snapshots for the account from remaining bookings
    db.prepare("DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'csv'").run(imp.account_id);
    db.prepare(
      `INSERT INTO balance_snapshots (account_id, date, balance_cents, source)
       SELECT t.account_id, t.booking_date, t.balance_cents, 'csv' FROM transactions t
       WHERE t.account_id = ? AND t.balance_cents IS NOT NULL
         AND t.id = (SELECT MAX(x.id) FROM transactions x WHERE x.account_id = t.account_id AND x.booking_date = t.booking_date AND x.balance_cents IS NOT NULL)`,
    ).run(imp.account_id);
  })();
  return { import_id: importId, filename: imp.filename, transactions_deleted: tx, holdings_deleted: holdings };
}
