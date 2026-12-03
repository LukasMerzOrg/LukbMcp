import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { importStatement } from "../src/importer.js";
import { lukbPositions } from "../src/parsers/lukb-positions.js";
import { netWorth, portfolio, summary } from "../src/services.js";

const positions = fs.readFileSync(new URL("./fixtures/lukb-positions.csv", import.meta.url), "utf8");
const statement = fs.readFileSync(new URL("./fixtures/lukb-sample.csv", import.meta.url), "utf8");

describe("LUKB Positionen parser", () => {
  it("detects and parses fund + cash positions", () => {
    expect(lukbPositions.detect(positions)).toBe(true);
    const r = lukbPositions.parse(positions);
    expect(r.holdings).toHaveLength(2);
    const fund = r.holdings!.find((h) => h.assetClass === "fund")!;
    expect(fund).toMatchObject({ isin: "CH0000000001", quantity: 40.5, price: 250, marketValueCents: 1012500, costBasisCents: 810000 });
    const cash = r.holdings!.find((h) => h.assetClass === "cash")!;
    expect(cash.marketValueCents).toBe(-1050);
  });

  it("imports into an investment account and feeds portfolio / net worth", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (key,name,type) VALUES ('depot','Depot','investment'), ('privat','Privat','checking')").run();
    const rep = importStatement(db, { accountId: 1, text: positions, via: "upload" });
    expect(rep.holdings).toMatchObject({ positions: 2, marketValue: 10114.5 });
    expect(portfolio(db, "depot")[0].unrealised_gain).toBe(2025);
    expect(netWorth(db).invested).toBe(10114.5);
    // refused on a checking account
    expect(() => importStatement(db, { accountId: 2, text: positions, via: "upload" })).toThrow(/investment or pillar3a/);
  });
});

describe("cashflow scope", () => {
  it("ignores bookings on investment accounts in summaries", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (key,name,type) VALUES ('privat','Privat','checking'), ('sparplan','Sparplan','investment')").run();
    importStatement(db, { accountId: 1, text: statement, via: "mcp" });
    const before = summary(db, { from: "2026-10-01", to: "2026-10-31", groupBy: "category" }).totals.spending;
    importStatement(db, { accountId: 2, text: statement, via: "mcp" });
    const after = summary(db, { from: "2026-10-01", to: "2026-10-31", groupBy: "category" }).totals.spending;
    expect(after).toBe(before);
    // explicit account filter still works
    expect(summary(db, { from: "2026-10-01", to: "2026-10-31", groupBy: "category", account: "sparplan" }).totals.spending).toBe(before);
  });
});

describe("transfer matching", () => {
  it("pairs same-amount bookings between own accounts", async () => {
    const { matchTransfers } = await import("../src/services.js");
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (key,name,type) VALUES ('a','A','checking'), ('b','B','savings')").run();
    const ins = db.prepare("INSERT INTO transactions (account_id, dedupe_key, booking_date, amount_cents, description, payee) VALUES (?,?,?,?,?,?)");
    ins.run(1, "1", "2024-01-10", -300000, "Vergütung / 1", null);
    ins.run(2, "2", "2024-01-11", 300000, "Gutschrift / 2", null);
    ins.run(1, "3", "2024-01-10", -4500, "Vergütung / 3", null); // no counterpart
    expect(matchTransfers(db).matched).toBe(1);
    const cats = db.prepare("SELECT t.dedupe_key k, c.name FROM transactions t LEFT JOIN categories c ON c.id = t.category_id ORDER BY k").all() as Array<{ k: string; name: string | null }>;
    expect(cats).toEqual([{ k: "1", name: "Umbuchung" }, { k: "2", name: "Umbuchung" }, { k: "3", name: null }]);
    expect(matchTransfers(db).matched).toBe(0); // idempotent
  });
});

describe("delete import", () => {
  it("removes an import completely and allows re-import", async () => {
    const { deleteImport } = await import("../src/services.js");
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (key,name,type) VALUES ('a','A','checking'), ('b','B','checking')").run();
    const r1 = importStatement(db, { accountId: 1, text: statement, via: "upload" });
    expect(deleteImport(db, r1.importId!).transactions_deleted).toBe(12);
    expect((db.prepare("SELECT COUNT(*) n FROM balance_snapshots WHERE account_id = 1").get() as { n: number }).n).toBe(0);
    const r2 = importStatement(db, { accountId: 2, text: statement, via: "upload" });
    expect(r2.rowsNew).toBe(12);
  });
});

describe("rules with set_payee", () => {
  it("still match after the display payee was renamed", async () => {
    const { applyRules } = await import("../src/rules.js");
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (key,name,type) VALUES ('privat','Privat','checking')").run();
    const cat = db.prepare("SELECT id FROM categories WHERE name = 'Diverses'").get() as { id: number };
    db.prepare("INSERT INTO rules (field, match, pattern, direction, category_id, set_payee, priority) VALUES ('payee','regex','^Post (CH|ONLINE)','any',?,'Post',10)").run(cat.id);
    importStatement(db, {
      accountId: 1,
      via: "mcp",
      text: 'Buchung;Valuta;Buchungstext;Detail;Belastung;Gutschrift;Saldo (CHF)\n01.11.26;01.11.26;"TWINT Belastung / 3000000099 POST ONLINE, ZOLLIKOFEN 01.11.26 / 08:00:00";;2.20;;97.80\n',
    });
    const row = () => db.prepare("SELECT payee, payee_raw, category_id FROM transactions").get() as { payee: string; payee_raw: string; category_id: number };
    expect(row()).toMatchObject({ payee: "Post", payee_raw: "POST ONLINE", category_id: cat.id });
    applyRules(db, { scope: "rule" });
    expect(row().category_id).toBe(cat.id);
  });
});
