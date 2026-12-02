import { callTool, chf, connectApp, h, mount, svg } from "./common.js";

type Data = any;
let app: Awaited<ReturnType<typeof connectApp>>;
let months = 6;

function kpi(label: string, value: string, sub?: string, tone?: "pos" | "neg") {
  return h("div", { class: "kpi" }, h("div", { class: "kpi-label" }, label), h("div", { class: `kpi-value ${tone ?? ""}` }, value), sub ? h("div", { class: "kpi-sub" }, sub) : null);
}

function monthlyChart(rows: Array<{ month: string; income: number; spending: number }>) {
  const W = 640, H = 200, pad = 28;
  const max = Math.max(1, ...rows.flatMap((r) => [r.income, r.spending]));
  const bw = (W - pad * 2) / Math.max(rows.length, 1);
  const y = (v: number) => H - pad - (v / max) * (H - pad * 2);
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": "Income and spending per month" });
  for (const t of [0, 0.5, 1]) {
    const v = max * t;
    g.append(svg("line", { x1: pad, x2: W - pad, y1: y(v), y2: y(v), class: "grid" }));
    g.append(svg("text", { x: 2, y: y(v) + 4, class: "axis" }, document.createTextNode(chf(v / 1000, 0) + "k")));
  }
  rows.forEach((r, i) => {
    const x = pad + i * bw + bw * 0.15;
    const w = bw * 0.33;
    const title = (t: string) => { const e = svg("title"); e.textContent = t; return e; };
    g.append(svg("rect", { x, y: y(r.income), width: w, height: Math.max(0, H - pad - y(r.income)), class: "bar-in", rx: 2 }, title(`${r.month} Einnahmen ${chf(r.income)}`)));
    g.append(svg("rect", { x: x + w + 2, y: y(r.spending), width: w, height: Math.max(0, H - pad - y(r.spending)), class: "bar-out", rx: 2 }, title(`${r.month} Ausgaben ${chf(r.spending)}`)));
    g.append(svg("text", { x: x + w, y: H - 8, class: "axis", "text-anchor": "middle" }, document.createTextNode(r.month.slice(5) + "." + r.month.slice(2, 4))));
  });
  return h("div", {}, g, h("div", { class: "legend" }, h("span", { class: "dot in" }), "Einnahmen ", h("span", { class: "dot out" }), "Ausgaben"));
}

function groupBars(cur: Array<{ key: string; out: number }>, prev: Array<{ key: string; out: number }>) {
  const prevMap = new Map(prev.map((p) => [p.key, p.out]));
  const rows = cur.filter((g) => g.out > 0).slice(0, 12);
  const max = Math.max(1, ...rows.map((r) => r.out));
  return h(
    "div",
    { class: "bars" },
    ...rows.map((r) => {
      const p = prevMap.get(r.key);
      const delta = p ? r.out - p : null;
      return h(
        "div",
        { class: "bar-row", title: p != null ? `Vormonat: ${chf(p)}` : "" },
        h("div", { class: "bar-label" }, r.key),
        h("div", { class: "bar-track" }, h("div", { class: "bar-fill", style: { width: `${(r.out / max) * 100}%` } })),
        h("div", { class: "bar-value" }, chf(r.out, 0)),
        h("div", { class: `bar-delta ${delta != null && delta > 0 ? "neg" : "pos"}` }, delta == null ? "" : `${delta > 0 ? "+" : ""}${chf(delta, 0)}`),
      );
    }),
  );
}

function render(d: Data) {
  const t = d.current.totals;
  const nw = d.net_worth;
  const m = d.mortgage;
  const head = h(
    "div",
    { class: "toolbar" },
    h("h2", {}, "Finanzen"),
    h("span", { class: "muted" }, d.last_booking ? `letzte Buchung ${d.last_booking}` : "noch keine Daten"),
    h("div", { class: "spacer" }),
    ...[3, 6, 12].map((n) => h("button", { class: n === months ? "active" : "", onclick: () => reload(n) }, `${n}M`)),
  );
  const kpis = h(
    "div",
    { class: "kpis" },
    kpi("Einnahmen (Monat)", chf(t.income, 0), `Vormonat ${chf(d.previous_month.totals.income, 0)}`),
    kpi("Ausgaben (Monat)", chf(t.spending, 0), `Vormonat ${chf(d.previous_month.totals.spending, 0)}`),
    kpi("Sparquote", t.savings_rate == null ? "–" : `${t.savings_rate}%`, `Cashflow ${chf(t.net_cashflow, 0)}`, (t.net_cashflow ?? 0) >= 0 ? "pos" : "neg"),
    kpi("Nettovermögen", chf(nw.net_worth_excl_property, 0), `Hypotheken ${chf(nw.mortgages, 0)}`),
  );
  const uncategorized = t.uncategorized_count
    ? h("div", { class: "notice" }, `${t.uncategorized_count} Buchungen diesen Monat ohne Kategorie. `, h("button", { onclick: () => app.sendMessage({ role: "user", content: [{ type: "text", text: "Bitte die unkategorisierten Buchungen kategorisieren." }] }) }, "Claude fragen"))
    : null;

  const mortgage = m.tranches.length
    ? h(
        "section",
        {},
        h("h3", {}, `Hypothek · ${chf(m.total_principal, 0)} · Ø ${m.weighted_rate_pct ?? "–"}% · ${chf(m.expected_monthly_interest, 0)}/Mt`),
        h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...["Tranche", "Produkt", "Betrag", "Zins", "Fällig", ""].map((c) => h("th", {}, c)))),
          h(
            "tbody",
            {},
            ...m.tranches.map((tr: any) =>
              h("tr", {}, h("td", {}, tr.name), h("td", {}, tr.product), h("td", { class: "num" }, chf(tr.principal, 0)), h("td", { class: "num" }, `${tr.rate_pct}%`), h("td", {}, tr.maturity_date ?? "–"), h("td", { class: "warn" }, tr.renewal_window ? "⚠ Erneuerung" : "")),
            ),
          ),
        ),
      )
    : null;

  const accounts = h(
    "section",
    {},
    h("h3", {}, "Konten"),
    h(
      "table",
      {},
      h("tbody", {}, ...nw.accounts.map((a: any) => h("tr", {}, h("td", {}, a.name), h("td", { class: "muted" }, a.type), h("td", { class: "num" }, chf(a.balance, 0)), h("td", { class: "muted" }, a.as_of ?? "")))),
    ),
  );

  const budgets = d.budgets.length
    ? h(
        "section",
        {},
        h("h3", {}, "Budgets (Monat)"),
        h(
          "div",
          { class: "bars" },
          ...d.budgets.map((b: any) =>
            h("div", { class: "bar-row" }, h("div", { class: "bar-label" }, b.category), h("div", { class: "bar-track" }, h("div", { class: `bar-fill ${b.spent > b.budget ? "over" : ""}`, style: { width: `${Math.min(100, (b.spent / b.budget) * 100)}%` } })), h("div", { class: "bar-value" }, `${chf(b.spent, 0)} / ${chf(b.budget, 0)}`), h("div", {})),
          ),
        ),
      )
    : null;

  mount(
    h(
      "div",
      { class: "wrap" },
      head,
      kpis,
      uncategorized,
      h("section", {}, h("h3", {}, "Einnahmen vs. Ausgaben"), monthlyChart(d.monthly)),
      h("section", {}, h("h3", {}, "Ausgaben nach Bereich (Monat, Δ Vormonat)"), groupBars(d.current.groups, d.previous_month.groups)),
      budgets,
      mortgage,
      accounts,
    ),
  );
}

async function reload(n: number) {
  months = n;
  render(await callTool(app, "ui_dashboard_data", { months }));
}

connectApp("lukb-dashboard", (d) => {
  if (d?.range?.months) months = d.range.months;
  render(d);
}).then((a) => (app = a));
