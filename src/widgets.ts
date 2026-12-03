import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DB } from "./db.js";
import { listTransactions } from "./services.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [process.env.WIDGETS_DIR, path.join(here, "widgets"), path.resolve(here, "../dist/widgets")].filter(Boolean) as string[];

const cache = new Map<string, string>();

export function widgetHtml(name: "dashboard" | "review"): string {
  const hit = cache.get(name);
  if (hit && process.env.NODE_ENV === "production") return hit;
  const dir = candidates.find((d) => fs.existsSync(path.join(d, `${name}.js`)));
  if (!dir) throw new Error(`Widget bundle ${name}.js not found — run "npm run build:widgets"`);
  const js = fs.readFileSync(path.join(dir, `${name}.js`), "utf8").replace(/<\/script/gi, "<\\/script");
  const css = fs.existsSync(path.join(dir, "widgets.css")) ? fs.readFileSync(path.join(dir, "widgets.css"), "utf8") : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style></head><body><div id="app"><p class="muted">Loading…</p></div><script>${js}</script></body></html>`;
  cache.set(name, html);
  return html;
}

export function reviewData(db: DB, limit: number) {
  return {
    transactions: listTransactions(db, { uncategorized: true, limit }),
    categories: (db.prepare("SELECT name, kind FROM categories ORDER BY kind, name").all() as Array<{ name: string; kind: string }>),
  };
}
