import { getDocumentProxy } from "unpdf";

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Extract text from a PDF while keeping the visual line/column layout, roughly like `pdftotext -layout`:
 * items on the same baseline become one line, and horizontal gaps become runs of spaces
 * (a gap wider than ~1.5 characters becomes at least two spaces, so column parsers can split on /\s{2,}/).
 */
export async function pdfToLayoutText(buf: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const pages: string[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const it of content.items as Array<{ str?: string; transform?: number[]; width?: number; height?: number }>) {
      if (typeof it.str !== "string" || !it.transform || !it.str.trim()) continue;
      items.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width ?? 0, h: Math.abs(it.transform[3]) || it.height || 8 });
    }
    // group into lines by baseline (tolerance: 40% of the font height)
    items.sort((a, b) => b.y - a.y || a.x - b.x);
    const lines: Item[][] = [];
    for (const it of items) {
      const line = lines.find((l) => Math.abs(l[0].y - it.y) <= Math.max(1.5, l[0].h * 0.4));
      if (line) line.push(it);
      else lines.push([it]);
    }
    lines.sort((a, b) => b[0].y - a[0].y);
    const out: string[] = [];
    for (const line of lines) {
      line.sort((a, b) => a.x - b.x);
      let s = "";
      let end = 0;
      let charW = 5;
      for (const it of line) {
        if (it.str.length) charW = it.w / it.str.length || charW;
        const gap = it.x - end;
        if (s) {
          if (gap > charW * 1.5) s += " ".repeat(Math.max(2, Math.round(gap / charW)));
          else if (gap > charW * 0.2 && !s.endsWith(" ") && !it.str.startsWith(" ")) s += " ";
        } else {
          s += " ".repeat(Math.max(0, Math.round(it.x / charW / 2)));
        }
        s += it.str;
        end = it.x + it.w;
      }
      out.push(s.replace(/\s+$/, ""));
    }
    pages.push(out.join("\n"));
  }
  await pdf.cleanup?.();
  return pages.join("\n\f\n");
}

export function isPdf(buf: Uint8Array): boolean {
  return buf.length > 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46; // %PDF
}
