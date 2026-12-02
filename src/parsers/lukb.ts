import { parseAmount, parseCsv, parseSwissDate } from "./csv.js";
import type { ParsedTransaction, ParseResult, StatementParser } from "./types.js";

/**
 * Luzerner Kantonalbank — e-banking "Kontoauszug" CSV export.
 *
 * Header: Buchung;Valuta;Buchungstext;Detail;Belastung;Gutschrift;Saldo (CHF)
 * Rows are newest first; Saldo is the balance after the booking.
 * Buchungstext: "<Typ> / <Referenz> <Rest>"
 */
const HEADER = ["buchung", "valuta", "buchungstext", "detail", "belastung", "gutschrift"];

const TYPE_MAP: Array<[RegExp, string]> = [
  [/^TWINT Überweisung/i, "twint_p2p"],
  [/^TWINT Gutschrift/i, "twint_p2p"],
  [/^TWINT Rückvergütung/i, "refund"],
  [/^TWINT/i, "twint"],
  [/^Warenbez\.\/Dienstleist\. Ausl\./i, "card_foreign"],
  [/^Warenbezug\/Dienstleistung/i, "card"],
  [/^Gutschrift Kartentransaktion/i, "refund"],
  [/^Bargeldbezug|^Geldautomat|^Bancomat|^Geldbezug/i, "cash"],
  [/^Einzahlung Bancomat/i, "cash_deposit"],
  [/^Zinszahlung|^Zinsen|^Spesen|^Gebühr|^Kontoführung|Fee/i, "bank_fee_interest"],
  [/^Kauf \(Emission\)|^Verkauf \(R.cknahme\)|^Wiederanlage|^Bardividende|^Fondssparplangeb/i, "fund"],
  [/Darlehen/i, "loan"],
  [/^Belastung Dauerauftrag/i, "standing_order"],
  [/^Belastung LSV|^Lastschrift|^eBill.*LSV/i, "direct_debit"],
  [/^Vergütung|^Zahlung|^eBill/i, "payment"],
  [/^Gutschrift/i, "credit"],
  [/^Belastung/i, "debit"],
];

function normaliseType(raw: string): string {
  for (const [re, t] of TYPE_MAP) if (re.test(raw)) return t;
  return "other";
}

const STREET_WORD = /(strasse|str\.|weg|gasse|platz|allee|ave\.?|avenue|postfach|ring|quai|rain|halde|matt)$/i;
const STREET_START = /^(chemin|route|rue|via|avenue|case|postfach|c\/o)$/i;

/** Take the leading name part of "Name Street 12 1234 City ..." */
export function nameBeforeAddress(s: string): string {
  const tokens = s.trim().split(/\s+/);
  const out: string[] = [];
  for (const t of tokens) {
    if (/\d/.test(t) || STREET_START.test(t)) break;
    out.push(t);
  }
  while (out.length > 1 && STREET_WORD.test(out[out.length - 1])) out.pop();
  const name = out.join(" ").trim();
  return name || s.trim();
}

function stripInfo(s: string): string {
  return s
    .replace(/'?- - Info - -.*$/i, "")
    .replace(/\sInfo:.*$/i, "")
    .replace(/\sRef:.*$/i, "")
    .trim();
}

interface Extracted {
  payee?: string;
  txDate?: string;
  txTime?: string;
  cardLast4?: string;
  origAmountCents?: number;
  origCurrency?: string;
  fxRate?: number;
}

export function extractDetails(txType: string, rest: string): Extracted {
  const out: Extracted = {};

  if (txType === "card" || txType === "card_foreign" || txType === "cash" || txType === "cash_deposit" || (txType === "refund" && /Bezugsort:/.test(rest))) {
    if (txType === "cash_deposit") {
      const b = rest.match(/Bancomat:\s*(.*?)\s+Transaktionsdatum:/);
      out.payee = b ? `Einzahlung ${b[1].trim()}` : "Einzahlung Bancomat";
      return out;
    }
    const m = rest.match(/Bezugsort:\s*(.*?)\s+Transaktionsdatum:/);
    if (m) out.payee = m[1].replace(/\s{2,}/g, " ").trim();
    else {
      const n = rest.match(/^(.*?)\s+Transaktionsdatum:/);
      if (n && n[1].trim()) out.payee = n[1].trim();
    }
    if (txType === "cash") out.payee = `Bargeld ${out.payee ?? ""}`.trim();
    const d = rest.match(/Transaktionsdatum:\s*(\d{2}\.\d{2}\.\d{2,4})\s*\/\s*(\d{2}:\d{2}(?::\d{2})?)/);
    if (d) {
      out.txDate = parseSwissDate(d[1]);
      out.txTime = d[2];
    }
    const card = rest.match(/Karten-Nr\.:\s*[\dX ]*?(\d{4})\b(?=\s+Betrag:|\s*$)/);
    if (card) out.cardLast4 = card[1];
    const amt = rest.match(/Betrag:\s*([A-Z]{3})\s*([\d'.,]+)/);
    if (amt && amt[1] !== "CHF") {
      out.origCurrency = amt[1];
      out.origAmountCents = parseAmount(amt[2]);
      const fx = rest.match(/Wechselkurs:\s*1\s*[A-Z]{3}\s*=\s*([\d.]+)/);
      if (fx) out.fxRate = Number(fx[1]);
    }
    return out;
  }

  if (txType.startsWith("twint") || txType === "refund") {
    // "MERCHANT, CITY 01.12.26 / 17:18:18"  or  "Name '+4179... «msg» 01.12.26 / 13:12:40"
    const d = rest.match(/(\d{2}\.\d{2}\.\d{2,4})\s*\/\s*(\d{2}:\d{2}:\d{2})\s*$/);
    let head = rest;
    if (d) {
      out.txDate = parseSwissDate(d[1]);
      out.txTime = d[2];
      head = rest.slice(0, d.index).trim();
    }
    head = head.replace(/«.*?»/g, "").replace(/'?\+\d{6,}/g, "").trim();
    // drop ", CITY" for merchants
    const comma = head.lastIndexOf(",");
    out.payee = (comma > 0 ? head.slice(0, comma) : head).replace(/\s+U\/O$/, "").trim();
    return out;
  }

  if (txType === "credit" || txType === "debit" || txType === "transfer") {
    const zg = rest.match(/^(?:Zu Gunsten von|Im Auftrag von)\s+(.*)$/i);
    if (zg) {
      out.payee = stripInfo(zg[1]);
      return out;
    }
  }

  if (txType === "standing_order" && /^Geldübertrag/i.test(rest)) {
    // "Geldübertrag CH00 0000 ... 0 Muster Hans &/o Anna"
    const m = rest.match(/^Geldübertrag\s+(CH[\d ]+?)\s+([A-Za-zÀ-ÿ].*)$/);
    out.payee = m ? m[2].trim() : "Geldübertrag";
    return out;
  }

  if (/^Abrechnungsperiode:/i.test(rest) || txType === "bank_fee_interest") {
    out.payee = rest.match(/(Swissquote [^,(]+|LUKB [^,(]+)/)?.[1]?.trim();
    return out;
  }
  if (txType === "fund" || txType === "loan") {
    out.payee = rest.replace(/\s*\(.*$/, "").replace(/,.*$/, "").trim() || undefined;
    return out;
  }
  const fx = rest.match(/^Wechselkurs:\s*([A-Z]{3})\/CHF\s*([\d.]+)\s+Betrag:\s*[A-Z]{3}\s*([\d'.,]+)/);
  if (fx) {
    out.payee = `Auslandzahlung ${fx[1]}`;
    out.origCurrency = fx[1];
    out.fxRate = Number(fx[2]);
    out.origAmountCents = parseAmount(fx[3]);
    return out;
  }

  // payments, standing orders, direct debits, credits: "Name Street 12 1234 City Info: ..."
  let s = stripInfo(rest.replace(/^\/\s*/, ""));
  s = s.replace(/^LSV\s+\S+\s+/, ""); // "LSV EKB01 Viseca ..."
  s = s.replace(/^Zahlbar durch:.*$/i, "").trim();
  out.payee = s ? nameBeforeAddress(s).replace(/,$/, "") : undefined;
  return out;
}

export function normalisePayee(p: string | undefined): string | undefined {
  if (!p) return undefined;
  return p
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[-_*.,]+\d{2,}\b/g, " ") // store numbers like COOP-5307
    .replace(/\b(ag|gmbh|sa|ltd|llc|inc|limited)\b\.?/g, " ")
    .replace(/[^a-z0-9&+ ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isHeader(row: string[]): boolean {
  const h = row.map((c) => c.trim().toLowerCase());
  return HEADER.every((name, i) => h[i]?.startsWith(name));
}

export const lukbKontoauszug: StatementParser = {
  id: "lukb-kontoauszug",
  label: "LUKB Kontoauszug (CSV)",

  detect(text) {
    const first = text.split(/\r?\n/, 1)[0] ?? "";
    return /^Buchung;Valuta;Buchungstext;Detail;Belastung;Gutschrift;Saldo/i.test(first.trim());
  },

  parse(text) {
    const rows = parseCsv(text, ";");
    const warnings: string[] = [];
    if (!rows.length || !isHeader(rows[0])) throw new Error("Not a LUKB Kontoauszug CSV (unexpected header)");
    const currency = rows[0][6]?.match(/\(([A-Z]{3})\)/)?.[1] ?? "CHF";

    const transactions: ParsedTransaction[] = [];
    rows.slice(1).forEach((r, i) => {
      const [buchung, valuta, text = "", detail = "", belastung = "", gutschrift = "", saldo = ""] = r;
      const bookingDate = parseSwissDate(buchung ?? "");
      if (!bookingDate) {
        warnings.push(`row ${i + 2}: unparseable date "${buchung}", skipped`);
        return;
      }
      const debit = parseAmount(belastung);
      const credit = parseAmount(gutschrift);
      if (debit == null && credit == null) {
        warnings.push(`row ${i + 2}: no amount, skipped`);
        return;
      }
      const amountCents = (credit ?? 0) - (debit ?? 0);

      const m = text.match(/^(.*?)\s*\/\s*(\d{6,})\s*(.*)$/s);
      const rawType = (m ? m[1] : text.split("/")[0]).trim();
      const bankRef = m?.[2];
      const rest = (m ? m[3] : text).trim();
      let txType = normaliseType(rawType);
      if (/^(Geldübertrag|Zu Gunsten von|Im Auftrag von)/i.test(rest)) txType = "transfer";

      const ex = extractDetails(txType === "transfer" && /^Geldübertrag/i.test(rest) ? "standing_order" : txType, rest);

      transactions.push({
        index: transactions.length,
        bookingDate,
        valueDate: parseSwissDate(valuta ?? ""),
        txDate: ex.txDate,
        txTime: ex.txTime,
        amountCents,
        currency,
        origAmountCents: ex.origAmountCents,
        origCurrency: ex.origCurrency,
        fxRate: ex.fxRate,
        balanceCents: parseAmount(saldo),
        txType,
        rawType,
        bankRef,
        payee: ex.payee,
        description: text.replace(/\s+/g, " ").trim(),
        detail: detail.trim() || undefined,
        cardLast4: ex.cardLast4,
      });
    });

    // Running balance check: newest first, so bal[i] = bal[i+1] + amount[i]
    const mismatches: Array<{ index: number; expected: number; actual: number }> = [];
    for (let i = 0; i < transactions.length - 1; i++) {
      const cur = transactions[i];
      const prev = transactions[i + 1];
      if (cur.balanceCents == null || prev.balanceCents == null) continue;
      const expected = prev.balanceCents + cur.amountCents;
      if (expected !== cur.balanceCents) mismatches.push({ index: i, expected, actual: cur.balanceCents });
    }
    const hasBalances = transactions.some((t) => t.balanceCents != null);
    const newest = transactions[0];

    return {
      source: this.id,
      currency,
      transactions,
      balanceCheck: hasBalances ? { ok: mismatches.length === 0, mismatches } : undefined,
      closingBalance:
        newest?.balanceCents != null ? { date: newest.bookingDate, cents: newest.balanceCents } : undefined,
      warnings,
    } satisfies ParseResult;
  },
};
