import { openDb } from "../../src/db.js";
import { applyRules } from "../../src/rules.js";

/** A synthetic household ledger (no real data): 14 months of salary, fixed costs, groceries, subscriptions, a 3a transfer and one-offs. */
export function syntheticDb(today = "2026-12-03") {
  const db = openDb(":memory:");
  db.prepare(
    `INSERT INTO accounts (key, name, type, iban) VALUES
      ('privat', 'Privatkonto', 'checking', 'CH0000000000000000001'),
      ('karte', 'Kreditkarte', 'credit_card', NULL),
      ('3a', 'Säule 3a', 'pillar3a', 'CH9300762011623852957'),
      ('haus', 'Wohnung', 'other', NULL)`,
  ).run();
  db.prepare("INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (4, '2026-06-30', 80000000, 'manual')").run();
  const cat = (n: string) => (db.prepare("SELECT id FROM categories WHERE name = ?").get(n) as { id: number }).id;
  db.prepare("INSERT OR IGNORE INTO categories (name, kind, parent, one_off) VALUES ('Einnahmen/Schenkungen', 'income', 'Einnahmen', 1)").run();
  const ins = db.prepare(
    `INSERT INTO transactions (account_id, dedupe_key, booking_date, amount_cents, currency, tx_type, raw_type, payee, payee_raw, payee_norm, description, category_id, category_source, balance_cents)
     VALUES (@acct, @key, @date, @cents, 'CHF', @type, @raw, @payee, @payee, lower(@payee), @desc, @cat, 'manual', @bal)`,
  );
  let n = 0;
  let bal = 1_000_000;
  const add = (acct: number, date: string, chf: number, payee: string, category: string | null, desc = payee, type = "card") => {
    bal += Math.round(chf * 100);
    ins.run({ acct, key: `s${n++}`, date, cents: Math.round(chf * 100), type, raw: type, payee, desc, cat: category ? cat(category) : null, bal: acct === 1 ? bal : null });
  };
  const end = new Date(today + "T00:00:00Z");
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1));
    const ym = d.toISOString().slice(0, 7);
    const day = (dd: number) => `${ym}-${String(dd).padStart(2, "0")}`;
    if (`${ym}-01` > today) break;
    if (day(2) <= today) add(1, day(2), -1500, "Musterbank Hypotheken", "Hypothek/Zins", "Hypothekarzins", "payment");
    if (day(3) <= today) add(1, day(3), -450, "Krankenkasse Muster", "Gesundheit/Krankenkasse", "Prämie", "direct_debit");
    if (day(5) <= today) add(2, day(5), -12.95, "PAYPAL *SPOTIFY*P" + (4000 + i), "Abos & Software");
    if (day(8) <= today) add(1, day(8), -95.4, "Coop", "Lebensmittel");
    if (day(15) <= today) add(1, day(15), -310 - i * 3, "Migros", "Lebensmittel");
    if (day(20) <= today) add(2, day(20), -60 - (i % 3) * 20, "Restaurant Linde", "Auswärts essen");
    if (day(24) <= today) add(1, day(24), -500, "Muster Hans", "Umbuchung", "Geldübertrag CH93 0076 2011 6238 5295 7 Muster Hans", "standing_order");
    if (day(25) <= today) add(1, day(25), 7500, "Arbeitgeber AG", "Lohn", "Lohn", "credit");
  }
  add(1, "2026-06-10", 20000, "Tante Anna", "Einnahmen/Schenkungen", "Geschenk", "credit");
  add(2, "2026-07-14", -2400, "Booking.com", "Ferien & Reisen");
  db.prepare("UPDATE transactions SET one_off = 1 WHERE payee = 'Booking.com'").run();
  add(1, "2025-12-01", -120, "Jahresabo Zeitung", "Abos & Software");
  add(1, "2026-12-01", -120, "Jahresabo Zeitung", "Abos & Software");
  db.prepare(
    `INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance_cents, source)
     SELECT account_id, booking_date, balance_cents, 'csv' FROM transactions t
     WHERE account_id = 1 AND id = (SELECT MAX(id) FROM transactions x WHERE x.account_id = 1 AND x.booking_date = t.booking_date)`,
  ).run();
  applyRules(db, { scope: "uncategorized" });
  return db;
}
