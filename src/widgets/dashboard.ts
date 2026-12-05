import { callTool, chf, connectApp, h, mount, svg } from "./common.js";

type Data = any;
let app: Awaited<ReturnType<typeof connectApp>>;
let data: Data;
let months = 12;
let period = ""; // "YYYY-MM" or "12m"
let catView: Data; // { month, label, groups, biggest }
let openGroup: string | null = null;
let detail: Data | null = null;
let trend: Data | null = null;
let busy = false;

const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const monthShort = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]}`;
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(2, 4)}`;
const pct = (n: number | null | undefined) => (n == null ? "–" : `${n.toLocaleString("de-CH", { maximumFractionDigits: 1 })}%`);
const signed = (n: number) => `${n > 0 ? "+" : ""}${chf(n, 0)}`;
const monthEnd = (m: string) => {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0));
  return d.toISOString().slice(0, 10);
};
const title = (t: string) => {
  const e = svg("title");
  e.textContent = t;
  return e;
};

function kpi(label: string, value: string, subs: Array<string | null>, tone?: "pos" | "neg" | "") {
  return h(
    "div",
    { class: "kpi" },
    h("div", { class: "kpi-label" }, label),
    h("div", { class: `kpi-value ${tone ?? ""}` }, value),
    ...subs.filter(Boolean).map((s) => h("div", { class: "kpi-sub" }, s!)),
  );
}

// ------------------------------------------------------------------ cashflow chart

function cashflowChart(rows: Data[], current: string, selected: string) {
  const W = 660, H = 230, padL = 34, padB = 26, padT = 10;
  const regular = rows.flatMap((r) => [r.income, r.spending]);
  // scale on regular values so a single huge one-off (gift, renovation) does not flatten every other month
  const max = Math.max(1, ...regular) * 1.25;
  const bw = (W - padL - 8) / Math.max(rows.length, 1);
  const y = (v: number) => H - padB - (Math.min(v, max) / max) * (H - padB - padT);
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": "Einnahmen, Ausgaben und Investitionen pro Monat" });
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const v = max * t;
    g.append(svg("line", { x1: padL, x2: W - 4, y1: y(v), y2: y(v), class: "grid" }));
    g.append(svg("text", { x: padL - 4, y: y(v) + 3, class: "axis", "text-anchor": "end" }, document.createTextNode(`${Math.round(v / 1000)}k`)));
  }
  rows.forEach((r, i) => {
    const x0 = padL + i * bw;
    const w = bw * 0.36;
    const xi = x0 + bw * 0.1;
    const xo = xi + w + 1;
    const partial = r.month === current;
    const grp = svg("g", { class: `month ${r.month === selected ? "selected" : ""} ${partial ? "partial" : ""}`, style: "cursor:pointer" });
    grp.addEventListener("click", () => selectPeriod(r.month));
    grp.append(svg("rect", { x: x0 + 1, y: padT - 4, width: bw - 2, height: H - padB - padT + 8, class: "hit", rx: 4 }));
    // income: regular + one-off on top
    const yi = y(r.income);
    grp.append(svg("rect", { x: xi, y: yi, width: w, height: H - padB - yi, class: "bar-in", rx: 2 }, title(`${monthName(r.month)} · Einnahmen ${chf(r.income, 0)}`)));
    if (r.income_one_off > 0) {
      const top = y(r.income + r.income_one_off);
      grp.append(svg("rect", { x: xi, y: top, width: w, height: Math.max(1, yi - top), class: "bar-in-once", rx: 2 }, title(`einmalige Einnahmen ${chf(r.income_one_off, 0)}`)));
      if (r.income + r.income_one_off > max) grp.append(svg("text", { x: xi + w / 2, y: padT + 6, class: "axis clip", "text-anchor": "middle" }, document.createTextNode(`${Math.round((r.income + r.income_one_off) / 1000)}k↑`)));
    }
    // spending: fixed, variable, one-off stacked
    let acc = 0;
    for (const [v, cls, label] of [
      [r.fixed, "bar-fixed", "Fixkosten"],
      [r.variable, "bar-out", "variabel"],
      [r.one_off, "bar-once", "einmalig"],
    ] as Array<[number, string, string]>) {
      if (v <= 0) continue;
      const top = y(acc + v);
      const bottom = y(acc);
      grp.append(svg("rect", { x: xo, y: top, width: w, height: Math.max(0.5, bottom - top), class: cls }, title(`${monthName(r.month)} · ${label} ${chf(v, 0)}`)));
      acc += v;
    }
    if (acc > max) grp.append(svg("text", { x: xo + w / 2, y: padT + 6, class: "axis clip", "text-anchor": "middle" }, document.createTextNode(`${Math.round(acc / 1000)}k↑`)));
    // invested marker
    if (r.invested > 0) grp.append(svg("circle", { cx: x0 + bw / 2, cy: y(r.invested), r: 3, class: "dot-inv" }, title(`investiert ${chf(r.invested, 0)}`)));
    grp.append(svg("text", { x: x0 + bw / 2, y: H - 8, class: "axis", "text-anchor": "middle" }, document.createTextNode(monthShort(r.month) + (r.month.endsWith("-01") ? ` ${r.month.slice(2, 4)}` : ""))));
    g.append(grp);
  });
  return h(
    "div",
    {},
    g,
    h(
      "div",
      { class: "legend" },
      h("span", { class: "sw in" }), "Einnahmen",
      h("span", { class: "sw in-once" }), "einmalig",
      h("span", { class: "sw fixed" }), "Fixkosten",
      h("span", { class: "sw out" }), "variabel",
      h("span", { class: "sw once" }), "einmalig",
      h("span", { class: "sw inv round" }), "investiert",
      h("span", { class: "muted" }, " · Monat anklicken für Details"),
    ),
  );
}

// ------------------------------------------------------------------ categories + drill-down

function periodRange(p: string) {
  if (p === "12m") return { from: data.kpis.rolling_12m.from, to: data.kpis.rolling_12m.to };
  const end = monthEnd(p);
  return { from: `${p}-01`, to: end > data.today ? data.today : end };
}

async function selectPeriod(p: string) {
  if (busy) return;
  busy = true;
  period = p;
  openGroup = null;
  detail = null;
  try {
    catView = await callTool(app, "ui_categories", { period: p });
  } finally {
    busy = false;
  }
  render();
}

async function toggleGroup(group: string) {
  if (openGroup === group) {
    openGroup = null;
    detail = null;
    trend = null;
    render();
    return;
  }
  openGroup = group;
  detail = null;
  trend = null;
  render();
  const r = periodRange(period);
  const trendFrom = data.monthly[0]?.month ? `${data.monthly[0].month}-01` : r.from;
  [detail, trend] = await Promise.all([
    callTool(app, "ui_category_detail", { group, from: r.from, to: r.to }),
    callTool(app, "ui_category_detail", { group, from: trendFrom, to: data.today }),
  ]);
  render();
}

async function setOneOff(id: number, value: boolean | null) {
  await callTool(app, "ui_set_one_off", { ids: [id], one_off: value });
  const r = periodRange(period);
  const group = openGroup!;
  [data, catView, detail] = await Promise.all([
    callTool(app, "ui_dashboard_data", { months }),
    callTool(app, "ui_categories", { period }),
    callTool(app, "ui_category_detail", { group, from: r.from, to: r.to }),
  ]);
  render();
}

function sparkline(rows: Array<{ month: string; spent: number }>) {
  const W = 300, H = 46;
  const max = Math.max(1, ...rows.map((r) => r.spent));
  const bw = W / Math.max(rows.length, 1);
  const g = svg("svg", { viewBox: `0 0 ${W} ${H + 12}`, class: "spark" });
  rows.forEach((r, i) => {
    const hgt = (Math.max(0, r.spent) / max) * H;
    g.append(svg("rect", { x: i * bw + 1, y: H - hgt, width: bw - 2, height: Math.max(hgt, 0.5), class: r.month === period ? "bar-out sel" : "bar-out", rx: 1 }, title(`${monthName(r.month)}: ${chf(r.spent, 0)}`)));
    if (i % Math.ceil(rows.length / 6) === 0) g.append(svg("text", { x: i * bw + bw / 2, y: H + 10, class: "axis", "text-anchor": "middle" }, document.createTextNode(monthShort(r.month))));
  });
  return g;
}

function detailPanel() {
  if (!detail) return h("div", { class: "detail muted" }, "Lade…");
  const d = detail;
  return h(
    "div",
    { class: "detail" },
    h(
      "div",
      { class: "detail-grid" },
      h(
        "div",
        {},
        h("div", { class: "detail-h" }, `Verlauf (${trend ? trend.monthly.length : "…"} Monate)`),
        trend ? sparkline(trend.monthly) : h("span", { class: "muted" }, "…"),
        d.categories.length > 1
          ? h("div", { class: "mini" }, h("div", { class: "detail-h" }, "Unterkategorien"), ...d.categories.map((c: Data) => h("div", { class: "mini-row" }, h("span", {}, c.category.includes("/") ? c.category.split("/")[1] : c.category), h("span", { class: "num" }, chf(c.spent, 0)))))
          : null,
      ),
      h("div", { class: "mini" }, h("div", { class: "detail-h" }, "Top Empfänger"), ...d.payees.slice(0, 8).map((p: Data) => h("div", { class: "mini-row" }, h("span", { class: "ellipsis" }, `${p.payee}${p.count > 1 ? ` (${p.count}×)` : ""}`), h("span", { class: "num" }, chf(p.spent, 0))))),
    ),
    h("div", { class: "detail-h" }, `${d.count} Buchungen · ${chf(d.total, 0)}`),
    h(
      "table",
      { class: "tx" },
      h("thead", {}, h("tr", {}, h("th", {}, "Datum"), h("th", {}, "Empfänger"), h("th", {}, "Kategorie"), h("th", { class: "num" }, "CHF"), h("th", { title: "Einmalige Ausgabe — separat von den laufenden Kosten" }, "einmalig"))),
      h(
        "tbody",
        {},
        ...d.transactions.map((t: Data) =>
          h(
            "tr",
            { class: t.one_off ? "once" : "" },
            h("td", { class: "nowrap" }, dmy(t.date)),
            h("td", { class: "ellipsis", title: `${t.payee} · ${t.account}` }, t.payee),
            h("td", { class: "muted ellipsis" }, t.category?.includes("/") ? t.category.split("/")[1] : t.category ?? "–"),
            h("td", { class: `num ${t.amount > 0 ? "pos" : ""}` }, chf(-t.amount)),
            h(
              "td",
              { class: "center" },
              h("input", {
                type: "checkbox",
                checked: t.one_off,
                title: t.one_off_override == null ? "Standard der Kategorie" : "manuell gesetzt",
                onchange: (e: Event) => setOneOff(t.id, (e.target as HTMLInputElement).checked),
              }),
            ),
          ),
        ),
      ),
    ),
    d.transactions.length < d.count ? h("div", { class: "muted small" }, `neueste ${d.transactions.length} von ${d.count} angezeigt`) : null,
  );
}

function categorySection() {
  const groups: Data[] = catView?.groups ?? [];
  const max = Math.max(1, ...groups.map((g) => Math.max(g.spent, g.avg)));
  const lastMonth = data.kpis.last_month.month;
  const chips = h(
    "div",
    { class: "chips" },
    ...[data.kpis.current_month.month, lastMonth].map((m: string) => h("button", { class: period === m ? "active" : "", onclick: () => selectPeriod(m) }, m === data.kpis.current_month.month ? `${monthShort(m)} (bis heute)` : monthName(m))),
    h("button", { class: period === "12m" ? "active" : "", onclick: () => selectPeriod("12m") }, "Ø 12 Monate"),
    period !== "12m" && period !== lastMonth && period !== data.kpis.current_month.month ? h("button", { class: "active" }, monthName(period)) : null,
  );
  const rows = groups
    .filter((g) => g.spent > 0 || g.avg > 20)
    .map((g) => {
      const regular = g.spent - g.one_off;
      const delta = period === "12m" ? null : g.spent - g.avg;
      const open = openGroup === g.group;
      const row = h(
        "div",
        { class: `bar-row click ${open ? "open" : ""}`, onclick: () => toggleGroup(g.group), title: `Ø 12M ${chf(g.avg, 0)} — anklicken für Details` },
        h("div", { class: "bar-label" }, `${open ? "▾" : "▸"} ${g.group}`),
        h(
          "div",
          { class: "bar-track" },
          h("div", { class: "bar-fill", style: { width: `${(Math.max(regular, 0) / max) * 100}%` } }),
          g.one_off > 0 ? h("div", { class: "bar-fill once", style: { width: `${(g.one_off / max) * 100}%` } }) : null,
          period !== "12m" && g.avg > 0 ? h("div", { class: "avg-mark", style: { left: `${(g.avg / max) * 100}%` } }) : null,
        ),
        h("div", { class: "bar-value" }, chf(g.spent, 0)),
        h("div", { class: `bar-delta ${delta == null ? "" : delta > 0 ? "neg" : "pos"}` }, delta == null || Math.abs(delta) < 1 ? "" : signed(delta)),
      );
      return open ? h("div", {}, row, detailPanel()) : row;
    });
  return h(
    "section",
    {},
    h("div", { class: "sec-head" }, h("h3", {}, `Ausgaben nach Bereich · ${catView?.label === "Ø pro Monat (12M)" ? "Ø pro Monat, letzte 12 Monate" : monthName(period)}`), chips),
    h("div", { class: "muted small" }, period === "12m" ? "Monatsdurchschnitt inkl. einmaliger Ausgaben (hell)" : "Strich = Ø 12 Monate · Δ zum Durchschnitt · hell = einmalig"),
    h("div", { class: "bars" }, ...rows),
    catView?.biggest?.length
      ? h(
          "details",
          {},
          h("summary", {}, "Grösste Buchungen im Zeitraum"),
          h("table", {}, h("tbody", {}, ...catView.biggest.map((b: Data) => h("tr", {}, h("td", { class: "nowrap" }, dmy(b.date)), h("td", { class: "ellipsis" }, b.payee), h("td", { class: "muted" }, b.category ?? "–"), h("td", { class: "num" }, chf(-b.amount, 0)), h("td", { class: "muted small" }, b.one_off ? "einmalig" : ""))))),
        )
      : null,
  );
}

// ------------------------------------------------------------------ other sections

function fixedSection() {
  const f = data.fixed_costs;
  const r = data.kpis.rolling_12m;
  return h(
    "section",
    {},
    h("h3", {}, `Fixkosten · Ø ${chf(f.monthly_total, 0)} / Monat`),
    h("div", { class: "muted small" }, `Basis, die jeden Monat anfällt (Ø 12M). Variable Ausgaben Ø ${chf(r.avg.variable, 0)}, einmalige Ø ${chf(r.avg.one_off, 0)} pro Monat.`),
    h("table", {}, h("tbody", {}, ...f.items.map((i: Data) => h("tr", {}, h("td", {}, i.category), h("td", { class: "num" }, `${chf(i.monthly, 0)} / Mt`), h("td", { class: "num muted" }, `${chf(i.yearly, 0)} / Jahr`))))),
  );
}

function budgetSection() {
  const b = data.budgets;
  if (!b.items.length)
    return h(
      "section",
      {},
      h("h3", {}, "Budgets"),
      h("div", { class: "notice" }, "Noch keine Budgets gesetzt. ", h("button", { onclick: () => ask("Schlag mir Monatsbudgets aus den letzten 12 Monaten vor (suggest_budgets).") }, "Claude Vorschläge machen lassen")),
    );
  return h(
    "section",
    {},
    h("h3", {}, `Budgets · ${monthName(b.month)} (Monat zu ${Math.round(b.pace * 100)}% vorbei)`),
    h(
      "div",
      { class: "bars" },
      ...b.items.map((it: Data) => {
        const used = it.budget ? it.spent / it.budget : 0;
        const ahead = used > b.pace + 0.1;
        return h(
          "div",
          { class: "bar-row" },
          h("div", { class: "bar-label" }, it.category),
          h("div", { class: "bar-track" }, h("div", { class: `bar-fill ${used > 1 ? "over" : ahead ? "ahead" : "ok"}`, style: { width: `${Math.min(100, used * 100)}%` } }), h("div", { class: "pace-mark", style: { left: `${b.pace * 100}%` } })),
          h("div", { class: "bar-value" }, `${chf(it.spent, 0)} / ${chf(it.budget, 0)}`),
          h("div", { class: `bar-delta ${used > 1 ? "neg" : ""}` }, `${Math.round(used * 100)}%`),
        );
      }),
    ),
  );
}

let fc: Data | null = null; // forecast with user-chosen assumptions
const fcArgs = { years: 10, invest_return_pct: 5, property_growth_pct: 1.5 };

async function updateForecast(patch: Partial<typeof fcArgs>) {
  Object.assign(fcArgs, patch);
  fc = await callTool(app, "ui_forecast", fcArgs);
  render();
}

function netWorthSection() {
  const hist: Data[] = data.net_worth_long?.length ? data.net_worth_long : data.net_worth_history;
  const f: Data = fc ?? data.forecast;
  const nw = data.net_worth;
  const W = 660, H = 220, padL = 46, padB = 22, padT = 10, padR = 8;
  const t = (iso: string) => Date.parse(iso.length === 7 ? iso + "-15" : iso);
  const t0 = t(hist[0].date), tNow = t(data.today);
  const years: Data[] = f?.years ?? [];
  const tEnd = years.length ? t(`${years[years.length - 1].year}-${data.today.slice(5)}`) : tNow;
  const vals = [...hist.map((p) => p.net_worth), ...years.flatMap((y) => [y.p10, y.p90])];
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.08 || 1;
  const min = lo - pad, max = hi + pad;
  const x = (ms: number) => padL + ((ms - t0) / Math.max(tEnd - t0, 1)) * (W - padL - padR);
  const y = (v: number) => H - padB - ((v - min) / (max - min)) * (H - padB - padT);
  const yearMs = (o: number) => t(`${Number(data.today.slice(0, 4)) + o}-${data.today.slice(5)}`);
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": "Nettovermögen: Verlauf und Prognose" });
  for (const k of [0, 0.25, 0.5, 0.75, 1]) {
    const v = min + (max - min) * k;
    g.append(svg("line", { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: "grid" }));
    g.append(svg("text", { x: padL - 4, y: y(v) + 3, class: "axis", "text-anchor": "end" }, document.createTextNode(Math.abs(v) >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : `${Math.round(v / 1000)}k`)));
  }
  const y0 = new Date(t0).getUTCFullYear(), y1 = new Date(tEnd).getUTCFullYear();
  const stepY = Math.max(1, Math.ceil((y1 - y0) / 8));
  for (let yr = y0 + 1; yr <= y1; yr += stepY) {
    const ms = Date.UTC(yr, 0, 1);
    g.append(svg("line", { x1: x(ms), x2: x(ms), y1: padT, y2: H - padB, class: "grid faint" }));
    g.append(svg("text", { x: x(ms), y: H - 6, class: "axis", "text-anchor": "middle" }, document.createTextNode(String(yr))));
  }
  if (years.length) {
    const band = (a: string, b: string, cls: string) =>
      svg("polygon", { class: cls, points: [...years.map((p) => `${x(yearMs(p.offset))},${y(p[a])}`), ...[...years].reverse().map((p) => `${x(yearMs(p.offset))},${y(p[b])}`)].join(" ") });
    g.append(band("p10", "p90", "fan-outer"), band("p25", "p75", "fan-inner"));
    g.append(svg("polyline", { class: "fan-median", points: years.map((p) => `${x(yearMs(p.offset))},${y(p.p50)}`).join(" ") }));
    for (const p of years) if (p.offset > 0) g.append(svg("circle", { cx: x(yearMs(p.offset)), cy: y(p.p50), r: 6, class: "hit-dot" }, title(`${p.year}: Median ${chf(p.p50, 0)}\n50%: ${chf(p.p25, 0)} – ${chf(p.p75, 0)}\n80%: ${chf(p.p10, 0)} – ${chf(p.p90, 0)}`)));
    g.append(svg("line", { x1: x(tNow), x2: x(tNow), y1: padT, y2: H - padB, class: "now-line" }));
  }
  g.append(svg("polyline", { class: "nw-line", points: hist.map((p) => `${x(t(p.date))},${y(p.net_worth)}`).join(" ") }));
  for (const p of hist) {
    g.append(svg("circle", { cx: x(t(p.date)), cy: y(p.net_worth), r: 4, class: "hit-dot" }, title(`${monthName(p.month)}: ${chf(p.net_worth, 0)}${p.estimated ? " (teilweise geschätzt)" : ""}\nLiquidität ${chf(p.liquid, 0)} · Anlagen ${chf(p.invested, 0)} · Immobilie ${chf(p.property, 0)} · Hypothek ${chf(p.mortgage, 0)}`)));
  }

  const sel = (label: string, key: keyof typeof fcArgs, options: number[], fmt: (n: number) => string) =>
    h("label", { class: "ctl" }, label, h("select", { onchange: (e: Event) => updateForecast({ [key]: Number((e.target as HTMLSelectElement).value) }) }, ...options.map((o) => h("option", { value: o, selected: fcArgs[key] === o }, fmt(o)))));
  const last = years[years.length - 1];
  const a = f?.assumptions;
  return h(
    "section",
    {},
    h("h3", {}, `Nettovermögen · ${chf(nw.net_worth, 0)}${data.kpis.net_worth.change_12m != null ? ` · 12M ${signed(data.kpis.net_worth.change_12m)}` : ""}`),
    g,
    h("div", { class: "legend" }, h("span", { class: "sw inv" }), "Verlauf", h("span", { class: "sw fan" }), "Prognose 50% / 80%", h("span", { class: "muted" }, " · Punkte anfahren für Werte")),
    h("div", { class: "controls" }, sel("Horizont", "years", [5, 10, 20, 30], (n) => `${n} J.`), sel("Rendite Anlagen", "invest_return_pct", [2, 3, 4, 5, 6, 7], (n) => `${n}%`), sel("Immobilie", "property_growth_pct", [0, 1, 1.5, 2, 3], (n) => `${n}%`)),
    last
      ? h(
          "div",
          { class: "strip" },
          h("strong", {}, `${last.year}: Median ${chf(last.p50, 0)}`),
          ` · 80%-Bereich ${chf(last.p10, 0)} – ${chf(last.p90, 0)}`,
          h("div", { class: "muted small" }, `Annahmen: Sparen ${chf(a.savings_per_month, 0)}/Mt (± ${chf(a.savings_sd, 0)}, Ø ${f.basis.months_of_history} Monate, ohne Schenkungen), davon ${Math.round(a.invest_share * 100)}% angelegt · Rendite ${a.invest_return_pct}% ± ${a.invest_volatility_pct}% · Immobilie ${a.property_growth_pct}%/J. · Hypothek konstant · nominal, ohne Steuern/Inflation · ${a.simulations} Simulationen${f.probability_cash_below_zero > 0 ? ` · in ${f.probability_cash_below_zero}% der Pfade reicht das Bargeld nicht und Anlagen werden verkauft` : ""}`),
        )
      : null,
    h(
      "div",
      { class: "nw-split" },
      ...[
        ["Liquidität", nw.liquid + nw.credit_cards],
        ["Anlagen & 3a", nw.invested],
        ["Immobilie", nw.other],
        ["Hypothek", nw.mortgages],
      ].map(([l, v]) => h("div", {}, h("div", { class: "kpi-label" }, l as string), h("div", { class: "num strong" }, chf(v as number, 0)))),
    ),
    hist.some((p) => p.estimated) ? h("div", { class: "muted small" }, "Depot- und Immobilienwerte sind vor ihrem ersten erfassten Stand fortgeschrieben (geschätzt).") : null,
  );
}

function recurringSection() {
  const r = data.recurring;
  const active = r.items.filter((i: Data) => i.active);
  const ended = r.items.filter((i: Data) => !i.active);
  const row = (i: Data) => h("tr", { class: i.active ? "" : "muted" }, h("td", { class: "ellipsis" }, i.payee), h("td", { class: "muted ellipsis" }, i.category), h("td", { class: "muted" }, i.interval), h("td", { class: "num" }, chf(i.amount, 2)), h("td", { class: "num" }, chf(i.yearly, 0)), h("td", { class: "muted nowrap" }, dmy(i.last)));
  const head = h("thead", {}, h("tr", {}, ...["Empfänger", "Kategorie", "Rhythmus", "Betrag", "pro Jahr", "zuletzt"].map((c, i) => h("th", { class: i >= 3 && i <= 4 ? "num" : "" }, c))));
  return h(
    "section",
    {},
    h("h3", {}, `Abos & wiederkehrende Zahlungen · ${chf(r.yearly_total, 0)} / Jahr (${chf(r.yearly_total / 12, 0)} / Mt)`),
    h("table", {}, head, h("tbody", {}, ...active.map(row))),
    ended.length ? h("details", {}, h("summary", {}, `${ended.length} beendet / ausgesetzt`), h("table", {}, h("tbody", {}, ...ended.map(row)))) : null,
  );
}

function mortgageSection() {
  const m = data.mortgage;
  if (!m.tranches.length) return null;
  return h(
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
  );
}

function accountsSection() {
  const bal = new Map(data.net_worth.accounts.map((a: Data) => [a.account, a]));
  const badge = (s: string, age: number | null) =>
    s === "ok" ? h("span", { class: "badge ok" }, "aktuell") : s === "stale" ? h("span", { class: "badge stale" }, `${age} Tage alt`) : s === "missing" ? h("span", { class: "badge stale" }, "keine Daten") : h("span", { class: "badge" }, "manuell");
  return h(
    "section",
    {},
    h("h3", {}, "Konten & Datenstand"),
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, h("th", {}, "Konto"), h("th", { class: "num" }, "Saldo"), h("th", {}, "Daten bis"), h("th", {}, ""))),
      h(
        "tbody",
        {},
        ...data.freshness.map((f: Data) => {
          const b = bal.get(f.account) as Data | undefined;
          return h("tr", {}, h("td", {}, f.name), h("td", { class: "num" }, chf(b?.balance, 0)), h("td", { class: "muted nowrap" }, f.data_until ? dmy(f.data_until) : "–"), h("td", {}, badge(f.status, f.age_days)));
        }),
      ),
    ),
  );
}

function ask(text: string) {
  app.sendMessage({ role: "user", content: [{ type: "text", text }] });
}

// ------------------------------------------------------------------ page

function render() {
  const d = data;
  const k = d.kpis;
  const L = k.last_month;
  const C = k.current_month;
  const R = k.rolling_12m;
  const head = h(
    "div",
    { class: "toolbar" },
    h("h2", {}, "Finanzen"),
    h("span", { class: "muted" }, d.last_booking ? `Buchungen bis ${dmy(d.last_booking)}` : "noch keine Daten"),
    h("div", { class: "spacer" }),
    ...[6, 12, 24].map((n) => h("button", { class: n === months ? "active" : "", onclick: () => reload(n) }, `${n}M`)),
  );
  const stale = d.freshness.filter((f: Data) => f.status === "stale" || f.status === "missing");
  const staleNote = stale.length
    ? h("div", { class: "notice" }, `Veraltete Daten: ${stale.map((f: Data) => `${f.name}${f.age_days != null ? ` (${f.age_days} T.)` : ""}`).join(", ")}`)
    : null;

  const Y = k.ytd;
  const kpis = h(
    "div",
    { class: "kpis" },
    kpi(`Einnahmen ${monthName(L.month)}`, chf(L.income, 0), [`Ø 12M ${chf(R.avg.income, 0)}`, L.income_one_off ? `+ einmalig ${chf(L.income_one_off, 0)}` : null, `YTD ${chf(Y.income, 0)}${Y.income_one_off ? ` + einmalig ${chf(Y.income_one_off, 0)}` : ""}`]),
    kpi(`Ausgaben ${monthName(L.month)}`, chf(L.spending, 0), [`fix ${chf(L.fixed, 0)} · variabel ${chf(L.variable, 0)}`, L.one_off ? `+ einmalig ${chf(L.one_off, 0)}` : `Ø 12M ${chf(R.avg.spending, 0)}`, `YTD ${chf(Y.spending, 0)}${Y.one_off ? ` + einmalig ${chf(Y.one_off, 0)}` : ""}`]),
    kpi(`Sparquote ${monthShort(L.month)}`, pct(L.savings_rate), [`12M ${pct(R.savings_rate)} · inkl. einmalig ${pct(R.savings_rate_all_in)}`, `YTD ${pct(Y.savings_rate)} · inkl. einmalig ${pct(Y.savings_rate_all_in)}`, `investiert Ø ${chf(R.avg.invested, 0)}/Mt`], L.savings_rate == null ? "" : L.savings_rate >= 0 ? "pos" : "neg"),
    kpi("Nettovermögen", chf(d.net_worth.net_worth, 0), [k.net_worth.change_12m != null ? `12M ${signed(k.net_worth.change_12m)}` : null, k.net_worth.change_ytd != null ? `YTD ${signed(k.net_worth.change_ytd)}` : null, `Hypothek ${chf(d.net_worth.mortgages, 0)}`]),
  );
  const currentStrip = h(
    "div",
    { class: "strip" },
    h("strong", {}, `${monthName(C.month)} bis ${dmy(C.through)}: `),
    `Ausgaben ${chf(C.spending, 0)}`,
    C.one_off ? ` (+ ${chf(C.one_off, 0)} einmalig)` : "",
    ` · Einnahmen ${chf(C.income, 0)}`,
    C.salary_pending ? h("span", { class: "muted" }, " · Lohn noch nicht eingegangen") : "",
  );

  mount(
    h(
      "div",
      { class: "wrap" },
      head,
      staleNote,
      kpis,
      currentStrip,
      h("section", {}, h("h3", {}, "Cashflow pro Monat"), cashflowChart(d.monthly, C.month, period)),
      categorySection(),
      budgetSection(),
      fixedSection(),
      netWorthSection(),
      recurringSection(),
      mortgageSection(),
      accountsSection(),
    ),
  );
}

async function reload(n: number) {
  months = n;
  data = await callTool(app, "ui_dashboard_data", { months });
  render();
}

connectApp("lukb-dashboard", (d) => {
  if (!d?.kpis) return;
  data = d;
  if (d.range?.months) months = d.range.months;
  period = d.categories.month;
  catView = { month: d.categories.month, label: d.categories.month, groups: d.categories.groups, biggest: d.biggest };
  render();
}).then((a) => (app = a));
