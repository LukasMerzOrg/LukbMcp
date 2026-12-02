import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DB } from "./db.js";
import { CASHFLOW_ACCOUNT_SQL, listTransactions, mortgageOverview, netWorth, summary } from "./services.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [process.env.WIDGETS_DIR, path.join(here, "widgets"), path.resolve(here, "../dist/widgets")].filter(Boolean) as string[];

const cache = new Map<string, string>();

export function widgetHtml(name: "dashboard" | "review"): string {
  const hit = cache.get(name);
  if (hit && process.env.NODE_ENV === "production") return hit;
  const dir = candidates.find((d) => fs.existsSync(path.join(d, `${name}.js`)));
  if (!dir) throw new Error(`Widget bundle ${name}.js not found — run "npm run build:widgets"`);
  const js = fs.readFileSync(path.join(dir, `${name}.js`), "utf8").replace(/<\/script/gi, "<\\/script");
  const css = fs.existsSync(path.join(dir, "widgets.css")) ? fs.readFileSync(path.join(dir, "widgets.css"), "utf8") : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style></head><body><div id="app"><p class="muted">Loading…</p></div><script>${js}</script></body></html>`;
  cache.set(name, html);
  return html;
}

function addMonths(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}

export function dashboardData(db: DB, months: number) {
  const now = new Date();
  const curStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const from = addMonths(curStart, -(months - 1));
  const today = now.toISOString().slice(0, 10);

  const monthly = db
    .prepare(
      `SELECT substr(t.booking_date,1,7) AS month,
         SUM(CASE WHEN c.kind = 'income' OR (c.kind IS NULL AND t.amount_cents > 0) THEN t.amount_cents ELSE 0 END) AS income,
         -SUM(CASE WHEN c.kind IN ('expense','mortgage_interest') OR (c.kind IS NULL AND t.amount_cents < 0) THEN t.amount_cents ELSE 0 END) AS spending,
         -SUM(CASE WHEN c.kind IN ('investment','mortgage_amortization') THEN t.amount_cents ELSE 0 END) AS saved
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
       WHERE t.booking_date BETWEEN ? AND ? AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL} GROUP BY month ORDER BY month`,
    )
    .all(from, today) as Array<{ month: string; income: number; spending: number; saved: number }>;

  const byParentMonth = db
    .prepare(
      `SELECT substr(t.booking_date,1,7) AS month, COALESCE(c.parent, c.name, '(unkategorisiert)') AS grp, -SUM(t.amount_cents) AS spent
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
       WHERE t.booking_date BETWEEN ? AND ? AND t.amount_cents < 0 AND COALESCE(c.kind,'expense') IN ('expense','mortgage_interest')
         AND t.account_id IN ${CASHFLOW_ACCOUNT_SQL}
       GROUP BY month, grp`,
    )
    .all(from, today) as Array<{ month: string; grp: string; spent: number }>;

  const budgets = db
    .prepare(
      `SELECT c.name, c.budget_monthly_cents AS budget, COALESCE(-SUM(t.amount_cents),0) AS spent
       FROM categories c LEFT JOIN transactions t ON t.category_id = c.id AND t.booking_date >= ?
       WHERE c.budget_monthly_cents IS NOT NULL GROUP BY c.id ORDER BY c.name`,
    )
    .all(curStart) as Array<{ name: string; budget: number; spent: number }>;

  const current = summary(db, { from: curStart, to: today, groupBy: "parent" });
  const prevEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
  const prev = summary(db, { from: addMonths(curStart, -1), to: prevEnd, groupBy: "parent" });

  const lastImport = db.prepare("SELECT MAX(booking_date) AS d FROM transactions").get() as { d: string | null };

  return {
    generated_at: new Date().toISOString(),
    range: { from, to: today, months },
    last_booking: lastImport.d,
    monthly: monthly.map((m) => ({ month: m.month, income: m.income / 100, spending: m.spending / 100, saved: m.saved / 100 })),
    spending_by_group: byParentMonth.map((r) => ({ month: r.month, group: r.grp, spent: r.spent / 100 })),
    budgets: budgets.map((b) => ({ category: b.name, budget: b.budget / 100, spent: b.spent / 100 })),
    current,
    previous_month: prev,
    net_worth: netWorth(db),
    mortgage: mortgageOverview(db),
  };
}

export function reviewData(db: DB, limit: number) {
  return {
    transactions: listTransactions(db, { uncategorized: true, limit }),
    categories: (db.prepare("SELECT name, kind FROM categories ORDER BY kind, name").all() as Array<{ name: string; kind: string }>),
  };
}
