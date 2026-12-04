import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import fs from "node:fs";
import { z } from "zod";
import type { DB } from "./db.js";
import { toCents } from "./db.js";
import { importStatement } from "./importer.js";
import { llmEnabled, suggestCategories } from "./llm.js";
import { parsers } from "./parsers/index.js";
import { decodeText } from "./parsers/csv.js";
import { isPdf, pdfToLayoutText } from "./parsers/pdf.js";
import { applyRules, compileRule, type RuleRow } from "./rules.js";
import {
  acceptSuggestions,
  balanceHistory,
  latestBalances,
  deleteImport,
  listTransactions,
  matchTransfers,
  mortgageOverview,
  netWorth,
  portfolio,
  resolveAccount,
  resolveCategory,
  setCategory,
  summary,
} from "./services.js";
import { categoriesFor, categoryDetail, dashboard, forecastNetWorth, suggestBudgets } from "./analytics.js";
import { reviewData, widgetHtml } from "./widgets.js";

const VERSION = "0.1.0";

type Json = Record<string, unknown> | unknown[];
const ok = (data: Json, text?: string) => ({
  content: [{ type: "text" as const, text: text ?? JSON.stringify(data, null, 1) }],
  structuredContent: (Array.isArray(data) ? { items: data } : data) as Record<string, unknown>,
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const accountRef = z.string().describe("Account key, id, IBAN or name");

function monthStart(offsetMonths = 0) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + offsetMonths);
  return d.toISOString().slice(0, 10);
}
const today = () => new Date().toISOString().slice(0, 10);

const INSTRUCTIONS = `Personal finance store for Lukas' household (self-hosted). Amounts are CHF; negative = money out.
Typical flows:
- Import: when the user drops a bank CSV in the chat, pass its raw text to import_statement (account defaults to the main checking account). Then call review_transactions or list_transactions(uncategorized=true).
- Categorise: categorize(ids, category, rule=...) — prefer creating a rule for recurring payees so future imports categorise themselves. Don't invent categories; use list_categories, or upsert_category if a genuinely new one is needed.
- Analyse: summary / net_worth / mortgage_overview / portfolio; for anything else use query (read-only SQL, schema in the tool description). Use show_dashboard when the user wants to see an overview.
- Files dropped on the web upload page that could not be auto-imported (depot statements, other banks) appear in list_inbox.
Never guess transfers: transfers between own accounts belong to 'Umbuchung' (excluded from spending).`;

function setOneOff(db: DB, ids: number[], oneOff: boolean | null) {
  const upd = db.prepare("UPDATE transactions SET one_off = ? WHERE id = ?");
  let n = 0;
  db.transaction(() => {
    for (const id of ids) n += upd.run(oneOff == null ? null : oneOff ? 1 : 0, id).changes;
  })();
  return n;
}

export function createMcpServer(db: DB, ro: DB): McpServer {
  const server = new McpServer({ name: "lukb-finance", version: VERSION }, { instructions: INSTRUCTIONS });

  // ------------------------------------------------------------------ accounts
  server.registerTool(
    "list_accounts",
    { title: "List accounts", description: "All accounts with type and latest known balance.", inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => ok({ accounts: latestBalances(db) }),
  );

  server.registerTool(
    "upsert_account",
    {
      title: "Create or update account",
      description:
        "Create/update an account. Types: checking, savings, credit_card, investment (Depot), pillar3a, mortgage, cash, other. Mortgages hold tranches (see upsert_mortgage_tranche).",
      inputSchema: {
        key: z.string().regex(/^[a-z0-9-]+$/).describe("Short stable handle, e.g. 'privat', 'sparen', 'depot', 'hypo'"),
        name: z.string(),
        type: z.enum(["checking", "savings", "credit_card", "investment", "pillar3a", "mortgage", "cash", "other"]),
        institution: z.string().optional(),
        iban: z.string().optional(),
        currency: z.string().length(3).optional(),
        owner: z.string().optional(),
        is_active: z.boolean().optional(),
        notes: z.string().optional(),
      },
    },
    async (a) => {
      db.prepare(
        `INSERT INTO accounts (key, name, type, institution, iban, currency, owner, is_active, notes)
         VALUES (@key, @name, @type, @institution, @iban, @currency, @owner, @is_active, @notes)
         ON CONFLICT(key) DO UPDATE SET name=excluded.name, type=excluded.type, institution=COALESCE(excluded.institution, institution),
           iban=COALESCE(excluded.iban, iban), currency=excluded.currency, owner=COALESCE(excluded.owner, owner),
           is_active=excluded.is_active, notes=COALESCE(excluded.notes, notes)`,
      ).run({
        key: a.key,
        name: a.name,
        type: a.type,
        institution: a.institution ?? null,
        iban: a.iban?.replace(/\s/g, "") ?? null,
        currency: a.currency ?? "CHF",
        owner: a.owner ?? null,
        is_active: a.is_active === false ? 0 : 1,
        notes: a.notes ?? null,
      });
      return ok({ account: resolveAccount(db, a.key) });
    },
  );

  server.registerTool(
    "record_balance",
    {
      title: "Record account balance",
      description: "Record a manual balance snapshot (e.g. savings account, 3a, property value on an 'other' account). Mortgages: use upsert_mortgage_tranche instead.",
      inputSchema: { account: accountRef, date: isoDate, balance: z.number() },
    },
    async ({ account, date, balance }) => {
      const a = resolveAccount(db, account);
      db.prepare(
        "INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (?,?,?,'manual') ON CONFLICT(account_id, date, source) DO UPDATE SET balance_cents = excluded.balance_cents",
      ).run(a.id, date, toCents(balance));
      return ok({ account: a.key, date, balance });
    },
  );

  // ------------------------------------------------------------------ import
  server.registerTool(
    "import_statement",
    {
      title: "Import bank statement",
      description: `Import a bank export. Pass the file's raw text unchanged. Supported formats: ${parsers.map((p) => p.label).join(", ")}. Duplicates are skipped (safe to re-import overlapping exports). Rules are applied automatically; returns counts and ids of uncategorised rows.`,
      inputSchema: {
        content: z.string().optional().describe("Raw file content (CSV/text). For PDF statements pass content_base64 instead, or the PDF's layout text"),
        content_base64: z.string().optional().describe("Base64 of a binary file (PDF statement, e.g. Viseca credit card bill)"),
        account: accountRef.optional().describe("Target account (default: main checking account)"),
        filename: z.string().optional(),
        dry_run: z.boolean().optional().describe("Parse and report without writing"),
      },
    },
    async ({ content, content_base64, account, filename, dry_run }) => {
      const a = resolveAccount(db, account);
      let text = content ?? "";
      if (!text && content_base64) {
        const buf = Buffer.from(content_base64, "base64");
        text = isPdf(buf) ? await pdfToLayoutText(buf) : decodeText(buf);
      }
      if (!text) throw new Error("content or content_base64 required");
      const report = importStatement(db, { accountId: a.id, text, filename, via: "mcp", dryRun: dry_run });
      // return only the ids that still need attention (keeps the response small)
      const ids = report.newTransactionIds;
      const open = ids.length
        ? (db.prepare(`SELECT id FROM transactions WHERE category_id IS NULL AND id IN (${ids.map(() => "?").join(",")})`).all(...ids) as Array<{ id: number }>).map((r) => r.id)
        : [];
      const { newTransactionIds: _all, ...rest } = report;
      return ok({ ...rest, uncategorizedIds: open.slice(0, 100), uncategorizedIdsTruncated: open.length > 100 });
    },
  );

  server.registerTool(
    "list_imports",
    { title: "List imports", description: "Recent imports with account, file, counts and balance check.", inputSchema: { limit: z.number().int().max(200).optional() }, annotations: { readOnlyHint: true } },
    async ({ limit }) =>
      ok({
        imports: db
          .prepare(
            `SELECT i.id, a.key AS account, i.source, i.filename, i.rows_total, i.rows_new, i.rows_dup, i.balance_ok, i.via, i.imported_at
             FROM imports i JOIN accounts a ON a.id = i.account_id ORDER BY i.id DESC LIMIT ?`,
          )
          .all(limit ?? 50) as Json,
      }),
  );

  server.registerTool(
    "delete_import",
    {
      title: "Undo an import",
      description: "Delete everything an import wrote (transactions, holdings snapshot, uploaded-file entry) and rebuild the account's balances. Use to fix an import into the wrong account. Manual/Claude categorisations on those rows are lost.",
      inputSchema: { import_ids: z.array(z.number().int()).min(1) },
      annotations: { destructiveHint: true },
    },
    async ({ import_ids }) => ok({ results: import_ids.map((id) => deleteImport(db, id)) }),
  );

  server.registerTool(
    "list_inbox",
    {
      title: "List uploaded files",
      description: "Files dropped on the upload page. Status 'pending' = could not be auto-imported (unknown format, depot statements, PDFs) and needs processing.",
      inputSchema: { status: z.enum(["pending", "imported", "done", "error", "all"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ status }) => {
      const rows = db
        .prepare(`SELECT id, filename, mime, size, status, message, uploaded_at FROM inbox_files ${status && status !== "all" ? "WHERE status = ?" : ""} ORDER BY id DESC LIMIT 100`)
        .all(...(status && status !== "all" ? [status] : [])) as Json;
      return ok({ files: rows });
    },
  );

  server.registerTool(
    "read_inbox_file",
    {
      title: "Read uploaded file",
      description: "Return the content of an uploaded file (text formats as text, other files as base64, max 2 MB). Use it to process depot statements via record_holdings / record_trade, then mark_inbox_file.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const f = db.prepare("SELECT * FROM inbox_files WHERE id = ?").get(id) as Record<string, any> | undefined;
      if (!f) throw new Error(`No inbox file ${id}`);
      const buf = fs.readFileSync(f.stored_path);
      if (buf.length > 2 * 1024 * 1024) throw new Error("File too large to return");
      const isText = /^text\/|json|xml|csv/.test(f.mime ?? "") || /\.(csv|txt|xml|json)$/i.test(f.filename);
      if (isText) {
        const { decodeText } = await import("./parsers/csv.js");
        return { content: [{ type: "text" as const, text: decodeText(buf) }] };
      }
      if (f.mime === "application/pdf") {
        return {
          content: [
            { type: "text" as const, text: `PDF ${f.filename} (${buf.length} bytes) attached as embedded resource.` },
            { type: "resource" as const, resource: { uri: `inbox://${id}/${encodeURIComponent(f.filename)}`, mimeType: "application/pdf", blob: buf.toString("base64") } },
          ],
        };
      }
      return { content: [{ type: "text" as const, text: `base64:${buf.toString("base64")}` }] };
    },
  );

  server.registerTool(
    "mark_inbox_file",
    { title: "Mark uploaded file", description: "Set the status of an inbox file after processing.", inputSchema: { id: z.number().int(), status: z.enum(["pending", "imported", "done", "error"]), message: z.string().optional() } },
    async ({ id, status, message }) => {
      db.prepare("UPDATE inbox_files SET status = ?, message = COALESCE(?, message) WHERE id = ?").run(status, message ?? null, id);
      return ok({ id, status });
    },
  );

  // ------------------------------------------------------------------ transactions & categories
  server.registerTool(
    "list_transactions",
    {
      title: "List transactions",
      description: "Search transactions. Dates are ISO. 'category' also matches parent groups (e.g. 'Wohnen').",
      inputSchema: {
        account: accountRef.optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        category: z.string().optional(),
        uncategorized: z.boolean().optional(),
        search: z.string().optional().describe("Substring in payee, text or note"),
        direction: z.enum(["debit", "credit"]).optional(),
        min_amount: z.number().optional(),
        max_amount: z.number().optional(),
        limit: z.number().int().max(1000).optional(),
        offset: z.number().int().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (f) => ok({ transactions: listTransactions(db, { ...f, minAmount: f.min_amount, maxAmount: f.max_amount }) }),
  );

  server.registerTool(
    "categorize",
    {
      title: "Categorise transactions",
      description:
        "Assign a category to transactions. Optionally create a rule so future imports are categorised automatically (recommended for recurring payees). Use category=null to clear.",
      inputSchema: {
        ids: z.array(z.number().int()).min(1),
        category: z.string().nullable(),
        rule: z
          .object({
            field: z.enum(["payee", "description", "raw_type", "card_last4"]).default("payee"),
            match: z.enum(["contains", "equals", "regex", "starts_with"]).default("contains"),
            pattern: z.string(),
            direction: z.enum(["any", "debit", "credit"]).optional(),
            set_payee: z.string().optional().describe("Clean display name for the payee"),
            apply_to_existing: z.boolean().optional().describe("Also categorise other uncategorised rows that match"),
          })
          .optional(),
        note: z.string().optional(),
      },
    },
    async ({ ids, category, rule, note }) => {
      const updated = setCategory(db, ids, category, "claude");
      if (note) {
        const s = db.prepare("UPDATE transactions SET note = ? WHERE id = ?");
        for (const id of ids) s.run(note, id);
      }
      let ruleResult: unknown;
      if (rule && category) {
        const cat = resolveCategory(db, category);
        const r = db
          .prepare("INSERT INTO rules (field, match, pattern, direction, category_id, set_payee, priority, created_by) VALUES (?,?,?,?,?,?,50,'claude')")
          .run(rule.field, rule.match, rule.pattern, rule.direction ?? "any", cat.id, rule.set_payee ?? null);
        const ruleId = Number(r.lastInsertRowid);
        compileRule(db.prepare("SELECT * FROM rules WHERE id = ?").get(ruleId) as RuleRow); // validates regex
        if (rule.set_payee) {
          const s = db.prepare("UPDATE transactions SET payee = ? WHERE id = ?");
          for (const id of ids) s.run(rule.set_payee, id);
        }
        ruleResult = { rule_id: ruleId, applied: rule.apply_to_existing ? applyRules(db) : undefined };
      }
      return ok({ updated, rule: ruleResult });
    },
  );

  server.registerTool(
    "accept_suggestions",
    {
      title: "Accept category suggestions",
      description: "Turn stored suggestions (from the local LLM) into categories. Without ids, accepts all suggestions above min_confidence.",
      inputSchema: { ids: z.array(z.number().int()).optional(), min_confidence: z.number().min(0).max(1).optional() },
    },
    async ({ ids, min_confidence }) => ok({ accepted: acceptSuggestions(db, ids, min_confidence ?? 0) }),
  );

  server.registerTool(
    "suggest_categories_local",
    {
      title: "Suggest categories with the local LLM",
      description: "Ask the self-hosted LLM (Qwen) for category suggestions on uncategorised transactions. Stores suggestions only. Usually unnecessary in chat — you can categorise directly.",
      inputSchema: { ids: z.array(z.number().int()).optional(), limit: z.number().int().max(200).optional() },
    },
    async ({ ids, limit }) => {
      if (!llmEnabled()) return ok({ enabled: false, message: "LLM_BASE_URL not configured" });
      return ok(await suggestCategories(db, { ids, limit }));
    },
  );

  server.registerTool(
    "list_categories",
    { title: "List categories", description: "Categories with kind (expense, income, transfer, investment, mortgage_interest, mortgage_amortization, ignore) and optional monthly budget.", inputSchema: {}, annotations: { readOnlyHint: true } },
    async () =>
      ok({
        categories: (db.prepare("SELECT name, kind, parent, budget_monthly_cents FROM categories ORDER BY name").all() as Array<Record<string, any>>).map((c) => ({
          name: c.name,
          kind: c.kind,
          parent: c.parent,
          budget_monthly: c.budget_monthly_cents == null ? null : c.budget_monthly_cents / 100,
        })),
      }),
  );

  server.registerTool(
    "upsert_category",
    {
      title: "Create or update category",
      description: "Create or update a category. Use 'Group/Sub' names for hierarchy. Kind 'transfer' and 'ignore' are excluded from spending.",
      inputSchema: {
        name: z.string(),
        kind: z.enum(["expense", "income", "transfer", "investment", "mortgage_interest", "mortgage_amortization", "ignore"]),
        budget_monthly: z.number().nullable().optional().describe("Monthly budget in CHF; null removes it, omitted keeps it"),
        cost_type: z.enum(["fixed", "variable"]).optional().describe("Fixed costs (rent/interest, insurance, subscriptions…) vs. variable spending"),
        one_off: z.boolean().optional().describe("Bookings in this category are one-off by default (gifts, renovations, taxes); shown apart from regular spending"),
        rename_to: z.string().optional(),
      },
    },
    async ({ name, kind, budget_monthly, cost_type, one_off, rename_to }) => {
      const parent = (rename_to ?? name).includes("/") ? (rename_to ?? name).split("/")[0] : null;
      db.prepare(
        `INSERT INTO categories (name, kind, parent, budget_monthly_cents, cost_type, one_off) VALUES (@name, @kind, @parent, @budget, COALESCE(@cost_type, 'variable'), COALESCE(@one_off, 0))
         ON CONFLICT(name) DO UPDATE SET kind = excluded.kind,
           budget_monthly_cents = CASE WHEN @budget_set THEN excluded.budget_monthly_cents ELSE budget_monthly_cents END,
           cost_type = COALESCE(@cost_type, cost_type), one_off = COALESCE(@one_off, one_off)`,
      ).run({
        name,
        kind,
        parent: name.includes("/") ? name.split("/")[0] : null,
        budget: budget_monthly == null ? null : toCents(budget_monthly),
        budget_set: budget_monthly === undefined ? 0 : 1,
        cost_type: cost_type ?? null,
        one_off: one_off == null ? null : one_off ? 1 : 0,
      });
      if (rename_to) db.prepare("UPDATE categories SET name = ?, parent = ? WHERE name = ?").run(rename_to, parent, name);
      return ok({ category: rename_to ?? name, kind });
    },
  );

  server.registerTool(
    "forecast_net_worth",
    {
      title: "Net worth forecast (Monte Carlo)",
      description:
        "Monte Carlo projection of net worth: savings drawn from the last 24 months' distribution, log-normal returns on depot / 3a and on the property value. Returns yearly percentiles (p10…p90) and the assumptions used. Nominal CHF, no inflation or taxes.",
      inputSchema: {
        years: z.number().int().min(1).max(40).optional().describe("Horizon in years (default 10)"),
        invest_return_pct: z.number().min(-10).max(20).optional().describe("Expected annual return of depot / 3a in % (default 5)"),
        invest_volatility_pct: z.number().min(0).max(50).optional().describe("Annual volatility in % (default 12)"),
        property_growth_pct: z.number().min(-10).max(10).optional().describe("Annual property value growth in % (default 1.5)"),
        savings_per_month: z.number().optional().describe("Override monthly savings (default: mean of the last 24 months)"),
        invest_share: z.number().min(0).max(1).optional().describe("Share of savings invested (default: historical)"),
        amortisation_per_year: z.number().min(0).optional().describe("Direct mortgage amortisation per year (default 0)"),
        simulations: z.number().int().min(100).max(10000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => ok(forecastNetWorth(db, args)),
  );

  server.registerTool(
    "set_one_off",
    {
      title: "Mark bookings as one-off",
      description:
        "Override whether bookings count as one-off (true) or regular (false); null falls back to the category default. One-off items (big trips, gifts, renovations) are shown apart from regular spending and income on the dashboard.",
      inputSchema: { ids: z.array(z.number().int()).min(1), one_off: z.boolean().nullable() },
    },
    async ({ ids, one_off }) => ok({ updated: setOneOff(db, ids, one_off) }),
  );

  server.registerTool(
    "suggest_budgets",
    {
      title: "Suggest monthly budgets",
      description:
        "Median monthly spending per expense category over the last complete months (regular items only), rounded up to CHF 10. With apply=true the suggestions are stored as budgets (optionally only for the listed categories).",
      inputSchema: {
        months: z.number().int().min(3).max(36).optional(),
        apply: z.boolean().optional(),
        categories: z.array(z.string()).optional(),
        only_variable: z.boolean().optional().describe("Default true: budgets for variable spending only"),
      },
    },
    async ({ months, apply, categories, only_variable }) => {
      const today = new Date().toISOString().slice(0, 10);
      let list = suggestBudgets(db, today, months ?? 12);
      if (only_variable ?? true) list = list.filter((b) => b.cost_type === "variable");
      if (categories?.length) list = list.filter((b) => categories.includes(b.category));
      if (apply) {
        const upd = db.prepare("UPDATE categories SET budget_monthly_cents = ? WHERE name = ?");
        for (const b of list) upd.run(toCents(b.suggested), b.category);
      }
      return ok({ applied: Boolean(apply), budgets: list });
    },
  );

  server.registerTool(
    "list_rules",
    { title: "List rules", description: "Categorisation rules, in evaluation order (lower priority first).", inputSchema: {}, annotations: { readOnlyHint: true } },
    async () =>
      ok({
        rules: db
          .prepare(
            `SELECT r.id, r.field, r.match, r.pattern, r.direction, r.min_cents/100.0 AS min_amount, r.max_cents/100.0 AS max_amount,
                    a.key AS account, c.name AS category, r.set_payee, r.priority, r.hits, r.created_by
             FROM rules r JOIN categories c ON c.id = r.category_id LEFT JOIN accounts a ON a.id = r.account_id
             ORDER BY r.priority, r.id DESC`,
          )
          .all() as Json,
      }),
  );

  server.registerTool(
    "upsert_rule",
    {
      title: "Create or update rule",
      description: "Create (no id) or update a categorisation rule. Rules only touch uncategorised or rule-categorised rows, never manual/Claude decisions.",
      inputSchema: {
        id: z.number().int().optional(),
        field: z.enum(["payee", "description", "raw_type", "card_last4"]).default("payee"),
        match: z.enum(["contains", "equals", "regex", "starts_with"]).default("contains"),
        pattern: z.string(),
        category: z.string(),
        direction: z.enum(["any", "debit", "credit"]).optional(),
        min_amount: z.number().optional(),
        max_amount: z.number().optional(),
        account: accountRef.optional(),
        set_payee: z.string().optional(),
        priority: z.number().int().optional(),
        reapply: z.boolean().optional().describe("Re-evaluate all rule-categorised rows afterwards"),
      },
    },
    async (r) => {
      const cat = resolveCategory(db, r.category);
      const row = {
        field: r.field,
        match: r.match,
        pattern: r.pattern,
        direction: r.direction ?? "any",
        min_cents: r.min_amount == null ? null : toCents(r.min_amount),
        max_cents: r.max_amount == null ? null : toCents(r.max_amount),
        account_id: r.account ? resolveAccount(db, r.account).id : null,
        category_id: cat.id,
        set_payee: r.set_payee ?? null,
        priority: r.priority ?? 50,
      };
      compileRule({ id: 0, name: null, ...row } as RuleRow);
      let id = r.id;
      if (id) {
        db.prepare(
          "UPDATE rules SET field=@field, match=@match, pattern=@pattern, direction=@direction, min_cents=@min_cents, max_cents=@max_cents, account_id=@account_id, category_id=@category_id, set_payee=@set_payee, priority=@priority WHERE id=@id",
        ).run({ ...row, id });
      } else {
        id = Number(
          db
            .prepare(
              "INSERT INTO rules (field, match, pattern, direction, min_cents, max_cents, account_id, category_id, set_payee, priority, created_by) VALUES (@field,@match,@pattern,@direction,@min_cents,@max_cents,@account_id,@category_id,@set_payee,@priority,'claude')",
            )
            .run(row).lastInsertRowid,
        );
      }
      const applied = applyRules(db, { scope: r.reapply ? "rule" : "uncategorized" });
      return ok({ rule_id: id, applied });
    },
  );

  server.registerTool(
    "delete_rule",
    { title: "Delete rule", description: "Delete a rule. Rows it categorised stay categorised until rules are re-applied with scope 'rule'.", inputSchema: { id: z.number().int() }, annotations: { destructiveHint: true } },
    async ({ id }) => {
      db.prepare("UPDATE transactions SET rule_id = NULL WHERE rule_id = ?").run(id);
      return ok({ deleted: db.prepare("DELETE FROM rules WHERE id = ?").run(id).changes });
    },
  );

  server.registerTool(
    "match_transfers",
    {
      title: "Match own transfers",
      description: "Pair same-amount debit/credit bookings between own accounts (±days) and mark both as Umbuchung. Runs automatically after each import; never touches Claude/manual categories.",
      inputSchema: { days: z.number().int().min(0).max(10).optional() },
    },
    async ({ days }) => ok(matchTransfers(db, days ?? 3)),
  );

  server.registerTool(
    "apply_rules",
    { title: "Re-apply rules", description: "Run rules over uncategorised rows (scope 'uncategorized') or also re-evaluate rule-categorised rows (scope 'rule').", inputSchema: { scope: z.enum(["uncategorized", "rule"]).optional() } },
    async ({ scope }) => ok(applyRules(db, { scope })),
  );

  // ------------------------------------------------------------------ analysis
  server.registerTool(
    "summary",
    {
      title: "Spending / income summary",
      description: "Aggregate a period. group_by: category | parent | month | payee | account | kind. Transfers are excluded unless include_transfers. Totals: income, spending (incl. mortgage interest), saved_and_amortised, savings rate.",
      inputSchema: {
        from: isoDate.optional().describe("Default: first day of current month"),
        to: isoDate.optional().describe("Default: today"),
        group_by: z.enum(["category", "parent", "month", "payee", "account", "kind"]).optional(),
        account: accountRef.optional(),
        include_transfers: z.boolean().optional(),
        top: z.number().int().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (o) => ok(summary(db, { from: o.from ?? monthStart(), to: o.to ?? today(), groupBy: o.group_by ?? "category", account: o.account, includeTransfers: o.include_transfers, top: o.top })),
  );

  server.registerTool(
    "net_worth",
    { title: "Net worth", description: "Liquid assets, investments, credit cards and mortgages (as liabilities) per account.", inputSchema: { as_of: isoDate.optional() }, annotations: { readOnlyHint: true } },
    async ({ as_of }) => ok(netWorth(db, as_of)),
  );

  server.registerTool(
    "balance_history",
    { title: "Balance history", description: "End-of-day balances of an account (from imports and manual snapshots).", inputSchema: { account: accountRef.optional(), from: isoDate, to: isoDate.optional() }, annotations: { readOnlyHint: true } },
    async ({ account, from, to }) => ok(balanceHistory(db, account, from, to ?? today())),
  );

  server.registerTool(
    "query",
    {
      title: "Read-only SQL",
      description: `Run a read-only SQLite query (max 500 rows). Money columns are integer cents (divide by 100).
Tables: accounts(id,key,name,type,institution,iban,currency,owner,is_active)
transactions(id,account_id,booking_date,value_date,tx_date,amount_cents,currency,orig_amount_cents,orig_currency,fx_rate,balance_cents,tx_type,raw_type,payee,payee_norm,description,card_last4,category_id,category_source,suggested_category_id,note,tags)
categories(id,name,kind,parent,budget_monthly_cents)  rules(id,field,match,pattern,direction,category_id,priority,hits)
balance_snapshots(account_id,date,balance_cents,source)  holdings(account_id,date,isin,symbol,name,asset_class,quantity,price,currency,market_value_cents,cost_basis_cents)
trades(account_id,date,kind,isin,name,quantity,price,currency,amount_cents,fees_cents,tax_cents)
mortgage_tranches(account_id,name,product,principal_cents,rate_pct,margin_pct,start_date,maturity_date,interest_interval,amortization,amortization_cents_per_year,property)
imports, inbox_files.`,
      inputSchema: { sql: z.string(), params: z.array(z.union([z.string(), z.number(), z.null()])).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ sql, params }) => {
      const stmt = ro.prepare(sql);
      if (!stmt.reader) throw new Error("Only SELECT/WITH queries are allowed");
      const rows: unknown[] = [];
      for (const r of stmt.iterate(...(params ?? []))) {
        rows.push(r);
        if (rows.length >= 500) break;
      }
      return ok({ rows, truncated: rows.length >= 500 });
    },
  );

  // ------------------------------------------------------------------ investments
  server.registerTool(
    "record_holdings",
    {
      title: "Record depot positions",
      description:
        "Store a snapshot of positions for an investment / 3a account (e.g. parsed from a depot statement). market_value in CHF. With replace=true (default) the snapshot for that date is replaced.",
      inputSchema: {
        account: accountRef,
        date: isoDate,
        positions: z
          .array(
            z.object({
              name: z.string(),
              isin: z.string().optional(),
              symbol: z.string().optional(),
              asset_class: z.enum(["equity", "bond", "fund", "etf", "cash", "real_estate", "commodity", "crypto", "other"]).optional(),
              quantity: z.number(),
              price: z.number().optional(),
              currency: z.string().length(3).optional(),
              market_value: z.number().describe("CHF"),
              cost_basis: z.number().optional().describe("CHF"),
            }),
          )
          .min(1),
        replace: z.boolean().optional(),
      },
    },
    async ({ account, date, positions, replace }) => {
      const a = resolveAccount(db, account);
      if (!["investment", "pillar3a"].includes(a.type)) throw new Error(`Account ${a.key} is ${a.type}, not investment/pillar3a`);
      db.transaction(() => {
        if (replace !== false) db.prepare("DELETE FROM holdings WHERE account_id = ? AND date = ?").run(a.id, date);
        const ins = db.prepare(
          `INSERT INTO holdings (account_id, date, isin, symbol, name, asset_class, quantity, price, currency, market_value_cents, cost_basis_cents)
           VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id, date, isin, name) DO UPDATE SET quantity=excluded.quantity, price=excluded.price,
           market_value_cents=excluded.market_value_cents, cost_basis_cents=excluded.cost_basis_cents`,
        );
        for (const p of positions)
          ins.run(a.id, date, p.isin ?? null, p.symbol ?? null, p.name, p.asset_class ?? null, p.quantity, p.price ?? null, p.currency ?? "CHF", toCents(p.market_value), p.cost_basis == null ? null : toCents(p.cost_basis));
        const total = positions.reduce((s, p) => s + toCents(p.market_value), 0);
        db.prepare(
          "INSERT INTO balance_snapshots (account_id, date, balance_cents, source) VALUES (?,?,?,'holdings') ON CONFLICT(account_id, date, source) DO UPDATE SET balance_cents = excluded.balance_cents",
        ).run(a.id, date, total);
      })();
      return ok({ account: a.key, date, positions: positions.length, total: positions.reduce((s, p) => s + p.market_value, 0) });
    },
  );

  server.registerTool(
    "record_trade",
    {
      title: "Record depot transaction",
      description: "Record a buy/sell/dividend/interest/fee/tax/deposit/withdrawal on an investment account. amount in CHF, signed from the depot's cash view (buy negative, dividend positive).",
      inputSchema: {
        account: accountRef,
        date: isoDate,
        kind: z.enum(["buy", "sell", "dividend", "interest", "fee", "tax", "deposit", "withdrawal", "split"]),
        name: z.string().optional(),
        isin: z.string().optional(),
        quantity: z.number().optional(),
        price: z.number().optional(),
        currency: z.string().length(3).optional(),
        amount: z.number(),
        fees: z.number().optional(),
        tax: z.number().optional(),
        note: z.string().optional(),
        transaction_id: z.number().int().optional().describe("Linked cash transaction on the checking account"),
      },
    },
    async (t) => {
      const a = resolveAccount(db, t.account);
      const r = db
        .prepare(
          `INSERT INTO trades (account_id, date, kind, isin, name, quantity, price, currency, amount_cents, fees_cents, tax_cents, note, transaction_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(a.id, t.date, t.kind, t.isin ?? null, t.name ?? null, t.quantity ?? null, t.price ?? null, t.currency ?? "CHF", toCents(t.amount), t.fees == null ? null : toCents(t.fees), t.tax == null ? null : toCents(t.tax), t.note ?? null, t.transaction_id ?? null);
      return ok({ trade_id: Number(r.lastInsertRowid) });
    },
  );

  server.registerTool(
    "portfolio",
    { title: "Portfolio overview", description: "Latest positions, allocation, cost basis and last-12-month flows of investment and 3a accounts.", inputSchema: { account: accountRef.optional() }, annotations: { readOnlyHint: true } },
    async ({ account }) => ok({ portfolios: portfolio(db, account) }),
  );

  // ------------------------------------------------------------------ mortgage
  server.registerTool(
    "upsert_mortgage_tranche",
    {
      title: "Create or update mortgage tranche",
      description:
        "Store a mortgage tranche (Festhypothek / SARON / variable) on a mortgage account. principal = current outstanding amount (positive). For SARON, rate_pct = current all-in rate (SARON + margin). Update after amortisations or rate fixings.",
      inputSchema: {
        id: z.number().int().optional(),
        account: accountRef,
        name: z.string().describe("e.g. 'Fest 10J 2031'"),
        product: z.enum(["fixed", "saron", "variable", "other"]),
        principal: z.number().positive(),
        rate_pct: z.number(),
        margin_pct: z.number().optional(),
        start_date: isoDate.optional(),
        maturity_date: isoDate.optional(),
        interest_interval: z.enum(["monthly", "quarterly", "semiannual", "annual"]).optional(),
        amortization: z.enum(["none", "direct", "indirect"]).optional(),
        amortization_per_year: z.number().optional(),
        pillar3a_account: accountRef.optional(),
        property: z.string().optional(),
        notes: z.string().optional(),
        is_active: z.boolean().optional(),
      },
    },
    async (m) => {
      const a = resolveAccount(db, m.account);
      if (a.type !== "mortgage") throw new Error(`Account ${a.key} is ${a.type}, not mortgage`);
      const row = {
        account_id: a.id,
        name: m.name,
        product: m.product,
        principal_cents: toCents(m.principal),
        rate_pct: m.rate_pct,
        margin_pct: m.margin_pct ?? null,
        start_date: m.start_date ?? null,
        maturity_date: m.maturity_date ?? null,
        interest_interval: m.interest_interval ?? "quarterly",
        amortization: m.amortization ?? "none",
        amortization_cents_per_year: m.amortization_per_year == null ? null : toCents(m.amortization_per_year),
        pillar3a_account_id: m.pillar3a_account ? resolveAccount(db, m.pillar3a_account).id : null,
        property: m.property ?? null,
        notes: m.notes ?? null,
        is_active: m.is_active === false ? 0 : 1,
      };
      let id = m.id;
      if (id) {
        db.prepare(
          `UPDATE mortgage_tranches SET account_id=@account_id, name=@name, product=@product, principal_cents=@principal_cents, rate_pct=@rate_pct,
             margin_pct=@margin_pct, start_date=@start_date, maturity_date=@maturity_date, interest_interval=@interest_interval, amortization=@amortization,
             amortization_cents_per_year=@amortization_cents_per_year, pillar3a_account_id=@pillar3a_account_id, property=@property, notes=@notes,
             is_active=@is_active, updated_at=datetime('now') WHERE id=@id`,
        ).run({ ...row, id });
      } else {
        id = Number(
          db
            .prepare(
              `INSERT INTO mortgage_tranches (account_id, name, product, principal_cents, rate_pct, margin_pct, start_date, maturity_date, interest_interval,
                 amortization, amortization_cents_per_year, pillar3a_account_id, property, notes, is_active)
               VALUES (@account_id,@name,@product,@principal_cents,@rate_pct,@margin_pct,@start_date,@maturity_date,@interest_interval,@amortization,
                 @amortization_cents_per_year,@pillar3a_account_id,@property,@notes,@is_active)`,
            )
            .run(row).lastInsertRowid,
        );
      }
      return ok({ tranche_id: id, overview: mortgageOverview(db) });
    },
  );

  server.registerTool(
    "mortgage_overview",
    { title: "Mortgage overview", description: "Tranches, weighted rate, expected vs. actually paid interest (last 12 months), maturities and renewal windows.", inputSchema: { account: accountRef.optional() }, annotations: { readOnlyHint: true } },
    async ({ account }) => ok(mortgageOverview(db, account)),
  );

  // ------------------------------------------------------------------ MCP Apps widgets
  const DASHBOARD_URI = "ui://lukb-finance/dashboard.html";
  const REVIEW_URI = "ui://lukb-finance/review.html";

  registerAppResource(server, "Finance dashboard", DASHBOARD_URI, { mimeType: RESOURCE_MIME_TYPE, description: "Interactive monthly overview" }, async () => ({
    contents: [{ uri: DASHBOARD_URI, mimeType: RESOURCE_MIME_TYPE, text: widgetHtml("dashboard") }],
  }));
  registerAppResource(server, "Transaction review", REVIEW_URI, { mimeType: RESOURCE_MIME_TYPE, description: "Categorise transactions" }, async () => ({
    contents: [{ uri: REVIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: widgetHtml("review") }],
  }));

  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Show finance dashboard",
      description: "Render the interactive dashboard (cashflow by month, spending by category, net worth, mortgage) in the chat.",
      inputSchema: { months: z.number().int().min(1).max(36).optional().describe("Months of history (default 6)") },
      _meta: { ui: { resourceUri: DASHBOARD_URI } },
      annotations: { readOnlyHint: true },
    },
    async ({ months }) => {
      const d = dashboard(db, months ?? 12);
      const k = d.kpis;
      const r = k.rolling_12m;
      const stale = d.freshness.filter((f) => f.status === "stale" || f.status === "missing").map((f) => f.name);
      return ok(
        d,
        `Dashboard rendered. Last complete month ${k.last_month.month}: income ${k.last_month.income}, regular spending ${k.last_month.spending} (+ one-off ${k.last_month.one_off}), savings rate ${k.last_month.savings_rate ?? "–"}%, invested ${k.last_month.invested}. ` +
          `12M: income ${r.income}, spending ${r.spending}, one-off ${r.one_off}, savings rate ${r.savings_rate ?? "–"}%, invested ${r.invested}. ` +
          `YTD (${k.ytd.from}…${k.ytd.to}): income ${k.ytd.income} (+ one-off ${k.ytd.income_one_off}), spending ${k.ytd.spending}, one-off ${k.ytd.one_off}, savings rate ${k.ytd.savings_rate ?? "–"}% (all-in ${k.ytd.savings_rate_all_in ?? "–"}%). ` +
          `Net worth ${k.net_worth.now} (12M change ${k.net_worth.change_12m ?? "–"}, YTD change ${k.net_worth.change_ytd ?? "–"}).` +
          (stale.length ? ` Stale data: ${stale.join(", ")}.` : ""),
      );
    },
  );

  registerAppTool(
    server,
    "review_transactions",
    {
      title: "Review transactions",
      description: "Render an interactive table of uncategorised transactions (with local-LLM suggestions) where the user can pick categories and create rules.",
      inputSchema: { limit: z.number().int().max(300).optional() },
      _meta: { ui: { resourceUri: REVIEW_URI } },
    },
    async ({ limit }) => {
      const data = reviewData(db, limit ?? 100);
      return ok(data, `${data.transactions.length} uncategorised transactions shown for review.`);
    },
  );

  // app-only helpers (called from the widgets, hidden from the model)
  registerAppTool(
    server,
    "ui_dashboard_data",
    { title: "Dashboard data", description: "Widget helper", inputSchema: { months: z.number().int().min(1).max(36).optional() }, _meta: { ui: { resourceUri: DASHBOARD_URI, visibility: ["app"] } }, annotations: { readOnlyHint: true } },
    async ({ months }) => ok(dashboard(db, months ?? 12)),
  );
  registerAppTool(
    server,
    "ui_categories",
    {
      title: "Spending by group for a period",
      description: "Widget helper",
      inputSchema: { period: z.string().regex(/^(\d{4}-\d{2}|12m)$/) },
      _meta: { ui: { resourceUri: DASHBOARD_URI, visibility: ["app"] } },
      annotations: { readOnlyHint: true },
    },
    async ({ period }) => ok(categoriesFor(db, period)),
  );
  registerAppTool(
    server,
    "ui_category_detail",
    {
      title: "Category drill-down",
      description: "Widget helper",
      inputSchema: { group: z.string(), from: z.string(), to: z.string() },
      _meta: { ui: { resourceUri: DASHBOARD_URI, visibility: ["app"] } },
      annotations: { readOnlyHint: true },
    },
    async ({ group, from, to }) => ok(categoryDetail(db, group, from, to)),
  );
  registerAppTool(
    server,
    "ui_forecast",
    {
      title: "Forecast with custom assumptions",
      description: "Widget helper",
      inputSchema: {
        years: z.number().int().min(1).max(40).optional().describe("Horizon in years (default 10)"),
        invest_return_pct: z.number().min(-10).max(20).optional().describe("Expected annual return of depot / 3a in % (default 5)"),
        invest_volatility_pct: z.number().min(0).max(50).optional().describe("Annual volatility in % (default 12)"),
        property_growth_pct: z.number().min(-10).max(10).optional().describe("Annual property value growth in % (default 1.5)"),
        savings_per_month: z.number().optional().describe("Override monthly savings (default: mean of the last 24 months)"),
        invest_share: z.number().min(0).max(1).optional().describe("Share of savings invested (default: historical)"),
        amortisation_per_year: z.number().min(0).optional().describe("Direct mortgage amortisation per year (default 0)"),
        simulations: z.number().int().min(100).max(10000).optional(),
      },
      _meta: { ui: { resourceUri: DASHBOARD_URI, visibility: ["app"] } },
      annotations: { readOnlyHint: true },
    },
    async (args) => ok(forecastNetWorth(db, args)),
  );
  registerAppTool(
    server,
    "ui_set_one_off",
    {
      title: "Mark bookings as one-off",
      description: "Widget helper",
      inputSchema: { ids: z.array(z.number().int()).min(1), one_off: z.boolean().nullable() },
      _meta: { ui: { resourceUri: DASHBOARD_URI, visibility: ["app"] } },
    },
    async ({ ids, one_off }) => ok({ updated: setOneOff(db, ids, one_off) }),
  );
  registerAppTool(
    server,
    "ui_categorize",
    {
      title: "Categorise from widget",
      description: "Widget helper",
      inputSchema: {
        items: z.array(z.object({ id: z.number().int(), category: z.string(), make_rule: z.boolean().optional(), payee: z.string().optional() })),
      },
      _meta: { ui: { resourceUri: REVIEW_URI, visibility: ["app"] } },
    },
    async ({ items }) => {
      let updated = 0;
      let rules = 0;
      for (const it of items) {
        updated += setCategory(db, [it.id], it.category, "manual");
        if (it.make_rule && it.payee) {
          const cat = resolveCategory(db, it.category);
          db.prepare("INSERT INTO rules (field, match, pattern, direction, category_id, priority, created_by) VALUES ('payee','equals',?,'any',?,50,'manual')").run(it.payee, cat.id);
          rules++;
        }
      }
      const applied = rules ? applyRules(db) : undefined;
      return ok({ updated, rules, applied, next: reviewData(db, 100) });
    },
  );

  return server;
}
