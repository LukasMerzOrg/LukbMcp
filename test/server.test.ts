import fs from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { importStatement } from "../src/importer.js";
import { extractJsonArray } from "../src/llm.js";
import { createMcpServer } from "../src/mcp.js";

const sample = fs.readFileSync(new URL("./fixtures/lukb-sample.csv", import.meta.url), "utf8");

function setup() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO accounts (key, name, type, institution) VALUES ('privat','Privatkonto','checking','LUKB')").run();
  return db;
}

describe("import pipeline", () => {
  it("imports, dedupes and applies seed rules", () => {
    const db = setup();
    const r1 = importStatement(db, { accountId: 1, text: sample, via: "mcp" });
    expect(r1.rowsNew).toBe(12);
    expect(r1.balanceCheck?.ok).toBe(true);
    const r2 = importStatement(db, { accountId: 1, text: sample, via: "mcp" });
    expect(r2.rowsNew).toBe(0);
    expect(r2.rowsDuplicate).toBe(12);

    const cat = (ref: string) =>
      (db.prepare("SELECT c.name FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE bank_ref = ?").get(ref) as { name: string | null }).name;
    expect(cat("3000000001")).toBe("Lohn");
    expect(cat("3000000002")).toBe("Kinder/Kita");
    expect(cat("3000000003")).toBe("Lebensmittel");
    expect(cat("3000000004")).toBe("Mobilität/ÖV");
    expect(cat("3000000006")).toBe("Gesundheit/Krankenkasse");
    expect(cat("3000000008")).toBe("Umbuchung");
    expect(cat("3000000009")).toBe("Hypothek/Zins");
    expect(cat("3000000010")).toBe("Kreditkarte (Abrechnung)");
    // end-of-day balance snapshots were recorded
    const snap = db.prepare("SELECT balance_cents FROM balance_snapshots WHERE date = '2026-10-11'").get() as { balance_cents: number };
    expect(snap.balance_cents).toBe(358395);
  });
});

describe("MCP server", () => {
  let client: Client;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    if (res.isError) throw new Error(JSON.stringify(res.content));
    return res.structuredContent as any;
  };

  beforeAll(async () => {
    const db = setup();
    const ro = db; // in-memory: share the connection for tests
    const server = createMcpServer(db, ro);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "test", version: "1" });
    await client.connect(b);
  });

  it("lists tools incl. app tools, hides app-only helpers' UI meta correctly", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["import_statement", "categorize", "summary", "query", "show_dashboard", "review_transactions", "upsert_mortgage_tranche", "record_holdings"]) {
      expect(names).toContain(n);
    }
    const dash = tools.find((t) => t.name === "show_dashboard")!;
    expect((dash._meta as any)?.ui?.resourceUri).toBe("ui://lukb-finance/dashboard.html");
  });

  it("imports via MCP, categorises with a rule, summarises", async () => {
    const rep = await call("import_statement", { content: sample });
    expect(rep.rowsNew).toBe(12);
    const { transactions } = await call("list_transactions", { uncategorized: true });
    const laden = transactions.find((t: any) => t.payee === "KLEINER LADEN XY");
    expect(laden).toBeTruthy();
    const res = await call("categorize", { ids: [laden.id], category: "Lebensmittel", rule: { field: "payee", match: "contains", pattern: "kleiner laden", set_payee: "Kleiner Laden" } });
    expect(res.updated).toBe(1);
    expect(res.rule.rule_id).toBeGreaterThan(0);

    const s = await call("summary", { from: "2026-10-01", to: "2026-10-31", group_by: "category" });
    expect(s.totals.income).toBe(7500 + 30); // salary + uncategorised refund
    const groceries = s.groups.find((g: any) => g.key === "Lebensmittel");
    expect(groceries.out).toBeCloseTo(84.35 + 12.5);
    // transfers excluded
    expect(s.groups.find((g: any) => g.key === "Umbuchung")).toBeUndefined();
  });

  it("runs read-only SQL and rejects writes", async () => {
    const r = await call("query", { sql: "SELECT COUNT(*) AS n FROM transactions" });
    expect(r.rows[0].n).toBe(12);
    await expect(call("query", { sql: "DELETE FROM transactions" })).rejects.toThrow();
  });

  it("handles mortgage tranches and investments in net worth", async () => {
    await call("upsert_account", { key: "hypo", name: "Hypothek", type: "mortgage", institution: "LUKB" });
    await call("upsert_mortgage_tranche", { account: "hypo", name: "Fest 10J", product: "fixed", principal: 400000, rate_pct: 1.5, maturity_date: "2031-06-30" });
    await call("upsert_mortgage_tranche", { account: "hypo", name: "SARON", product: "saron", principal: 200000, rate_pct: 1.4, margin_pct: 0.9 });
    const m = await call("mortgage_overview");
    expect(m.total_principal).toBe(600000);
    expect(m.expected_annual_interest).toBe(6000 + 2800);
    expect(m.weighted_rate_pct).toBeCloseTo(1.47, 2);

    await call("upsert_account", { key: "depot", name: "Depot", type: "investment" });
    await call("record_holdings", {
      account: "depot",
      date: "2026-11-30",
      positions: [
        { name: "World ETF", isin: "IE00TEST0001", asset_class: "etf", quantity: 100, price: 110, market_value: 11000, cost_basis: 9000 },
        { name: "Cash", asset_class: "cash", quantity: 1, market_value: 500 },
      ],
    });
    const p = await call("portfolio", { account: "depot" });
    expect(p.portfolios[0].market_value).toBe(11500);

    const nw = await call("net_worth");
    expect(nw.mortgages).toBe(-600000);
    expect(nw.invested).toBe(11500);
    expect(nw.liquid).toBe(3583.95);
  });

  it("serves widget resources", async () => {
    const r = await client.readResource({ uri: "ui://lukb-finance/dashboard.html" });
    const c = r.contents[0] as { text: string; mimeType: string };
    expect(c.mimeType).toBe("text/html;profile=mcp-app");
    expect(c.text).toContain("<script>");
    const d = await call("show_dashboard", { months: 3 });
    expect(d.range.months).toBe(3);
  });
});

describe("llm output parsing", () => {
  it("extracts JSON arrays from chatty / thinking output", () => {
    expect(extractJsonArray('<think>hmm</think>```json\n[{"id":1,"category":"Lebensmittel","confidence":0.9}]\n```')).toHaveLength(1);
    expect(extractJsonArray("nope")).toEqual([]);
  });
});
