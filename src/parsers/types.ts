export interface ParsedTransaction {
  bookingDate: string; // YYYY-MM-DD
  valueDate?: string;
  txDate?: string;
  txTime?: string;
  amountCents: number; // negative = debit
  currency: string;
  origAmountCents?: number;
  origCurrency?: string;
  fxRate?: number;
  balanceCents?: number;
  txType: string;
  rawType: string;
  bankRef?: string;
  payee?: string;
  description: string;
  detail?: string;
  cardLast4?: string;
  /** Position in the file (0 = first data row). */
  index: number;
}

export interface ParseResult {
  source: string;
  currency: string;
  transactions: ParsedTransaction[];
  /** Running-balance consistency check (only if the export carries balances). */
  balanceCheck?: { ok: boolean; mismatches: Array<{ index: number; expected: number; actual: number }> };
  /** Balance after the most recent booking, if known. */
  closingBalance?: { date: string; cents: number };
  warnings: string[];
}

export interface StatementParser {
  id: string;
  label: string;
  /** Return true if this parser recognises the file. */
  detect(text: string): boolean;
  parse(text: string): ParseResult;
}
