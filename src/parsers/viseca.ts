import { parseAmount, parseSwissDate } from "./csv.js";
import type { ParsedTransaction, ParseResult, StatementParser } from "./types.js";

/**
 * Viseca (Mastercard/Visa issued via Swiss cantonal banks) monthly statement ("Abrechnung").
 * Input is the statement PDF converted to layout text (pdftotext -layout or pdfToLayoutText):
 *
 *   Abrechnung vom                          23.10.2026
 *   Datum    Valuta   Details                                   Währung   Betrag   Betrag in CHF
 *            08.10.26 Totalbetrag letzte Abrechnung                                       800.00
 *   09.10.26 09.10.26 Ihre Zahlung - Danke                                                800.00 -
 *   5500 18XX XXXX 1234 Mastercard Silber, Hans Muster
 *   12.10.26 13.10.26 BEISPIEL SHOP, MUSTERSTADT DE             EUR        20.00          19.55
 *                     Bekleidung                                          (merchant category)
 *                     Umrechnungskurs 0.96000000 vom 12.10.26   CHF        19.20
 *                     Bearbeitungsgebühr 1.75%                  CHF         0.35
 *                        Total Rechnungsbetrag zu unseren Gunsten                           19.55
 *
 * Amounts in "Betrag in CHF" include the FX fee. A trailing " -" marks a credit.
 * Statements are immutable, so rows get a stable reference "viseca:<statement date>:<n>".
 */
const AMOUNT = String.raw`\d{1,3}(?:'\d{3})*\.\d{2}`;
const TX_LINE = new RegExp(
  String.raw`^\s*(\d{2}\.\d{2}\.\d{2})\s+(\d{2}\.\d{2}\.\d{2})\s+(.+?)\s{2,}(?:([A-Z]{3})\s+(${AMOUNT})\s+)?(${AMOUNT})(\s+-)?\s*$`,
);
const CARD_LINE = /^\s*\d{4} \d{2}XX XXXX (\d{4})\s+(.+?)\s*$/;
const PREV_TOTAL = new RegExp(String.raw`Totalbetrag letzte Abrechnung\s+(${AMOUNT})(\s+-)?\s*$`);
const TOTAL = new RegExp(String.raw`Total Rechnungsbetrag zu (unseren|Ihren) Gunsten\s+(${AMOUNT})(\s+-)?\s*$`);

function classify(details: string, credit: boolean): { txType: string; rawType?: string } {
  if (/^Ihre Zahlung/i.test(details)) return { txType: "transfer", rawType: "Zahlung Kartenabrechnung" };
  if (/Jahresgebühr|Gebühr|Zins/i.test(details) && !/,\s/.test(details)) return { txType: "bank_fee_interest", rawType: details };
  if (/^Gutschrift/i.test(details)) return { txType: "credit", rawType: details.replace(/,.*$/, "") };
  return { txType: credit ? "refund" : "card" };
}

/** "PAYPAL *TESTSTREAM, 4029357733 SE" -> "PAYPAL *TESTSTREAM"; "Beispiel Garage, Musterdorf CH" -> "Beispiel Garage" */
function merchant(details: string): string {
  const i = details.lastIndexOf(", ");
  return (i > 0 ? details.slice(0, i) : details).trim();
}

export const visecaStatement: StatementParser = {
  id: "viseca-pdf",
  label: "Viseca Kreditkarten-Abrechnung (PDF)",

  detect(text) {
    return /Viseca/i.test(text) && /Kartenkontonummer/.test(text) && /Abrechnung vom/.test(text);
  },

  parse(text) {
    const warnings: string[] = [];
    const stmt = text.match(/Abrechnung vom\s+(\d{2}\.\d{2}\.\d{4})/);
    const statementDate = stmt ? parseSwissDate(stmt[1]) : undefined;
    if (!statementDate) throw new Error("Viseca statement: 'Abrechnung vom' date not found");
    const accountNo = text.match(/Kartenkontonummer\s+([\d ]+\d)/)?.[1].replace(/\s/g, "");

    const transactions: ParsedTransaction[] = [];
    let card: string | undefined;
    let current: ParsedTransaction | undefined;
    let prevTotal: number | undefined;
    let total: number | undefined;

    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\f/g, "");
      const c = line.match(CARD_LINE);
      if (c) {
        card = c[1];
        current = undefined;
        continue;
      }
      const pt = line.match(PREV_TOTAL);
      if (pt) {
        prevTotal = (parseAmount(pt[1]) ?? 0) * (pt[2] ? -1 : 1);
        continue;
      }
      const t = line.match(TOTAL);
      if (t) {
        total = (parseAmount(t[2]) ?? 0) * (t[1] === "Ihren" || t[3] ? -1 : 1);
        current = undefined;
        continue;
      }
      const m = line.match(TX_LINE);
      if (m) {
        const [, date, valuta, details, cur, origAmt, chf, minus] = m;
        const credit = Boolean(minus);
        const cents = parseAmount(chf) ?? 0;
        const { txType, rawType } = classify(details.trim(), credit);
        const tx: ParsedTransaction = {
          bookingDate: parseSwissDate(date)!,
          valueDate: parseSwissDate(valuta),
          txDate: parseSwissDate(date),
          amountCents: credit ? cents : -cents,
          currency: "CHF",
          txType,
          rawType: rawType ?? "Kartenzahlung",
          bankRef: `viseca:${accountNo ?? ""}:${statementDate}:${transactions.length + 1}`,
          payee: txType === "transfer" ? "Viseca Kartenabrechnung" : txType === "bank_fee_interest" ? "Viseca" : merchant(details),
          description: details.trim(),
          cardLast4: txType === "transfer" ? undefined : card,
          index: transactions.length,
        };
        if (cur && cur !== "CHF" && origAmt) {
          tx.origCurrency = cur;
          tx.origAmountCents = parseAmount(origAmt);
        }
        transactions.push(tx);
        current = txType === "card" || txType === "refund" ? tx : undefined;
        continue;
      }
      if (!current) continue;
      // continuation lines of a card transaction
      const s = line.trim();
      if (!s || /^(Zwischensumme|Übertrag|Total|Seite\s)/.test(s)) {
        if (s) current = undefined;
        continue;
      }
      const fx = s.match(/^Umrechnungskurs\s+([\d.]+)/);
      if (fx) {
        current.fxRate = Number(fx[1]);
        continue;
      }
      if (/Bearbeitungsgebühr/.test(s)) {
        current.detail = [current.detail, s.replace(/\s{2,}/g, " ")].filter(Boolean).join("; ");
        continue;
      }
      if (current.rawType === "Kartenzahlung" && !/\d{2}\.\d{2}/.test(s)) {
        current.rawType = s; // merchant category, e.g. "Elektronikhandel"
        current.description = `${current.description} (${s})`;
      }
    }

    if (!transactions.length && total === undefined) throw new Error("Viseca statement: no bookings found");

    // consistency: previous total + new charges - credits/payments = new total
    let balanceCheck: ParseResult["balanceCheck"];
    if (prevTotal !== undefined && total !== undefined) {
      const sum = transactions.reduce((a, t) => a - t.amountCents, 0);
      const expected = prevTotal + sum;
      balanceCheck = { ok: expected === total, mismatches: expected === total ? [] : [{ index: -1, expected, actual: total }] };
      if (expected !== total) warnings.push(`totals do not add up: ${(prevTotal / 100).toFixed(2)} + ${(sum / 100).toFixed(2)} ≠ ${(total / 100).toFixed(2)}`);
    }

    return {
      source: "viseca-pdf",
      currency: "CHF",
      order: "oldest-first",
      transactions,
      balanceCheck,
      // card account balance = minus the amount owed on the statement date
      closingBalance: total !== undefined ? { date: statementDate, cents: -total } : undefined,
      warnings,
    };
  },
};
