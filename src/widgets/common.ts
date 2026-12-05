import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

export async function connectApp(name: string, onData: (data: any) => void): Promise<App> {
  const app = new App({ name, version: "1.0.0" });
  const applyCtx = (ctx: Partial<McpUiHostContext> | undefined) => {
    if (!ctx) return;
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  };
  app.onhostcontextchanged = applyCtx;
  app.ontoolresult = (res) => {
    if (res.structuredContent) onData(res.structuredContent);
  };
  await app.connect();
  applyCtx(app.getHostContext());
  app.setupSizeChangedNotifications();
  return app;
}

export async function callTool(app: App, name: string, args: Record<string, unknown>) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) throw new Error((res.content?.[0] as { text?: string })?.text ?? "Tool error");
  return res.structuredContent as any;
}

const nf = new Intl.NumberFormat("de-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf0 = new Intl.NumberFormat("de-CH", { maximumFractionDigits: 0 });
export const chf = (n: number | null | undefined, digits = 2) => (n == null ? "–" : (digits ? nf : nf0).format(n));

export function h(tag: string, attrs: Record<string, any> = {}, ...children: Array<Node | string | null | undefined | false>) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

export function svg(tag: string, attrs: Record<string, any> = {}, ...children: Node[]) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  el.append(...children);
  return el;
}

export function mount(node: Node) {
  const root = document.getElementById("app")!;
  root.replaceChildren(node);
}
