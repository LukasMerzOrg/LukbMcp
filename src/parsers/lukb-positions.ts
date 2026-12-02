import { parseAmount, parseCsv } from "./csv.js";
import type { ParsedHolding, ParseResult, StatementParser } from "./types.js";

/**
 * LUKB e-banking "Positionen" export of a depot, fluks 3a or Fondssparplan.
 *
 * Header: Portfolio;Assetklasse;Währung;Bezeichnung;Nummer;ISIN;Offene Aufträge;WHG;Anzahl/Betrag;Marktkurs;
 *         Devisenkurs;Durchschnittlicher Einstandspreis;Durchschnittlicher Devisenkurs EP;Markt G/V EP;WHG G/V EP;
 *         Gesamt G/V %;Marktwert CHF;Marchzinsen;Allokation
 * The file carries no date, so the snapshot is taken as of the import day.
 */
const ASSET_CLASS: Array<[RegExp, string]> = [
  [/liquidit/i, "cash"],
  [/aktie|equity/i, "equity"],
  [/obligation|anleihe|bond/i, "bond"],
  [/etf/i, "etf"],
  [/immobil/i, "real_estate"],
  [/edelmetall|rohstoff|gold/i, "commodity"],
  [/krypto|crypto/i, "crypto"],
  [/fonds|strategie/i, "fund"],
];

function assetClass(s: string): string {
  for (const [re, c] of ASSET_CLASS) if (re.test(s)) return c;
  return "other";
}

const num = (s: string | undefined) => {
  const c = parseAmount(s ?? "");
  return c == null ? undefined : c / 100;
};
/** Quantities and prices need more precision than cents. */
const dec = (s: string | undefined) => {
  if (!s || !s.trim()) return undefined;
  const n = Number(s.replace(/['’\s]/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

export const lukbPositions: StatementParser = {
  id: "lukb-positionen",
  label: "LUKB Positionen (Depot / 3a / Fondssparplan, CSV)",

  detect(text) {
    const first = (text.split(/\r?\n/, 1)[0] ?? "").trim();
    return /^Portfolio;Assetklasse;W.hrung;Bezeichnung;Nummer;ISIN;/i.test(first) && /Marktwert CHF/i.test(first);
  },

  parse(text) {
    const rows = parseCsv(text, ";");
    const header = rows[0].map((h) => h.trim().toLowerCase());
    const col = (name: string) => header.findIndex((h) => h.startsWith(name));
    const iClass = col("assetklasse");
    const iName = col("bezeichnung");
    const iIsin = col("isin");
    const iCur = col("whg");
    const iQty = col("anzahl");
    const iPrice = col("marktkurs");
    const iAvg = col("durchschnittlicher einstandspreis");
    const iValue = col("marktwert chf");
    const warnings: string[] = [];

    const holdings: ParsedHolding[] = [];
    let portfolio = "";
    for (const r of rows.slice(1)) {
      if (r.length < iValue + 1) continue;
      portfolio ||= r[0]?.trim() ?? "";
      const cls = assetClass(r[iClass] ?? "");
      const value = num(r[iValue]);
      if (value == null) {
        warnings.push(`position "${r[iName]}" without market value skipped`);
        continue;
      }
      const qty = dec(r[iQty]) ?? 0;
      const avg = dec(r[iAvg]);
      const name = (r[iName] ?? "").replace(/\s*\|\s*.*$/, "").trim() || (cls === "cash" ? "Liquidität" : "Position");
      holdings.push({
        name,
        isin: r[iIsin]?.trim() || undefined,
        assetClass: cls,
        quantity: cls === "cash" ? 1 : qty,
        price: cls === "cash" ? undefined : dec(r[iPrice]),
        currency: r[iCur]?.trim() || "CHF",
        marketValueCents: Math.round(value * 100),
        costBasisCents: cls === "cash" ? Math.round(value * 100) : avg != null ? Math.round(avg * qty * 100) : undefined,
      });
    }

    return {
      source: this.id,
      currency: "CHF",
      transactions: [],
      holdings,
      asOf: new Date().toISOString().slice(0, 10),
      warnings: portfolio ? [...warnings, `portfolio: ${portfolio}`] : warnings,
    } satisfies ParseResult;
  },
};
