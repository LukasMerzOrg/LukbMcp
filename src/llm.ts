import { config } from "./config.js";
import type { DB } from "./db.js";

/**
 * Category suggestions from a local OpenAI-compatible LLM (Ollama, Open WebUI,
 * llama.cpp server, vLLM, ...). Results are stored as *suggestions* only;
 * they become categories when accepted (by you in the review widget, or by Claude).
 */
export function llmEnabled() {
  return Boolean(config.llm.baseUrl);
}

interface Candidate {
  id: number;
  amount_cents: number;
  payee: string | null;
  description: string;
  tx_type: string | null;
}

export async function suggestCategories(db: DB, opts: { ids?: number[]; limit?: number } = {}) {
  if (!llmEnabled()) throw new Error("No local LLM configured (set LLM_BASE_URL / LLM_MODEL).");
  const limit = Math.min(opts.limit ?? 60, 200);
  const where = opts.ids?.length ? `AND id IN (${opts.ids.map(() => "?").join(",")})` : "";
  const txs = db
    .prepare(
      `SELECT id, amount_cents, payee, description, tx_type FROM transactions
       WHERE category_id IS NULL AND suggested_category_id IS NULL ${where} ORDER BY booking_date DESC LIMIT ?`,
    )
    .all(...(opts.ids ?? []), limit) as Candidate[];
  if (!txs.length) return { requested: 0, suggested: 0 };

  const categories = db.prepare("SELECT id, name, kind FROM categories ORDER BY name").all() as Array<{ id: number; name: string; kind: string }>;
  const examples = db
    .prepare(
      `SELECT t.payee, c.name AS category FROM transactions t JOIN categories c ON c.id = t.category_id
       WHERE t.payee IS NOT NULL AND t.category_source IN ('claude','manual') GROUP BY t.payee_norm ORDER BY MAX(t.id) DESC LIMIT 40`,
    )
    .all() as Array<{ payee: string; category: string }>;

  const system = [
    "You categorise Swiss bank transactions for a family household budget.",
    "Answer ONLY with a JSON array: [{\"id\": number, \"category\": string, \"confidence\": number 0..1}].",
    "Use exactly one of the given category names. If unsure, use the closest one with low confidence.",
    "Transfers between own accounts are 'Umbuchung'. Negative amounts are spending, positive are income/refunds.",
  ].join("\n");
  const user = JSON.stringify({
    categories: categories.map((c) => `${c.name} (${c.kind})`),
    known_examples: examples,
    transactions: txs.map((t) => ({ id: t.id, amount_chf: t.amount_cents / 100, type: t.tx_type, payee: t.payee, text: t.description.slice(0, 220) })),
  });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.llm.timeoutMs);
  let content: string;
  try {
    const res = await fetch(`${config.llm.baseUrl!.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", ...(config.llm.apiKey ? { authorization: `Bearer ${config.llm.apiKey}` } : {}) },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: 0,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user + "\n/no_think" },
        ],
        // honoured by vLLM / llama.cpp chat templates for Qwen3; ignored elsewhere
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    content = json.choices?.[0]?.message?.content ?? "";
  } finally {
    clearTimeout(timer);
  }

  const parsed = extractJsonArray(content);
  const byName = new Map(categories.map((c) => [c.name.toLowerCase(), c.id]));
  const valid = new Set(txs.map((t) => t.id));
  const upd = db.prepare(
    "UPDATE transactions SET suggested_category_id = ?, suggestion_source = 'llm', suggestion_confidence = ? WHERE id = ? AND category_id IS NULL",
  );
  let suggested = 0;
  db.transaction(() => {
    for (const s of parsed) {
      const catId = byName.get(String(s.category ?? "").toLowerCase());
      if (!catId || !valid.has(Number(s.id))) continue;
      suggested += upd.run(catId, clamp(Number(s.confidence ?? 0.5)), Number(s.id)).changes;
    }
  })();
  return { requested: txs.length, suggested, model: config.llm.model };
}

function clamp(n: number) {
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.5;
}

export function extractJsonArray(text: string): Array<{ id: unknown; category: unknown; confidence?: unknown }> {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(?:json)?/g, "");
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const v = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
