import "server-only";

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_X = 54;
const TOP_Y = 738;
const LINE_HEIGHT = 15;
const MAX_LINE_CHARS = 84;
const LINES_PER_PAGE = 44;

/** Keep standard PDF Type1 Helvetica content strictly printable ASCII. */
function toAscii(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\t", "  ")
    .replace(/[^\x20-\x7E\n]/g, "?");
}

function escapePdfString(line: string): string {
  return line
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

function wrapLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of toAscii(text).split("\n")) {
    if (raw.length === 0) {
      out.push("");
      continue;
    }
    let remaining = raw;
    while (remaining.length > MAX_LINE_CHARS) {
      let cut = remaining.lastIndexOf(" ", MAX_LINE_CHARS);
      if (cut <= 0) cut = MAX_LINE_CHARS;
      out.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    out.push(remaining);
  }
  return out;
}

/** Build a valid multi-page PDF 1.4 document with standard Helvetica font. Zero native deps. */
export function renderSimplePdf(title: string, body: string): Buffer {
  const lines = [...wrapLines(title), "", ...wrapLines(body)];
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) {
    pages.push(lines.slice(i, i + LINES_PER_PAGE));
  }
  if (pages.length === 0) pages.push([""]);

  // Objects: 1=Catalog, 2=Pages, 3=Font(Helvetica), then per page: contentObj, pageObj
  const objects: string[] = [];
  const pageObjectIds: number[] = [];

  for (let p = 0; p < pages.length; p++) {
    const contentId = 4 + p * 2;
    const pageId = contentId + 1;
    pageObjectIds.push(pageId);

    const streamLines = [
      "BT",
      "/F1 11 Tf",
      `${LINE_HEIGHT} TL`,
      `${MARGIN_X} ${TOP_Y} Td`,
      ...pages[p]!.map((line, idx) =>
        idx === 0
          ? `(${escapePdfString(line)}) Tj`
          : `T* (${escapePdfString(line)}) Tj`,
      ),
      "ET",
    ];
    const stream = streamLines.join("\n");
    objects[contentId] =
      `<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream`;
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
  }

  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageObjectIds.length} >>`;
  objects[3] =
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "ascii")];
  const offsets: number[] = [0];
  let offset = chunks[0]!.length;

  for (let id = 1; id < objects.length; id++) {
    offsets[id] = offset;
    const entry = Buffer.from(`${id} 0 obj\n${objects[id]}\nendobj\n`, "ascii");
    chunks.push(entry);
    offset += entry.length;
  }

  const xrefOffset = offset;
  const xrefLines = [
    `xref`,
    `0 ${objects.length}`,
    `0000000000 65535 f `,
    ...offsets
      .slice(1)
      .map((pos) => `${String(pos).padStart(10, "0")} 00000 n `),
    `trailer`,
    `<< /Size ${objects.length} /Root 1 0 R >>`,
    `startxref`,
    `${xrefOffset}`,
    `%%EOF`,
    "",
  ];
  chunks.push(Buffer.from(xrefLines.join("\n"), "ascii"));
  return Buffer.concat(chunks);
}
