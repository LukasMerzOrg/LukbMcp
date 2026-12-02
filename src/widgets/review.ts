import { callTool, chf, connectApp, h, mount } from "./common.js";

let app: Awaited<ReturnType<typeof connectApp>>;
let state: { transactions: any[]; categories: Array<{ name: string; kind: string }> } = { transactions: [], categories: [] };
const choice = new Map<number, string>();
const ruleFor = new Set<number>();

function categorySelect(tx: any) {
  const current = choice.get(tx.id) ?? tx.suggestion?.category ?? "";
  const sel = h("select", { onchange: (e: Event) => { choice.set(tx.id, (e.target as HTMLSelectElement).value); updateSave(); } }, h("option", { value: "" }, "– wählen –"));
  let group = "";
  let og: HTMLElement | null = null;
  for (const c of state.categories) {
    if (c.kind !== group) {
      group = c.kind;
      og = h("optgroup", { label: c.kind });
      sel.append(og);
    }
    og!.append(h("option", { value: c.name, selected: c.name === current }, c.name));
  }
  if (current && !choice.has(tx.id)) choice.set(tx.id, current);
  return sel;
}

let saveBtn: HTMLButtonElement;
function updateSave() {
  const n = [...choice.values()].filter(Boolean).length;
  saveBtn.textContent = `${n} speichern`;
  saveBtn.disabled = n === 0;
}

function render() {
  choice.clear();
  ruleFor.clear();
  saveBtn = h("button", { class: "primary", onclick: save }) as HTMLButtonElement;
  const rows = state.transactions.map((tx) =>
    h(
      "tr",
      {},
      h("td", { class: "muted nowrap" }, tx.date),
      h("td", {}, h("div", {}, tx.payee ?? ""), h("div", { class: "muted small", title: tx.description }, tx.type + (tx.original ? ` · ${tx.original}` : ""))),
      h("td", { class: `num ${tx.amount < 0 ? "" : "pos"}` }, chf(tx.amount)),
      h("td", {}, categorySelect(tx), tx.suggestion ? h("div", { class: "muted small" }, `Vorschlag ${Math.round((tx.suggestion.confidence ?? 0) * 100)}%`) : null),
      h("td", { class: "center" }, h("input", { type: "checkbox", title: "Regel für diesen Empfänger anlegen", onchange: (e: Event) => ((e.target as HTMLInputElement).checked ? ruleFor.add(tx.id) : ruleFor.delete(tx.id)) })),
    ),
  );
  mount(
    h(
      "div",
      { class: "wrap" },
      h(
        "div",
        { class: "toolbar" },
        h("h2", {}, "Unkategorisiert"),
        h("span", { class: "muted" }, `${state.transactions.length} Buchungen`),
        h("div", { class: "spacer" }),
        h("button", { onclick: () => app.sendMessage({ role: "user", content: [{ type: "text", text: "Kategorisiere bitte die restlichen unkategorisierten Buchungen und lege Regeln für wiederkehrende Empfänger an." }] }) }, "Rest an Claude"),
        saveBtn,
      ),
      state.transactions.length
        ? h("table", {}, h("thead", {}, h("tr", {}, ...["Datum", "Empfänger", "CHF", "Kategorie", "Regel"].map((c) => h("th", {}, c)))), h("tbody", {}, ...rows))
        : h("p", { class: "muted" }, "Alles kategorisiert 🎉"),
    ),
  );
  updateSave();
}

async function save() {
  const items = [...choice.entries()]
    .filter(([, c]) => c)
    .map(([id, category]) => {
      const tx = state.transactions.find((t) => t.id === id);
      return { id, category, make_rule: ruleFor.has(id), payee: tx?.payee ?? undefined };
    });
  saveBtn.disabled = true;
  saveBtn.textContent = "Speichere…";
  try {
    const res = await callTool(app, "ui_categorize", { items });
    state = res.next;
    render();
    app.updateModelContext?.({ content: [{ type: "text", text: `User categorised ${res.updated} transactions in the review widget and created ${res.rules} rules.` }] }).catch(() => {});
  } catch (e) {
    saveBtn.textContent = `Fehler: ${(e as Error).message}`;
  }
}

connectApp("lukb-review", (d) => {
  state = d;
  render();
}).then((a) => (app = a));
