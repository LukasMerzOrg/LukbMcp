import crypto from "node:crypto";
import type { DB } from "./db.js";
import { detectParser, parsers } from "./parsers/index.js";
import { normalisePayee } from "./parsers/lukb.js";
import { applyRules } from "./rules.js";
import { matchTransfers } from "./services.js";

export interface ImportOptions {
  accountId: number;
  text: string;
  filename?: string;
  parser?: string;
  via: "mcp" | "upload";
  dryRun?: boolean;
}

export interface ImportReport {
  importId?: number;
  parser: string;
  account: string;
  rowsTotal: number;
  rowsNew: number;
  rowsDuplicate: number;
  dateRange?: { from: string; to: string };
  balanceCheck?: { ok: boolean; mismatches: number };
  closingBalance?: { date: string; chf: number };
  categorizedByRules: number;
  transfersMatched?: number;
  uncategorized: number;
  newTransactionIds: number[];
  /** Position statements: snapshot written instead of bookings. */
  holdings?: { asOf: string; positions: number; marketValue: number; costBasis: number | null };
  warnings: string[];
}

export function dedupeKey(t: { bookingDate: string; bankRef?: string; amountCents: number; description: string; balanceCents?: number }): string {
  if (t.bankRef) return `ref:${t.bankRef}`;
  const h = crypto.createHash("sha256");
  h.update([t.bookingDate, t.amountCents, t.balanceCents ?? "", t.description].join("|"));
  return `h:${h.digest("hex").slice(0, 24)}`;
}

export function importStatement(db: DB, opts: ImportOptions): ImportReport {
  const account = db.prepare("SELECT id, key, name, type, currency FROM accounts WHERE id = ?").get(opts.accountId) as
    | { id: number; key: string; name: string; type: string; currency: string }
    | undefined;
  if (!account) throw new Error(`Unknown account id ${opts.accountId}`);

  const parser = detectParser(opts.text, opts.parser);
  if (!parser) throw new Error(`Unrecognised file format. Supported: ${parsers.map((p) => p.label).join(", ")}.`);
  const parsed = parser.parse(opts.text);
  if (parsed.holdings) return importHoldings(db, account, parser.id, parsed, opts);
  if (parsed.currency !== account.currency) {
    parsed.warnings.push(`File currency ${parsed.currency} differs from account currency ${account.currency}`);
  }

  const sha = crypto.createHash("sha256").update(opts.text).digest("hex");
  const exists = db.prepare("SELECT 1 FROM transactions WHERE account_id = ? AND dedupe_key = ?");
  const fresh = parsed.transactions.filter((t) => !exists.get(account.id, dedupeKey(t)));

  const dates = parsed.transactions.map((t) => t.bookingDate).sort();
  const base: ImportReport = {
    parser: parser.id,
    account: account.key,
    rowsTotal: parsed.transactions.length,
    rowsNew: fresh.length,
    rowsDuplicate: parsed.transactions.length - fresh.length,
    dateRange: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : undefined,
    balanceCheck: parsed.balanceCheck ? { ok: parsed.balanceCheck.ok, mismatches: parsed.balanceCheck.mismatches.length } : undefined,
    closingBalance: parsed.closingBalance ? { date: parsed.closingBalance.date, chf: parsed.closingBalance.cents / 100 } : undefined,
    categorizedByRules: 0,
    uncategorized: 0,
    newTransactionIds: [],
    warnings: parsed.warnings,
  };
  if (opts.dryRun) return base;

  const ins = db.prepare(`INSERT INTO transactions
    (account_id, import_id, dedupe_key, booking_date, value_date, tx_date, tx_time, amount_cents, currency,
     orig_amount_cents, orig_currency, fx_rate, balance_cents, tx_type, raw_type, bank_ref, payee, payee_raw, payee_norm,
     description, detail, card_last4)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insSnap = db.prepare(
    "INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (?,?,?, 'csv') ON CONFLICT(account_id, date, source) DO UPDATE SET balance_cents = excluded.balance_cents",
  );

  const ids: number[] = [];
  db.transaction(() => {
    const imp = db
      .prepare("INSERT INTO imports (account_id, source, filename, file_sha256, rows_total, rows_new, rows_dup, balance_ok, via) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(account.id, parser.id, opts.filename ?? null, sha, base.rowsTotal, base.rowsNew, base.rowsDuplicate, parsed.balanceCheck ? (parsed.balanceCheck.ok ? 1 : 0) : null, opts.via);
    base.importId = Number(imp.lastInsertRowid);
    // insert oldest first so ids follow chronology
    const chronological = parsed.order === "oldest-first" ? fresh : [...fresh].reverse();
    for (const t of chronological) {
      const r = ins.run(
        account.id, base.importId, dedupeKey(t), t.bookingDate, t.valueDate ?? null, t.txDate ?? null, t.txTime ?? null,
        t.amountCents, t.currency, t.origAmountCents ?? null, t.origCurrency ?? null, t.fxRate ?? null, t.balanceCents ?? null,
        t.txType, t.rawType, t.bankRef ?? null, t.payee ?? null, t.payee ?? null, normalisePayee(t.payee) ?? null, t.description, t.detail ?? null,
        t.cardLast4 ?? null,
      );
      ids.push(Number(r.lastInsertRowid));
    }
    // end-of-day balances (newest row per booking date carries that day's closing balance)
    const seen = new Set<string>();
    for (const t of parsed.transactions) {
      if (t.balanceCents == null || seen.has(t.bookingDate)) continue;
      seen.add(t.bookingDate);
      insSnap.run(account.id, t.bookingDate, t.balanceCents);
    }
    // statements without running balances (credit card bills): one snapshot at the statement date
    if (!seen.size && parsed.closingBalance) {
      db.prepare(
        "INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (?,?,?, 'statement') ON CONFLICT(account_id, date, source) DO UPDATE SET balance_cents = excluded.balance_cents",
      ).run(account.id, parsed.closingBalance.date, parsed.closingBalance.cents);
    }
  })();

  const res = ids.length ? applyRules(db, { ids }) : { matched: 0, unmatched: 0 };
  const transfers = ids.length ? matchTransfers(db).matched : 0;
  base.newTransactionIds = ids;
  base.categorizedByRules = res.matched;
  base.transfersMatched = transfers;
  base.uncategorized = ids.length
    ? (db.prepare(`SELECT COUNT(*) n FROM transactions WHERE category_id IS NULL AND id IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number }).n
    : 0;
  return base;
}

function importHoldings(
  db: DB,
  account: { id: number; key: string; type: string },
  parserId: string,
  parsed: import("./parsers/types.js").ParseResult,
  opts: ImportOptions,
): ImportReport {
  if (!["investment", "pillar3a"].includes(account.type)) {
    throw new Error(`Position statement needs an investment or pillar3a account; "${account.key}" is ${account.type}`);
  }
  const holdings = parsed.holdings ?? [];
  const asOf = parsed.asOf ?? new Date().toISOString().slice(0, 10);
  const total = holdings.reduce((s, h) => s + h.marketValueCents, 0);
  const cost = holdings.every((h) => h.costBasisCents != null) ? holdings.reduce((s, h) => s + (h.costBasisCents ?? 0), 0) : null;
  const report: ImportReport = {
    parser: parserId,
    account: account.key,
    rowsTotal: holdings.length,
    rowsNew: holdings.length,
    rowsDuplicate: 0,
    categorizedByRules: 0,
    uncategorized: 0,
    newTransactionIds: [],
    holdings: { asOf, positions: holdings.length, marketValue: total / 100, costBasis: cost == null ? null : cost / 100 },
    warnings: parsed.warnings,
  };
  if (opts.dryRun) return report;
  db.transaction(() => {
    db.prepare("DELETE FROM holdings WHERE account_id = ? AND date = ?").run(account.id, asOf);
    const ins = db.prepare(
      `INSERT INTO holdings (account_id, date, isin, symbol, name, asset_class, quantity, price, currency, market_value_cents, cost_basis_cents)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const h of holdings)
      ins.run(account.id, asOf, h.isin ?? null, h.symbol ?? null, h.name, h.assetClass, h.quantity, h.price ?? null, h.currency, h.marketValueCents, h.costBasisCents ?? null);
    db.prepare(
      "INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (?,?,?,'holdings') ON CONFLICT(account_id, date, source) DO UPDATE SET balance_cents = excluded.balance_cents",
    ).run(account.id, asOf, total);
    const imp = db
      .prepare("INSERT INTO imports (account_id, source, filename, file_sha256, rows_total, rows_new, rows_dup, balance_ok, via) VALUES (?,?,?,?,?,?,?,NULL,?)")
      .run(account.id, parserId, opts.filename ?? null, crypto.createHash("sha256").update(opts.text).digest("hex"), holdings.length, holdings.length, 0, opts.via);
    report.importId = Number(imp.lastInsertRowid);
  })();
  return report;
}
