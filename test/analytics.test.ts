import { describe, expect, it } from "vitest";
import { categoriesFor, categoryDetail, dashboard, dataFreshness, forecastNetWorth, investedRows, monthlySeries, netWorthHistory, recurringPayments, suggestBudgets } from "../src/analytics.js";
import { syntheticDb } from "./helpers/synthetic.js";

const today = "2026-12-03";

describe("dashboard analytics", () => {
  const db = syntheticDb(today);

  it("splits months into regular income, fixed/variable spending and one-offs", () => {
    const jun = monthlySeries(db, "2026-06-01", "2026-06-30")[0];
    expect(jun.income).toBe(7500);
    expect(jun.income_one_off).toBe(20000); // gift category is one-off by default
    expect(jun.fixed).toBeCloseTo(1500 + 450 + 12.95, 2);
    const jul = monthlySeries(db, "2026-07-01", "2026-07-31")[0];
    expect(jul.one_off).toBe(2400); // per-booking override on the trip
    expect(jul.variable).toBeLessThan(600); // the trip is not part of regular spending
    expect(jul.savings_rate).toBeGreaterThan(50);
  });

  it("counts transfers into a 3a account as invested via the IBAN in the booking text", () => {
    const rows = investedRows(db, "2026-01-01", "2026-12-31");
    expect(rows.length).toBe(11);
    expect(rows.every((r) => r.to === "3a" && r.cents === 50000)).toBe(true);
  });

  it("builds KPIs on the last complete month and the rolling 12 months", () => {
    const d = dashboard(db, 12, today);
    expect(d.kpis.last_month.month).toBe("2026-11");
    expect(d.kpis.current_month.salary_pending).toBe(true);
    expect(d.kpis.rolling_12m.months).toBe(12);
    expect(d.kpis.rolling_12m.avg.invested).toBe(500);
    expect(d.kpis.rolling_12m.savings_rate).toBeGreaterThan(60);
    expect(d.monthly).toHaveLength(12);
    expect(d.net_worth_history.at(-1)!.property).toBe(800000);
    expect(d.net_worth_history[0].estimated).toBe(true); // property value carried backwards
  });

  it("adds year-to-date totals and the net worth change since 1 January", () => {
    const d = dashboard(db, 12, today);
    const ytd = monthlySeries(db, "2026-01-01", today);
    expect(d.kpis.ytd.months).toBe(12);
    expect(d.kpis.ytd.income).toBeCloseTo(ytd.reduce((s, r) => s + r.income, 0), 2);
    expect(d.kpis.ytd.income_one_off).toBe(20000);
    expect(d.kpis.net_worth.change_ytd).not.toBeNull();
  });

  it("drills down into a category group", () => {
    const v = categoriesFor(db, "2026-11", today);
    const food = v.groups.find((g) => g.group === "Lebensmittel")!;
    expect(food.spent).toBeCloseTo(95.4 + 313, 2);
    const det = categoryDetail(db, "Lebensmittel", "2026-01-01", "2026-11-30");
    expect(det.monthly).toHaveLength(11);
    expect(det.payees.map((p) => p.payee)).toEqual(["Migros", "Coop"]);
    expect(det.transactions[0].date).toBe("2026-11-15");
  });

  it("detects monthly and yearly recurring payments despite changing reference numbers", () => {
    const r = recurringPayments(db, today);
    const spotify = r.items.find((i) => i.payee.includes("SPOTIFY"))!;
    expect(spotify).toMatchObject({ interval: "monatlich", amount: 12.95, active: true });
    expect(r.items.find((i) => i.payee === "Jahresabo Zeitung")?.interval).toBe("jährlich");
    expect(r.items.find((i) => i.payee === "Restaurant Linde")).toBeUndefined(); // amount varies too much
  });

  it("suggests budgets from the median and flags stale accounts", () => {
    const b = suggestBudgets(db, today);
    expect(b.find((x) => x.category === "Lebensmittel")?.suggested).toBe(430);
    const f = dataFreshness(db, today);
    expect(f.find((x) => x.account === "3a")?.status).toBe("missing");
    expect(f.find((x) => x.account === "privat")?.status).toBe("ok");
    expect(f.find((x) => x.account === "haus")?.status).toBe("manual");
  });
});

describe("net worth history", () => {
  it("carries the first depot market value back instead of the depot's cash balance", () => {
    const db = syntheticDb(today);
    db.prepare("INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (3, '2026-10-01', 100, 'csv'), (3, '2026-12-02', -1409, 'csv')").run();
    db.prepare("INSERT INTO holdings (account_id, date, name, quantity, price, currency, market_value_cents) VALUES (3, '2026-12-02', 'Fonds', 100, 300, 'CHF', 3000000)").run();
    const pts = netWorthHistory(db, "2026-10-01", today).points;
    const start = forecastNetWorth(db, { years: 1, simulations: 100 }, today).start;
    expect(pts.map((p) => p.invested)).toEqual([30000, 30000, 30000]);
    expect(pts[0].estimated).toBe(true);
    // the forecast starts where the history ends: no jump at today
    expect(pts[pts.length - 1].net_worth).toBeCloseTo(start.net_worth, 0);
    // a point does not depend on the range it is asked for in
    expect(netWorthHistory(db, "2026-10-01", "2026-10-31").points[0].net_worth).toBe(pts[0].net_worth);
  });

  it("counts a savings account opened later as its opening balance before, not its first balance", () => {
    const db = syntheticDb(today);
    db.prepare("INSERT INTO accounts (key, name, type) VALUES ('sparen-neu', 'Neues Sparkonto', 'savings')").run();
    const id = (db.prepare("SELECT id FROM accounts WHERE key = 'sparen-neu'").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO transactions (account_id, dedupe_key, booking_date, amount_cents, currency, payee, description, balance_cents) VALUES (?, 'n1', '2026-11-10', 5000000, 'CHF', 'Übertrag', 'Übertrag', 5000000)",
    ).run(id);
    db.prepare("INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (?, '2026-11-10', 5000000, 'csv')").run(id);
    const pts = netWorthHistory(db, "2026-10-01", "2026-11-30").points;
    const without = (p: (typeof pts)[number]) => p.liquid;
    expect(without(pts[1]) - without(pts[0])).toBeGreaterThan(45000); // the 50k appear in November, not in October already
  });
});

describe("net worth forecast", () => {
  const db = syntheticDb(today);
  it("is deterministic, ordered by percentile and grows with positive savings", () => {
    const a = forecastNetWorth(db, { years: 5, simulations: 500 }, today);
    const b = forecastNetWorth(db, { years: 5, simulations: 500 }, today);
    expect(a.years).toEqual(b.years);
    expect(a.years).toHaveLength(6);
    expect(a.basis.months_of_history).toBe(12); // only months with data, first partial month skipped
    for (const y of a.years) expect(y.p10 <= y.p25 && y.p25 <= y.p50 && y.p50 <= y.p75 && y.p75 <= y.p90).toBe(true);
    expect(a.years[5].p50).toBeGreaterThan(a.start.net_worth);
    const pessimistic = forecastNetWorth(db, { years: 5, simulations: 500, savings_per_month: -2000 }, today);
    expect(pessimistic.years[5].p50).toBeLessThan(a.years[5].p50);
    expect(pessimistic.probability_cash_below_zero).toBeGreaterThan(0);
  });
});
