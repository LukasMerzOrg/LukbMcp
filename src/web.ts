import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { config } from "./config.js";
import type { DB } from "./db.js";
import { importStatement } from "./importer.js";
import { llmEnabled, suggestCategories } from "./llm.js";
import { decodeText } from "./parsers/csv.js";
import { isPdf, pdfToLayoutText } from "./parsers/pdf.js";
import { detectParser } from "./parsers/index.js";
import { acceptSuggestions } from "./services.js";

/**
 * Minimal drop-a-file page for the unattended path. Meant to sit behind the
 * reverse proxy's forward-auth (Authelia). Known formats are imported directly;
 * everything else lands in the inbox for Claude (list_inbox / read_inbox_file).
 */
export function uploadRouter(db: DB) {
  const r = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.upload.maxBytes, files: 20 } });
  fs.mkdirSync(config.inboxDir, { recursive: true });

  const guard = (req: Request, res: Response, next: NextFunction) => {
    const h = config.upload.requireHeader;
    if (h && !req.header(h)) return res.status(401).send(`Missing ${h} header — serve this page through the authenticating reverse proxy.`);
    next();
  };
  r.use(guard);

  r.get("/", (_req, res) => {
    res.type("html").send(PAGE);
  });

  r.get("/api/status", (_req, res) => {
    const accounts = db.prepare("SELECT key, name, type, notes FROM accounts WHERE is_active = 1 ORDER BY type, key").all();
    const recent = db
      .prepare(
        `SELECT i.id, a.key AS account, i.filename, i.rows_total, i.rows_new, i.rows_dup, i.balance_ok, i.imported_at, i.via
         FROM imports i JOIN accounts a ON a.id = i.account_id ORDER BY i.id DESC LIMIT 10`,
      )
      .all();
    const inbox = db.prepare("SELECT id, filename, status, message, uploaded_at FROM inbox_files ORDER BY id DESC LIMIT 10").all();
    const counts = db
      .prepare(
        `SELECT SUM(category_id IS NULL) AS uncategorized, SUM(category_id IS NULL AND suggested_category_id IS NOT NULL) AS suggested,
                MAX(booking_date) AS last_booking FROM transactions`,
      )
      .get();
    res.json({ accounts, recent, inbox, counts, llm: llmEnabled() });
  });

  r.post("/api/upload", upload.array("files"), async (req, res) => {
    const files = (req.files as Express.Multer.File[]) ?? [];
    const accountKey = String(req.body.account ?? "");
    const inboxOnly = String(req.body.inbox_only ?? "") === "1";
    const account = (accountKey
      ? db.prepare("SELECT id, key FROM accounts WHERE key = ?").get(accountKey)
      : inboxOnly
        ? undefined
        : db.prepare("SELECT id, key FROM accounts WHERE type = 'checking' AND is_active = 1 ORDER BY id LIMIT 1").get()) as { id: number; key: string } | undefined;

    const results: unknown[] = [];
    const newIds: number[] = [];
    for (const f of files) {
      // multer decodes multipart filenames as latin1; browsers send UTF-8
      const fixed = Buffer.from(f.originalname, "latin1").toString("utf8");
      if (!fixed.includes("\uFFFD")) f.originalname = fixed;
      const sha = crypto.createHash("sha256").update(f.buffer).digest("hex");
      const safe = f.originalname.replace(/[^\w.\-]+/g, "_").slice(-120);
      const stored = path.join(config.inboxDir, `${new Date().toISOString().slice(0, 10)}_${sha.slice(0, 8)}_${safe}`);
      const existing = db.prepare("SELECT id, status FROM inbox_files WHERE sha256 = ?").get(sha) as { id: number; status: string } | undefined;
      if (existing) {
        results.push({ file: f.originalname, status: "duplicate-file", inbox_id: existing.id });
        continue;
      }
      fs.writeFileSync(stored, f.buffer);
      const inboxId = Number(
        db
          .prepare("INSERT INTO inbox_files (filename, stored_path, mime, size, sha256, account_id) VALUES (?,?,?,?,?,?)")
          .run(f.originalname, stored, f.mimetype, f.size, sha, account?.id ?? null).lastInsertRowid,
      );

      const looksText = /text|csv|xml|json/.test(f.mimetype) || /\.(csv|txt|xml)$/i.test(f.originalname);
      let text = looksText ? decodeText(f.buffer) : "";
      if (!text && isPdf(f.buffer)) {
        try {
          text = await pdfToLayoutText(f.buffer);
        } catch (e) {
          console.error("pdf text extraction failed:", (e as Error).message);
        }
      }
      if (!text || !detectParser(text)) {
        results.push({ file: f.originalname, status: "inbox", inbox_id: inboxId, message: "Unknown format — ask Claude to process it (list_inbox)." });
        continue;
      }
      if (!account) {
        const msg = inboxOnly ? "Kein Konto gewählt — Claude ordnet es zu" : "Noch kein Konto vorhanden";
        db.prepare("UPDATE inbox_files SET message = ? WHERE id = ?").run(msg, inboxId);
        results.push({ file: f.originalname, status: "inbox", inbox_id: inboxId, message: msg });
        continue;
      }
      try {
        const report = importStatement(db, { accountId: account.id, text, filename: f.originalname, via: "upload" });
        db.prepare("UPDATE inbox_files SET status = 'imported', message = ? WHERE id = ?").run(`import #${report.importId}: ${report.rowsNew} new`, inboxId);
        newIds.push(...report.newTransactionIds);
        results.push({ file: f.originalname, status: "imported", report: { ...report, newTransactionIds: undefined } });
      } catch (e) {
        db.prepare("UPDATE inbox_files SET status = 'error', message = ? WHERE id = ?").run((e as Error).message, inboxId);
        results.push({ file: f.originalname, status: "error", message: (e as Error).message });
      }
    }

    let llm: unknown;
    if (newIds.length && llmEnabled() && config.llm.autoSuggest) {
      // fire and forget: results show up as suggestions in the review widget
      suggestCategories(db, { ids: newIds, limit: 200 }).catch((e) => console.error("llm suggest failed:", e.message));
      llm = "running in background";
    }
    res.json({ results, llm });
  });

  r.post("/api/accounts", express.json(), (req, res) => {
    const { key, name, type, iban } = req.body ?? {};
    const types = ["checking", "savings", "credit_card", "investment", "pillar3a", "mortgage", "cash", "other"];
    if (!/^[a-z0-9-]+$/.test(key ?? "") || !name || !types.includes(type)) return res.status(400).json({ error: "key (a-z0-9-), name and valid type required" });
    try {
      db.prepare("INSERT INTO accounts (key, name, type, institution, iban) VALUES (?,?,?,'LUKB',?)").run(key, name, type, iban ? String(iban).replace(/\s/g, "") : null);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  r.post("/api/suggest", async (_req, res) => {
    if (!llmEnabled()) return res.status(400).json({ error: "LLM not configured" });
    try {
      res.json(await suggestCategories(db, { limit: 200 }));
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  r.post("/api/accept", express.json(), (req, res) => {
    const min = Number(req.body?.min_confidence ?? 0.8);
    res.json({ accepted: acceptSuggestions(db, undefined, min) });
  });

  return r;
}

const PAGE = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Finanzen · Upload</title>
<style>
:root{color-scheme:light dark;--b:rgba(127,127,127,.3);--s:rgba(127,127,127,.08);--a:#2f6fdb}
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:760px;margin:24px auto;padding:0 16px}
h1{font-size:20px} h2{font-size:15px;margin-top:28px}
#drop{border:2px dashed var(--b);border-radius:12px;padding:36px;text-align:center;background:var(--s);cursor:pointer}
#drop.over{border-color:var(--a)}
select,button{font:inherit;padding:6px 10px;border-radius:8px;border:1px solid var(--b);background:var(--s);color:inherit}
button.primary{background:var(--a);color:#fff;border-color:var(--a)}
table{width:100%;border-collapse:collapse;font-size:13px} td,th{padding:4px 6px;border-bottom:1px solid var(--b);text-align:left}
.ok{color:#2e9e6b}.err{color:#d9653b}.muted{opacity:.7}
pre{background:var(--s);padding:10px;border-radius:8px;overflow:auto;font-size:12px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0}
</style></head><body>
<h1>Finanzen · Kontoauszug hochladen</h1>
<div class="row"><span id="stats" class="muted"></span></div>
<div id="drop">CSV-Dateien hierher ziehen oder klicken (mehrere möglich)<br><span class="muted">Kontoauszüge und Positionen (Depot/3a) werden importiert · andere Dateien landen in der Inbox für Claude</span>
<input id="file" type="file" multiple hidden></div>
<div id="queue"></div>
<details id="newacc"><summary>Neues Konto anlegen</summary>
<div class="row"><input id="na-key" placeholder="key, z.B. sparen-lang" size="16"><input id="na-name" placeholder="Name" size="22">
<select id="na-type"><option value="checking">Privat-/Zahlungskonto</option><option value="savings">Sparkonto</option><option value="investment">Depot / Fondssparplan</option><option value="pillar3a">Säule 3a</option><option value="credit_card">Kreditkarte</option><option value="mortgage">Hypothek</option><option value="other">Andere</option></select>
<input id="na-iban" placeholder="IBAN (optional)" size="26"><button id="na-save">Anlegen</button></div></details>
<div id="out"></div>
<div class="row" id="llmrow" hidden>
  <button id="suggest">Lokales LLM: Vorschläge erzeugen</button>
  <button id="accept">Vorschläge ≥ 80% übernehmen</button>
</div>
<h2>Letzte Importe</h2><table id="imports"></table>
<h2>Inbox</h2><table id="inbox"></table>
<script>
const $=s=>document.querySelector(s);
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
let ACCOUNTS=[]; let PENDING=[];
const norm=t=>String(t||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/^[0-9a-f]{8}-/,"").replace(/\.(csv|txt|xml|pdf)$/,"").replace(/s_ule/g,"saule").replace(/[^a-z0-9]+/g," ").trim();
function guess(fname){
  const f=" "+norm(fname)+" "; let best="", score=0;
  for(const a of ACCOUNTS){
    const cands=[a.key, a.name, ...(String(a.notes||"").match(/alias:([^;]*)/i)?.[1].split(",")||[])].map(norm).filter(Boolean);
    for(const c of cands){ const sc = f.includes(" "+c+" ") ? 100+c.length : c.split(" ").filter(w=>w.length>2 && f.includes(" "+w+" ")).length*10;
      if(sc>score){score=sc;best=a.key;} }
  }
  return score>=10?best:"";
}
async function refresh(){
  const s=await (await fetch("api/status")).json();
  ACCOUNTS=s.accounts;
  $("#stats").textContent=(s.counts.uncategorized||0)+" unkategorisiert"+(s.counts.suggested?" · "+s.counts.suggested+" mit Vorschlag":"")+(s.counts.last_booking?" · letzte Buchung "+s.counts.last_booking:"");
  $("#llmrow").hidden=!s.llm;
  $("#imports").innerHTML="<tr><th>#</th><th>Konto</th><th>Datei</th><th>neu</th><th>dup</th><th>Saldo</th><th>Zeit</th></tr>"+s.recent.map(i=>"<tr><td>"+i.id+"</td><td>"+esc(i.account)+"</td><td>"+esc(i.filename)+"</td><td>"+i.rows_new+"</td><td>"+i.rows_dup+"</td><td>"+(i.balance_ok==null?"":i.balance_ok?'<span class=ok>✓</span>':'<span class=err>✗</span>')+"</td><td class=muted>"+esc(i.imported_at)+"</td></tr>").join("");
  $("#inbox").innerHTML="<tr><th>#</th><th>Datei</th><th>Status</th><th>Info</th></tr>"+s.inbox.map(i=>"<tr><td>"+i.id+"</td><td>"+esc(i.filename)+"</td><td>"+esc(i.status)+"</td><td class=muted>"+esc(i.message)+"</td></tr>").join("");
  renderQueue();
}
function renderQueue(){
  if(!PENDING.length){$("#queue").innerHTML="";return;}
  const opts=a=>'<option value="">– Inbox (Claude) –</option>'+ACCOUNTS.map(x=>'<option value="'+esc(x.key)+'"'+(x.key===a?" selected":"")+'>'+esc(x.name)+' ('+esc(x.type)+')</option>').join("");
  $("#queue").innerHTML='<table><tr><th>Datei</th><th>Konto</th></tr>'+PENDING.map((p,i)=>'<tr><td>'+esc(p.file.name)+'</td><td><select data-i="'+i+'">'+opts(p.account)+'</select></td></tr>').join("")+'</table><div class="row"><button class="primary" id="go">'+PENDING.length+' Datei(en) importieren</button><button id="clear">Leeren</button></div>';
  document.querySelectorAll("#queue select").forEach(s=>s.onchange=e=>{PENDING[+e.target.dataset.i].account=e.target.value});
  $("#go").onclick=sendAll; $("#clear").onclick=()=>{PENDING=[];renderQueue()};
}
function addFiles(files){ for(const f of files) PENDING.push({file:f, account:guess(f.name)}); renderQueue(); }
async function sendAll(){
  const items=PENDING; PENDING=[]; renderQueue(); const out=[];
  $("#out").innerHTML="<p class=muted>Lade hoch…</p>";
  for(const p of items){
    const fd=new FormData(); fd.append("account",p.account); fd.append("inbox_only",p.account?"":"1"); fd.append("files",p.file);
    const j=await (await fetch("api/upload",{method:"POST",body:fd})).json();
    for(const x of j.results){
      if(x.status==="imported"&&x.report.holdings) out.push('<p class=ok>✓ '+esc(x.file)+' → '+esc(x.report.account)+': '+x.report.holdings.positions+' Positionen, Marktwert CHF '+x.report.holdings.marketValue.toFixed(2)+'</p>');
      else if(x.status==="imported") out.push('<p class=ok>✓ '+esc(x.file)+' → '+esc(x.report.account)+': '+x.report.rowsNew+' neu, '+x.report.rowsDuplicate+' Duplikate, '+x.report.categorizedByRules+' per Regel, '+x.report.uncategorized+' offen'+(x.report.balanceCheck&&!x.report.balanceCheck.ok?' · <span class=err>Saldo-Prüfung fehlgeschlagen</span>':'')+'</p>');
      else out.push('<p class="'+(x.status==="error"?"err":"muted")+'">'+esc(x.file)+': '+esc(x.status)+' '+esc(x.message||"")+'</p>');
    }
    $("#out").innerHTML=out.join("")+'<p class=muted>…</p>';
  }
  $("#out").innerHTML=out.join(""); refresh();
}
const drop=$("#drop");
drop.onclick=()=>$("#file").click();
$("#file").onchange=e=>{addFiles(e.target.files); e.target.value="";};
drop.ondragover=e=>{e.preventDefault();drop.classList.add("over")};
drop.ondragleave=()=>drop.classList.remove("over");
drop.ondrop=e=>{e.preventDefault();drop.classList.remove("over");addFiles(e.dataTransfer.files)};
$("#na-save").onclick=async()=>{const body={key:$("#na-key").value.trim(),name:$("#na-name").value.trim(),type:$("#na-type").value,iban:$("#na-iban").value.trim()};
  const r=await fetch("api/accounts",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});const j=await r.json();
  $("#out").innerHTML=r.ok?"<p class=ok>Konto "+esc(body.key)+" angelegt</p>":"<p class=err>"+esc(j.error)+"</p>"; if(r.ok){$("#na-key").value=$("#na-name").value=$("#na-iban").value="";} await refresh();
  PENDING.forEach(p=>{if(!p.account)p.account=guess(p.file.name)}); renderQueue();};
$("#suggest").onclick=async()=>{$("#out").innerHTML="<p class=muted>LLM läuft…</p>";const j=await (await fetch("api/suggest",{method:"POST"})).json();$("#out").innerHTML="<pre>"+esc(JSON.stringify(j,null,1))+"</pre>";refresh()};
$("#accept").onclick=async()=>{const j=await (await fetch("api/accept",{method:"POST",headers:{"content-type":"application/json"},body:'{"min_confidence":0.8}'})).json();$("#out").innerHTML="<p class=ok>"+j.accepted+" Vorschläge übernommen</p>";refresh()};
refresh();
</script></body></html>`;
