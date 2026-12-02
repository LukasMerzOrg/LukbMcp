import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeText, parseAmount, parseSwissDate } from "../src/parsers/csv.js";
import { lukbKontoauszug, nameBeforeAddress } from "../src/parsers/lukb.js";

const sample = fs.readFileSync(new URL("./fixtures/lukb-sample.csv", import.meta.url), "utf8");

describe("csv helpers", () => {
  it("parses Swiss dates and amounts", () => {
    expect(parseSwissDate("01.12.26")).toBe("2026-12-01");
    expect(parseSwissDate("1.2.2026")).toBe("2026-02-01");
    expect(parseAmount("1'234.50")).toBe(123450);
    expect(parseAmount("1 234,50")).toBe(123450);
    expect(parseAmount("")).toBeUndefined();
  });
  it("decodes windows-1252", () => {
    const bytes = new Uint8Array([0x47, 0x65, 0x6c, 0x64, 0xfc, 0x62]); // "Geldüb" in cp1252
    expect(decodeText(bytes)).toBe("Geldüb");
  });
  it("strips addresses from payee names", () => {
    expect(nameBeforeAddress("Strassenverkehrsamt Kanton Aargau   5001 Aarau")).toBe("Strassenverkehrsamt Kanton Aargau");
    expect(nameBeforeAddress("Krankenkasse Muster AG Hauptstrasse 5 6000 Luzern")).toBe("Krankenkasse Muster AG");
    expect(nameBeforeAddress("Touring Club Suisse (TCS) Chemin de Blandonnet  1214 Vernier")).toBe("Touring Club Suisse (TCS)");
  });
});

describe("LUKB Kontoauszug parser", () => {
  const r = lukbKontoauszug.parse(sample);

  it("detects the format", () => {
    expect(lukbKontoauszug.detect(sample)).toBe(true);
    expect(lukbKontoauszug.detect("Date,Amount\n")).toBe(false);
  });

  it("parses all rows and validates the running balance", () => {
    expect(r.transactions).toHaveLength(12);
    expect(r.balanceCheck?.ok).toBe(true);
    expect(r.closingBalance).toEqual({ date: "2026-10-11", cents: 358395 });
  });

  const by = (ref: string) => r.transactions.find((t) => t.bankRef === ref)!;

  it("extracts card purchases incl. foreign currency", () => {
    const fx = by("3000000005");
    expect(fx.txType).toBe("card_foreign");
    expect(fx.payee).toBe("SOMECLOUD INC.");
    expect(fx.amountCents).toBe(-1700);
    expect(fx.origCurrency).toBe("USD");
    expect(fx.origAmountCents).toBe(2000);
    expect(fx.fxRate).toBe(0.85);
    expect(fx.cardLast4).toBe("1111");
    expect(fx.txDate).toBe("2026-10-02");
  });

  it("extracts TWINT merchants, P2P and refunds", () => {
    expect(by("3000000004")).toMatchObject({ txType: "twint", payee: "SBB MOBILE", txTime: "07:12:00" });
    expect(by("3000000007")).toMatchObject({ txType: "twint_p2p", payee: "Max Beispiel" });
    expect(by("3000000011")).toMatchObject({ txType: "refund", payee: "ZALANDO", amountCents: 3000 });
  });

  it("classifies payments, standing orders, direct debits, transfers", () => {
    expect(by("3000000001")).toMatchObject({ txType: "credit", payee: "MUSTER TECH AG", amountCents: 750000 });
    expect(by("3000000002")).toMatchObject({ txType: "standing_order" });
    expect(by("3000000006")).toMatchObject({ txType: "payment", payee: "Krankenkasse Muster AG" });
    expect(by("3000000008")).toMatchObject({ txType: "transfer", payee: "Muster Hans" });
    expect(by("3000000010")).toMatchObject({ txType: "direct_debit", payee: "Viseca Payment Services SA" });
  });
});
