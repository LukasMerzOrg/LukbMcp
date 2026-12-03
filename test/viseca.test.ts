import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { importStatement } from "../src/importer.js";
import { visecaStatement } from "../src/parsers/viseca.js";
import { latestBalances } from "../src/services.js";

const bill = fs.readFileSync(new URL("./fixtures/viseca-sample.txt", import.meta.url), "utf8");
const lukb = fs.readFileSync(new URL("./fixtures/lukb-sample.csv", import.meta.url), "utf8");

describe("Viseca statement parser", () => {
  it("parses bookings, FX, credits, fees and reconciles totals", () => {
    expect(visecaStatement.detect(bill)).toBe(true);
    const r = visecaStatement.parse(bill);
    expect(r.balanceCheck?.ok).toBe(true);
    expect(r.closingBalance).toEqual({ date: "2026-10-23", cents: -18020 });
    expect(r.transactions.map((t) => [t.txType, t.amountCents])).toEqual([
      ["transfer", 80000],
      ["card", -1955],
      ["card", -1020],
      ["card", -12000],
      ["refund", 1955],
      ["bank_fee_interest", -5000],
    ]);
    const fx = r.transactions[1];
    expect(fx).toMatchObject({ payee: "BEISPIEL SHOP", rawType: "Bekleidung", origCurrency: "EUR", origAmountCents: 2000, fxRate: 0.96, cardLast4: "1234" });
    expect(r.transactions[2].payee).toBe("PAYPAL *TESTSTREAM");
    expect(r.transactions[2].origCurrency).toBeUndefined();
    expect(r.transactions[0].bankRef).toBe("viseca:9999000011112222:2026-10-23:1");
  });

  it("imports into a card account, snapshots the bill and pairs the payment with the LSV debit", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO accounts (key,name,type) VALUES ('privat','Privat','checking'), ('karte','Mastercard','credit_card')").run();
    importStatement(db, { accountId: 1, text: lukb, via: "mcp" });
    // an unrelated reimbursement with the same amount as a card purchase
    db.prepare(
      "INSERT INTO transactions (account_id, dedupe_key, booking_date, amount_cents, currency, tx_type, raw_type, description) VALUES (1, 'x', '2026-10-16', 12000, 'CHF', 'credit', 'Gutschrift', 'Rückzahlung Garage')",
    ).run();
    const rep = importStatement(db, { accountId: 2, text: bill, via: "mcp" });
    expect(rep.rowsNew).toBe(6);
    expect(rep.transfersMatched).toBeGreaterThanOrEqual(1);
    const card = latestBalances(db).find((a) => a.account === "karte");
    expect(card?.balance).toBe(-180.2);
    const lsv = db.prepare("SELECT c.name FROM transactions t JOIN categories c ON c.id = t.category_id WHERE t.account_id = 1 AND t.amount_cents = -80000").get() as { name: string };
    expect(lsv.name).toBe("Umbuchung");
    // card purchases never pair with unrelated credits of the same amount (e.g. a reimbursement)
    const garage = db.prepare("SELECT category_source FROM transactions WHERE account_id = 2 AND amount_cents = -12000").get() as { category_source: string | null };
    expect(garage.category_source).not.toBe("transfer");
    // ids follow chronology, re-import is a no-op
    const ids = db.prepare("SELECT booking_date FROM transactions WHERE account_id = 2 ORDER BY id").all() as Array<{ booking_date: string }>;
    expect(ids.map((r) => r.booking_date)).toEqual([...ids.map((r) => r.booking_date)].sort());
    expect(importStatement(db, { accountId: 2, text: bill, via: "mcp" }).rowsNew).toBe(0);
  });
});
