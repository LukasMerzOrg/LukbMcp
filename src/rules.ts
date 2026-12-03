import type { DB } from "./db.js";

export interface RuleRow {
  id: number;
  name: string | null;
  field: "payee" | "description" | "raw_type" | "card_last4";
  match: "contains" | "equals" | "regex" | "starts_with";
  pattern: string;
  direction: "any" | "debit" | "credit";
  min_cents: number | null;
  max_cents: number | null;
  account_id: number | null;
  category_id: number;
  set_payee: string | null;
  priority: number;
}

export interface TxLike {
  id?: number;
  account_id: number;
  amount_cents: number;
  payee: string | null;
  payee_raw?: string | null;
  description: string;
  raw_type: string | null;
  card_last4: string | null;
}

type Matcher = (tx: TxLike) => boolean;

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

export function compileRule(r: RuleRow): Matcher {
  const pat = r.match === "regex" ? new RegExp(r.pattern, "i") : fold(r.pattern);
  return (tx) => {
    if (r.account_id != null && r.account_id !== tx.account_id) return false;
    if (r.direction === "debit" && tx.amount_cents >= 0) return false;
    if (r.direction === "credit" && tx.amount_cents <= 0) return false;
    const abs = Math.abs(tx.amount_cents);
    if (r.min_cents != null && abs < r.min_cents) return false;
    if (r.max_cents != null && abs > r.max_cents) return false;
    // payee rules look at the bank's original payee and the (possibly renamed) display payee
    const values =
      r.field === "payee"
        ? Array.from(new Set([tx.payee_raw ?? tx.payee ?? "", tx.payee ?? ""]))
        : [r.field === "description" ? tx.description : r.field === "raw_type" ? (tx.raw_type ?? "") : (tx.card_last4 ?? "")];
    return values.some((raw) => {
      if (pat instanceof RegExp) return pat.test(raw);
      const v = fold(raw);
      switch (r.match) {
        case "equals":
          return v === pat;
        case "starts_with":
          return v.startsWith(pat);
        default:
          return v.includes(pat);
      }
    });
  };
}

export class RuleEngine {
  private compiled: Array<{ rule: RuleRow; test: Matcher }>;
  constructor(db: DB) {
    const rules = db.prepare("SELECT * FROM rules ORDER BY priority ASC, id DESC").all() as RuleRow[];
    this.compiled = [];
    for (const rule of rules) {
      try {
        this.compiled.push({ rule, test: compileRule(rule) });
      } catch {
        /* invalid regex — ignored, surfaced via list_rules */
      }
    }
  }
  /** First matching rule wins (lowest priority number, then newest). */
  match(tx: TxLike): RuleRow | undefined {
    return this.compiled.find((c) => c.test(tx))?.rule;
  }
}

/**
 * Apply rules to transactions.
 * scope "uncategorized": only rows without category (default)
 * scope "rule": rows without category or categorised by a rule (re-evaluate after rule changes)
 * Manual / Claude categorisations are never overwritten.
 */
export function applyRules(db: DB, opts: { scope?: "uncategorized" | "rule"; ids?: number[] } = {}) {
  const engine = new RuleEngine(db);
  const scope = opts.scope ?? "uncategorized";
  let where = scope === "rule" ? "(category_id IS NULL OR category_source = 'rule')" : "category_id IS NULL";
  const params: unknown[] = [];
  if (opts.ids?.length) {
    where += ` AND id IN (${opts.ids.map(() => "?").join(",")})`;
    params.push(...opts.ids);
  }
  const rows = db.prepare(`SELECT id, account_id, amount_cents, payee, payee_raw, description, raw_type, card_last4, category_id, rule_id FROM transactions WHERE ${where}`).all(...params) as Array<TxLike & { id: number; category_id: number | null; rule_id: number | null }>;
  const upd = db.prepare(
    "UPDATE transactions SET category_id = ?, category_source = 'rule', rule_id = ?, payee = COALESCE(?, payee), suggested_category_id = NULL, suggestion_source = NULL, suggestion_confidence = NULL WHERE id = ?",
  );
  const clear = db.prepare("UPDATE transactions SET category_id = NULL, category_source = NULL, rule_id = NULL WHERE id = ?");
  const hit = db.prepare("UPDATE rules SET hits = hits + 1 WHERE id = ?");
  let matched = 0;
  db.transaction(() => {
    for (const tx of rows) {
      const r = engine.match(tx);
      if (r) {
        if (tx.rule_id !== r.id || tx.category_id !== r.category_id) {
          upd.run(r.category_id, r.id, r.set_payee, tx.id);
          hit.run(r.id);
        }
        matched++;
      } else if (tx.category_id != null) {
        clear.run(tx.id);
      }
    }
  })();
  return { evaluated: rows.length, matched, unmatched: rows.length - matched };
}
