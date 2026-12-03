import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { extractDetails } from "./parsers/lukb.js";

export type DB = Database.Database;

/**
 * Money is stored as integer cents (Rappen) to avoid float drift.
 * Dates are ISO strings (YYYY-MM-DD).
 */
const MIGRATIONS: string[] = [
  /* 1: core schema */ `
  CREATE TABLE accounts (
    id            INTEGER PRIMARY KEY,
    key           TEXT NOT NULL UNIQUE,          -- short handle, e.g. "privat", "hypo-1"
    name          TEXT NOT NULL,
    type          TEXT NOT NULL CHECK (type IN ('checking','savings','credit_card','investment','pillar3a','mortgage','cash','other')),
    institution   TEXT,
    iban          TEXT,
    currency      TEXT NOT NULL DEFAULT 'CHF',
    owner         TEXT,
    is_active     INTEGER NOT NULL DEFAULT 1,
    notes         TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE categories (
    id        INTEGER PRIMARY KEY,
    name      TEXT NOT NULL UNIQUE,              -- "Lebensmittel" or "Wohnen/Nebenkosten"
    kind      TEXT NOT NULL CHECK (kind IN ('expense','income','transfer','investment','mortgage_interest','mortgage_amortization','ignore')),
    parent    TEXT,
    color     TEXT,
    budget_monthly_cents INTEGER
  );

  CREATE TABLE imports (
    id           INTEGER PRIMARY KEY,
    account_id   INTEGER NOT NULL REFERENCES accounts(id),
    source       TEXT NOT NULL,                  -- "lukb-kontoauszug", "manual", ...
    filename     TEXT,
    file_sha256  TEXT,
    rows_total   INTEGER NOT NULL,
    rows_new     INTEGER NOT NULL,
    rows_dup     INTEGER NOT NULL,
    balance_ok   INTEGER,                        -- running balance check passed
    imported_at  TEXT NOT NULL DEFAULT (datetime('now')),
    via          TEXT                            -- "mcp" | "upload"
  );

  CREATE TABLE transactions (
    id              INTEGER PRIMARY KEY,
    account_id      INTEGER NOT NULL REFERENCES accounts(id),
    import_id       INTEGER REFERENCES imports(id),
    dedupe_key      TEXT NOT NULL,
    booking_date    TEXT NOT NULL,
    value_date      TEXT,
    tx_date         TEXT,                        -- actual purchase date (card/TWINT)
    tx_time         TEXT,
    amount_cents    INTEGER NOT NULL,            -- negative = debit
    currency        TEXT NOT NULL DEFAULT 'CHF',
    orig_amount_cents INTEGER,                   -- foreign currency purchases
    orig_currency   TEXT,
    fx_rate         REAL,
    balance_cents   INTEGER,                     -- balance after booking, as reported by bank
    tx_type         TEXT,                        -- normalised: card, card_foreign, twint, twint_p2p, standing_order, direct_debit, payment, credit, transfer, refund, other
    raw_type        TEXT,                        -- bank's own label
    bank_ref        TEXT,
    payee           TEXT,
    payee_norm      TEXT,
    description     TEXT NOT NULL,               -- full bank text
    detail          TEXT,
    card_last4      TEXT,
    category_id     INTEGER REFERENCES categories(id),
    category_source TEXT,                        -- rule | claude | llm | manual
    rule_id         INTEGER REFERENCES rules(id),
    suggested_category_id INTEGER REFERENCES categories(id),
    suggestion_source TEXT,
    suggestion_confidence REAL,
    note            TEXT,
    tags            TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (account_id, dedupe_key)
  );
  CREATE INDEX tx_date_idx ON transactions(booking_date);
  CREATE INDEX tx_cat_idx ON transactions(category_id);
  CREATE INDEX tx_payee_idx ON transactions(payee_norm);

  CREATE TABLE rules (
    id           INTEGER PRIMARY KEY,
    name         TEXT,
    field        TEXT NOT NULL DEFAULT 'payee' CHECK (field IN ('payee','description','raw_type','card_last4')),
    match        TEXT NOT NULL DEFAULT 'contains' CHECK (match IN ('contains','equals','regex','starts_with')),
    pattern      TEXT NOT NULL,
    direction    TEXT NOT NULL DEFAULT 'any' CHECK (direction IN ('any','debit','credit')),
    min_cents    INTEGER,
    max_cents    INTEGER,
    account_id   INTEGER REFERENCES accounts(id),
    category_id  INTEGER NOT NULL REFERENCES categories(id),
    set_payee    TEXT,
    priority     INTEGER NOT NULL DEFAULT 100,   -- lower runs first
    hits         INTEGER NOT NULL DEFAULT 0,
    created_by   TEXT,                           -- seed | claude | llm | manual
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE balance_snapshots (
    id          INTEGER PRIMARY KEY,
    account_id  INTEGER NOT NULL REFERENCES accounts(id),
    date        TEXT NOT NULL,
    balance_cents INTEGER NOT NULL,              -- mortgages are stored negative
    source      TEXT NOT NULL,                   -- csv | manual | holdings
    UNIQUE (account_id, date, source)
  );

  -- Investment depots / 3a: position snapshots
  CREATE TABLE holdings (
    id          INTEGER PRIMARY KEY,
    account_id  INTEGER NOT NULL REFERENCES accounts(id),
    date        TEXT NOT NULL,
    isin        TEXT,
    symbol      TEXT,
    name        TEXT NOT NULL,
    asset_class TEXT,                            -- equity, bond, fund, etf, cash, real_estate, other
    quantity    REAL NOT NULL,
    price       REAL,
    currency    TEXT NOT NULL DEFAULT 'CHF',
    market_value_cents INTEGER NOT NULL,         -- in CHF
    cost_basis_cents   INTEGER,
    UNIQUE (account_id, date, isin, name)
  );

  CREATE TABLE trades (
    id          INTEGER PRIMARY KEY,
    account_id  INTEGER NOT NULL REFERENCES accounts(id),
    date        TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('buy','sell','dividend','interest','fee','tax','deposit','withdrawal','split')),
    isin        TEXT,
    name        TEXT,
    quantity    REAL,
    price       REAL,
    currency    TEXT NOT NULL DEFAULT 'CHF',
    amount_cents INTEGER NOT NULL,               -- CHF, signed from the depot's view
    fees_cents  INTEGER,
    tax_cents   INTEGER,
    note        TEXT,
    transaction_id INTEGER REFERENCES transactions(id)
  );

  -- Mortgages: one row per tranche (Festhypothek, SARON, ...)
  CREATE TABLE mortgage_tranches (
    id            INTEGER PRIMARY KEY,
    account_id    INTEGER NOT NULL REFERENCES accounts(id),
    name          TEXT NOT NULL,
    product       TEXT NOT NULL CHECK (product IN ('fixed','saron','variable','other')),
    principal_cents INTEGER NOT NULL,            -- current outstanding amount (positive)
    rate_pct      REAL NOT NULL,                 -- all-in rate; for SARON = SARON + margin at last fixing
    margin_pct    REAL,                          -- SARON margin
    start_date    TEXT,
    maturity_date TEXT,
    interest_interval TEXT NOT NULL DEFAULT 'quarterly' CHECK (interest_interval IN ('monthly','quarterly','semiannual','annual')),
    amortization  TEXT NOT NULL DEFAULT 'none' CHECK (amortization IN ('none','direct','indirect')),
    amortization_cents_per_year INTEGER,
    pillar3a_account_id INTEGER REFERENCES accounts(id),  -- for indirect amortisation
    property      TEXT,                          -- e.g. "Seetalstrasse", "Ruschein"
    notes         TEXT,
    is_active     INTEGER NOT NULL DEFAULT 1,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Files dropped on the upload page that are not auto-importable
  -- (depot statements, PDFs, unknown bank formats). Claude processes them.
  CREATE TABLE inbox_files (
    id          INTEGER PRIMARY KEY,
    filename    TEXT NOT NULL,
    stored_path TEXT NOT NULL,
    mime        TEXT,
    size        INTEGER NOT NULL,
    sha256      TEXT NOT NULL UNIQUE,
    account_id  INTEGER REFERENCES accounts(id),
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','imported','done','error')),
    message     TEXT,
    uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  /* 2: categories & generic rules learned from real LUKB exports */ `
  INSERT OR IGNORE INTO categories (name, kind) VALUES ('Bargeld', 'expense');
  INSERT OR IGNORE INTO categories (name, kind, parent) VALUES ('Einnahmen/Zinsen', 'income', 'Einnahmen');
  INSERT OR IGNORE INTO categories (name, kind) VALUES ('Unbekannt (Export ohne Empfänger)', 'expense');
  INSERT OR IGNORE INTO categories (name, kind, parent) VALUES ('Hypothek/Darlehen (Kapital)', 'ignore', 'Hypothek');
  INSERT OR IGNORE INTO categories (name, kind) VALUES ('Depot intern', 'ignore');
  INSERT OR IGNORE INTO categories (name, kind, parent) VALUES ('Steuern & Gebühren/Bankspesen', 'expense', 'Steuern & Gebühren');
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'raw_type','regex','^(Geldbezug|Bargeldbezug|Bancomat)','debit', id, 30, 'seed' FROM categories WHERE name = 'Bargeld';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'raw_type','regex','^Einzahlung Bancomat','credit', id, 30, 'seed' FROM categories WHERE name = 'Umbuchung';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'raw_type','regex','^Zinsen','credit', id, 30, 'seed' FROM categories WHERE name = 'Einnahmen/Zinsen';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'raw_type','regex','^(Zinsen|Spesen|Gebühr|Kontoführung)','debit', id, 30, 'seed' FROM categories WHERE name = 'Steuern & Gebühren/Bankspesen';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'description','regex','^Zinszahlung.*Hypothek','debit', id, 15, 'seed' FROM categories WHERE name = 'Hypothek/Zins';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'description','regex','Forwarddarlehen|Aufhebung Darlehen|Auszahlung Darlehen','any', id, 15, 'seed' FROM categories WHERE name = 'Hypothek/Darlehen (Kapital)';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'raw_type','regex','^(Kauf \\(Emission\\)|Verkauf \\(R.cknahme\\)|Wiederanlage|Bardividende|Fondssparplangeb|All-in Fee)','any', id, 15, 'seed' FROM categories WHERE name = 'Depot intern';
  INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by)
    SELECT 'payee','equals','','debit', id, 900, 'seed' FROM categories WHERE name = 'Unbekannt (Export ohne Empfänger)';
  `,
  /* 3: keep the bank's original payee so display renames never break rules */ `
  ALTER TABLE transactions ADD COLUMN payee_raw TEXT;
  UPDATE transactions SET payee_raw = payee;
  `,
  /* 4: dashboard analytics — fixed vs variable costs, one-off items (category default + per-booking override) */ `
  ALTER TABLE categories ADD COLUMN cost_type TEXT NOT NULL DEFAULT 'variable' CHECK (cost_type IN ('fixed','variable'));
  ALTER TABLE categories ADD COLUMN one_off INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE transactions ADD COLUMN one_off INTEGER;
  UPDATE categories SET cost_type = 'fixed' WHERE name IN (
    'Hypothek/Zins', 'Wohnen/Nebenkosten & STWEG', 'Versicherungen', 'Gesundheit/Krankenkasse', 'Kinder/Kita',
    'Telekom & Internet', 'Abos & Software', 'Taschengeld', 'Ferienwohnung', 'Mobilität/ÖV', 'Steuern & Gebühren/Bankspesen');
  UPDATE categories SET one_off = 1 WHERE name IN ('Einnahmen/Schenkungen', 'Wohnen/Ausbau Liegenschaft', 'Steuern & Gebühren');
  `,
];

const SEED_CATEGORIES: Array<[string, string]> = [
  ["Lohn", "income"],
  ["Einnahmen/Rückerstattungen", "income"],
  ["Einnahmen/Diverses", "income"],
  ["Lebensmittel", "expense"],
  ["Auswärts essen", "expense"],
  ["Haushalt", "expense"],
  ["Wohnen/Nebenkosten & STWEG", "expense"],
  ["Wohnen/Einrichtung", "expense"],
  ["Ferienwohnung", "expense"],
  ["Kinder/Kita", "expense"],
  ["Kinder/Kleidung & Spielzeug", "expense"],
  ["Kleidung", "expense"],
  ["Gesundheit/Krankenkasse", "expense"],
  ["Gesundheit/Arzt & Apotheke", "expense"],
  ["Versicherungen", "expense"],
  ["Mobilität/ÖV", "expense"],
  ["Mobilität/Auto", "expense"],
  ["Mobilität/Parkieren", "expense"],
  ["Telekom & Internet", "expense"],
  ["Abos & Software", "expense"],
  ["Elektronik", "expense"],
  ["Freizeit", "expense"],
  ["Hobbys", "expense"],
  ["Ferien & Reisen", "expense"],
  ["Geschenke", "expense"],
  ["Bildung & Bücher", "expense"],
  ["Steuern & Gebühren", "expense"],
  ["Spenden & Vereine", "expense"],
  ["Diverses", "expense"],
  ["Hypothek/Zins", "mortgage_interest"],
  ["Hypothek/Amortisation", "mortgage_amortization"],
  ["Sparen & Anlegen", "investment"],
  ["Säule 3a", "investment"],
  ["Umbuchung", "transfer"],
  ["Kreditkarte (Abrechnung)", "expense"], // switch to "transfer" once card statements are imported
];

/** Generic seed rules. Personal rules are created by Claude/you over time. */
const SEED_RULES: Array<{ field: string; match: string; pattern: string; category: string; direction?: string; priority?: number }> = [
  { field: "description", match: "regex", pattern: "Geldübertrag|Zu Gunsten von|Im Auftrag von", category: "Umbuchung", priority: 10 },
  { field: "payee", match: "regex", pattern: "^(Viseca|Cornèrcard|Cornercard|Swisscard|UBS Card Center|Cembra)", category: "Kreditkarte (Abrechnung)", direction: "debit", priority: 10 },
  { field: "description", match: "regex", pattern: "Lohn|Gehalt|Salär|Salaire", category: "Lohn", direction: "credit", priority: 20 },
  { field: "payee", match: "regex", pattern: "^(Migros|Coop|Volg|Denner|Aldi|Lidl|Spar\\b|Landi|frisch-nah|Avec|migrolino)", category: "Lebensmittel", direction: "debit" },
  { field: "payee", match: "regex", pattern: "^(SBB|ZVV|Postauto|A-Welle|Tarifverbund|Uber\\b|Taxi)", category: "Mobilität/ÖV", direction: "debit" },
  { field: "payee", match: "regex", pattern: "B[aä]ckerei|Baeckerei|Baeck\\.|Konditorei|Metzgerei|Kiosk|Hofladen", category: "Lebensmittel", direction: "debit" },
  { field: "payee", match: "regex", pattern: "PARKINGPAY|Parkhaus|Parkdepot|Parking", category: "Mobilität/Parkieren", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Kranken|\\b(CSS|Concordia|Helsana|Sanitas|Swica|Visana|Assura|KPT|Groupe Mutuel|Atupri|ÖKK)\\b", category: "Gesundheit/Krankenkasse", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Apotheke|Pharmacie|Drogerie|TopPharm|Amavita|Sun Store", category: "Gesundheit/Arzt & Apotheke", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Netflix|Spotify|Disney|Audible|OpenAI|Anthropic|Midjourney|ElevenLabs|Google CLOUD|Apple\\.com|YouTube", category: "Abos & Software", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Digitec|Galaxus|Brack|Interdiscount|MediaMarkt|Fust", category: "Elektronik", direction: "debit" },
  { field: "payee", match: "regex", pattern: "McDonald|Burger King|\\bKFC\\b|Kentucky Fried|Restaurant|\\bRest\\.|Bistro|Pizzeria|Take Awa|Foodtr", category: "Auswärts essen", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Zalando|H&M|Zara|C&A|C  A MODE|Manor|Vertbaudet", category: "Kleidung", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Strassenverkehrsamt|Steueramt|Steuerverwaltung|Gemeinde", category: "Steuern & Gebühren", direction: "debit" },
  { field: "payee", match: "regex", pattern: "\\b(Swisscom|Sunrise|Salt|Wingo|Yallo|Init7|Quickline)\\b", category: "Telekom & Internet", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Booking|Airbnb|Hotel|Easyjet|Swiss Int|Edelweiss", category: "Ferien & Reisen", direction: "debit" },
  { field: "payee", match: "regex", pattern: "\\b(TCS|Mobiliar|Zurich Vers|AXA|Allianz|Helvetia|Baloise|Generali|Vaudoise)\\b|Rechtsschutz", category: "Versicherungen", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Tankstelle|\\b(Shell|BP|Avia|Socar|Agrola)\\b|Garage", category: "Mobilität/Auto", direction: "debit" },
  { field: "payee", match: "regex", pattern: "\\b(Möbel|Mobel|Pfister|IKEA|Conforama|micasa|Wohncenter|Jumbo|Hornbach|Bauhaus|OBI\\b)", category: "Wohnen/Einrichtung", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Orell F|Thalia|Ex Libris|Bibliothek|Papeterie", category: "Bildung & Bücher", direction: "debit" },
  { field: "payee", match: "regex", pattern: "Kita|Krippe|Tagesstruktur", category: "Kinder/Kita", direction: "debit" },
  { field: "payee", match: "regex", pattern: "STWEG|Stockwerkeigentümer|Verwaltung.*Liegenschaft", category: "Wohnen/Nebenkosten & STWEG", direction: "debit" },
  { field: "description", match: "regex", pattern: "Hypothekarzins|Hypothekar-Zins|Zinsabschluss Hypothek", category: "Hypothek/Zins", direction: "debit", priority: 20 },
  { field: "description", match: "regex", pattern: "Amortisation", category: "Hypothek/Amortisation", direction: "debit", priority: 20 },
  { field: "description", match: "regex", pattern: "3a|Säule 3a|Vorsorge 3a|VIAC|frankly|finpension", category: "Säule 3a", direction: "debit", priority: 30 },
];

/**
 * Rows whose payee was overwritten by a rule's set_payee before payee_raw
 * existed: re-derive the bank's payee from the booking text.
 */
function restoreRenamedPayees(db: DB) {
  const renamed = db
    .prepare("SELECT id, tx_type, description FROM transactions WHERE payee IN (SELECT set_payee FROM rules WHERE set_payee IS NOT NULL)")
    .all() as Array<{ id: number; tx_type: string | null; description: string }>;
  const upd = db.prepare("UPDATE transactions SET payee_raw = ? WHERE id = ?");
  for (const r of renamed) {
    const m = r.description.match(/^(.*?)\s*\/\s*(\d{6,})\s*(.*)$/s);
    const rest = (m ? m[3] : r.description).trim();
    const raw = extractDetails(r.tx_type ?? "other", rest).payee;
    if (raw) upd.run(raw, r.id);
  }
}

export function openDb(file: string): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      if (v === 0) seed(db);
      if (v === 2) restoreRenamedPayees(db);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

function seed(db: DB) {
  const insCat = db.prepare("INSERT INTO categories (name, kind, parent) VALUES (?, ?, ?)");
  for (const [name, kind] of SEED_CATEGORIES) {
    const parent = name.includes("/") ? name.split("/")[0] : null;
    insCat.run(name, kind, parent);
  }
  const catId = db.prepare("SELECT id FROM categories WHERE name = ?");
  const insRule = db.prepare(
    "INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by) VALUES (?, ?, ?, ?, ?, ?, 'seed')",
  );
  for (const r of SEED_RULES) {
    const c = catId.get(r.category) as { id: number } | undefined;
    if (!c) throw new Error(`seed rule references unknown category ${r.category}`);
    insRule.run(r.field, r.match, r.pattern, r.direction ?? "any", c.id, r.priority ?? 100);
  }
}

/** A separate read-only connection for the `query` tool. */
export function openReadonly(file: string): DB {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma("query_only = ON");
  return db;
}

export const toCents = (n: number) => Math.round(n * 100);
export const fromCents = (c: number | null | undefined) => (c == null ? null : c / 100);
