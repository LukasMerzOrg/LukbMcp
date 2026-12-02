import { lukbPositions } from "./lukb-positions.js";
import { lukbKontoauszug } from "./lukb.js";
import type { StatementParser } from "./types.js";

/** Add more bank formats here (camt.053, PostFinance, Viseca, ...). */
export const parsers: StatementParser[] = [lukbKontoauszug, lukbPositions];

export function detectParser(text: string, preferred?: string): StatementParser | undefined {
  if (preferred) return parsers.find((p) => p.id === preferred);
  return parsers.find((p) => p.detect(text));
}

export * from "./types.js";
