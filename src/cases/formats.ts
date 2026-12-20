import { posix } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

export const officeMime = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;
export type OfficeFormat = keyof typeof officeMime;
export type OfficeCell = { ref: string; value: string; formula?: string; sharedFormulaRef?: string };
export type OfficeInspection = {
  format: OfficeFormat;
  text: string;
  sheets?: { name: string; cells: OfficeCell[] }[];
  slides?: string[];
};
export type ExportSheet = { name: string; rows: (string | number | boolean | null)[][] };

const MAX_INPUT = 8 * 1024 * 1024;
const MAX_INFLATED = 32 * 1024 * 1024;
const MAX_CELLS = 10_000;
const MAX_TEXT = 500_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const mainType = (format: OfficeFormat) => officeMime[format] + ".main+xml";
const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNs = "http://schemas.openxmlformats.org/package/2006";
const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function check(ok: unknown, message = "Invalid or unsupported Office document"): asserts ok {
  if (!ok) throw new Error(message);
}

// Only ordinary single-disk ZIP archives. Never write archive entries to disk.
function unzip(data: Buffer): Map<string, Buffer> {
  check(data.length <= MAX_INPUT, "Office document exceeds 8 MiB");
  let end = data.length - 22;
  while (end >= 0 && end >= data.length - 65_557 &&
    (data.readUInt32LE(end) !== 0x06054b50 || end + 22 + data.readUInt16LE(end + 20) !== data.length)) end--;
  check(end >= 0 && end >= data.length - 65_557 && data.readUInt32LE(end + 4) === 0);
  const count = data.readUInt16LE(end + 10);
  check(count > 0 && count <= 1024 && data.readUInt16LE(end + 8) === count);
  const directory = data.readUInt32LE(end + 16);
  check(directory + data.readUInt32LE(end + 12) === end);
  const names = new Set<string>();
  const entries: {
    name: string; offset: number; after: number; input: Buffer; method: number; size: number; crc: number;
  }[] = [];
  let cursor = directory;
  let total = 0;
  for (let i = 0; i < count; i++) {
    check(cursor + 46 <= end && data.readUInt32LE(cursor) === 0x02014b50);
    const flags = data.readUInt16LE(cursor + 8);
    const method = data.readUInt16LE(cursor + 10);
    const crc = data.readUInt32LE(cursor + 16);
    const packed = data.readUInt32LE(cursor + 20);
    const size = data.readUInt32LE(cursor + 24);
    const length = data.readUInt16LE(cursor + 28);
    const offset = data.readUInt32LE(cursor + 42);
    check(!(flags & ~0x080e) && (method === 0 || method === 8) && data.readUInt16LE(cursor + 34) === 0);
    total += size;
    check(total <= MAX_INFLATED, "Expanded Office document exceeds 32 MiB");
    check(length > 0 && length <= 1024 && cursor + 46 + length <= end);
    const nameBytes = data.subarray(cursor + 46, cursor + 46 + length);
    const name = utf8.decode(nameBytes);
    check(!/[\\:\x00-\x1f]/.test(name) && !name.startsWith("/") && !name.includes("//") &&
      !name.split("/").some(part => part === "." || part === "..") && !names.has(name.toLowerCase()));
    names.add(name.toLowerCase());
    cursor += 46 + length + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32);

    check(offset + 30 <= directory && data.readUInt32LE(offset) === 0x04034b50);
    check(data.readUInt16LE(offset + 6) === flags && data.readUInt16LE(offset + 8) === method &&
      data.readUInt16LE(offset + 26) === length && data.subarray(offset + 30, offset + 30 + length).equals(nameBytes));
    const start = offset + 30 + length + data.readUInt16LE(offset + 28);
    let after = start + packed;
    check(after <= directory);
    let fields = offset + 14;
    if (flags & 8) {
      check([crc, packed, size].every((n, index) => {
        const local = data.readUInt32LE(fields + index * 4);
        return local === 0 || local === n;
      }));
      fields = after + (data.readUInt32LE(after) === 0x08074b50 ? 4 : 0);
      after = fields + 12;
    }
    check(after <= directory && data.readUInt32LE(fields) === crc &&
      data.readUInt32LE(fields + 4) === packed && data.readUInt32LE(fields + 8) === size);
    entries.push({ name, offset, after, input: data.subarray(start, start + packed), method, size, crc });
  }
  check(cursor === end);
  entries.sort((a, b) => a.offset - b.offset);
  check(entries.every((entry, i) => entry.offset === (i ? entries[i - 1].after : 0)) && entries.at(-1)?.after === directory);
  const files = new Map<string, Buffer>();
  for (const { name, input, method, size, crc } of entries) {
    let bytes = input;
    if (method === 8) {
      // Node's info option returns the stream too. Reject unused bytes following the Deflate stream.
      const result = inflateRawSync(input, { maxOutputLength: Math.max(size, 1), info: true }) as unknown as {
        buffer: Buffer; engine: { bytesWritten: number };
      };
      check(result.engine.bytesWritten === input.length);
      bytes = result.buffer;
    }
    check(bytes.length === size && crc32(bytes) === crc);
    files.set(name, bytes);
  }
  return files;
}

type Element = { name: string; attrs: Record<string, string>; children: Element[]; text: string };
const badXml = /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u;
function unescapeXml(s: string): string {
  return s.replace(/&(?:amp;|quot;|apos;|lt;|gt;|#(?:x[\da-fA-F]{1,6}|\d{1,7});)?/g, token => {
    switch (token) {
      case "&amp;": return "&";
      case "&quot;": return '"';
      case "&apos;": return "'";
      case "&lt;": return "<";
      case "&gt;": return ">";
      default: {
        check(token.startsWith("&#"));
        const value = token[2] === "x" ? parseInt(token.slice(3), 16) : parseInt(token.slice(2), 10);
        check(value <= 0x10ffff && !badXml.test(String.fromCodePoint(value)));
        return String.fromCodePoint(value);
      }
    }
  });
}

// Parse a bounded UTF-8 XML subset. No DTDs, custom entities or processing instructions.
function readXml(bytes: Buffer | undefined, root: string): Element {
  check(bytes && bytes.length <= 8 * 1024 * 1024);
  const xml = utf8.decode(bytes).replace(/\r\n?/g, "\n");
  check(!badXml.test(xml));
  const tag = /<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)/y;
  const attr = /\s+([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const close = /\s*(\/?)>/y;
  const doc: Element = { name: "", attrs: {}, children: [], text: "" };
  const stack = [{ node: doc, qname: "" }];
  let cursor = /^<\?xml\s+version\s*=\s*("1\.0"|'1\.0')(?:\s+encoding\s*=\s*("utf-8"|'utf-8'))?(?:\s+standalone\s*=\s*("(?:yes|no)"|'(?:yes|no)'))?\s*\?>/i.exec(xml)?.[0].length ?? 0;
  let nodes = 0;
  while (cursor < xml.length) {
    const parent = stack.at(-1)!.node;
    if (xml.startsWith("<!--", cursor)) {
      const end = xml.indexOf("--", cursor + 4);
      check(end !== -1 && xml[end + 2] === ">");
      cursor = end + 3;
    } else if (xml.startsWith("<![CDATA[", cursor)) {
      const end = xml.indexOf("]]>", cursor + 9);
      check(end !== -1 && parent !== doc);
      parent.text += xml.slice(cursor + 9, end);
      cursor = end + 3;
    } else if (xml[cursor] !== "<") {
      const end = xml.indexOf("<", cursor);
      const s = xml.slice(cursor, end === -1 ? undefined : end);
      check(!s.includes("]]>") && (parent !== doc || !s.trim()));
      parent.text += unescapeXml(s);
      cursor += s.length;
    } else {
      tag.lastIndex = cursor;
      const match = tag.exec(xml);
      check(match && match[2].length <= 256);
      const [, closing, qname] = match;
      const attrs: Record<string, string> = Object.create(null);
      cursor = tag.lastIndex;
      if (!closing) {
        attr.lastIndex = cursor;
        let found;
        let count = 0;
        while ((found = attr.exec(xml))) {
          check(++count <= 256 && found[1].length <= 256 && !(found[1] in attrs));
          attrs[found[1]] = unescapeXml(found[2] ?? found[3]);
          cursor = attr.lastIndex;
        }
      }
      close.lastIndex = cursor;
      const end = close.exec(xml);
      check(end);
      cursor = close.lastIndex;
      if (closing) {
        check(!end[1] && stack.length > 1 && stack.pop()!.qname === qname);
      } else {
        check(++nodes <= 150_000 && stack.length <= 64);
        const node: Element = { name: qname.slice(qname.lastIndexOf(":") + 1), attrs, children: [], text: "" };
        parent.children.push(node);
        if (!end[1]) stack.push({ node, qname });
      }
    }
  }
  check(stack.length === 1 && doc.children.length === 1 && doc.children[0].name === root);
  return doc.children[0];
}

function children(node: Element, name: string): Element[] {
  return node.children.filter(c => c.name === name);
}
function child(node: Element, name: string): Element {
  const found = children(node, name);
  check(found.length === 1);
  return found[0];
}

type Relation = { kind: string; path: string };
function relationships(files: Map<string, Buffer>, part: string): Map<string, Relation> {
  const base = posix.dirname(part);
  const path = posix.join(base, "_rels", posix.basename(part) + ".rels");
  const root = readXml(files.get(path), "Relationships");
  const rels = new Map<string, Relation>();
  const ids = new Set<string>();
  for (const { attrs } of children(root, "Relationship")) {
    const { Id, Type, Target, TargetMode } = attrs;
    check(Id && Type && Target && !ids.has(Id));
    ids.add(Id);
    if (TargetMode === "External") continue; // Ordinary hyperlinks are never resolved.
    check(!TargetMode || TargetMode === "Internal");
    if (!Type.startsWith(relNs + "/") && !Type.startsWith("http://purl.oclc.org/ooxml/officeDocument/relationships/")) continue;
    const kind = posix.basename(Type);
    if (!["officeDocument", "worksheet", "sharedStrings", "slide"].includes(kind)) continue;
    check(Target.length <= 1024 && !/[\\:?#]/.test(Target) && !Target.startsWith("//"));
    const dest = posix.normalize(Target.startsWith("/") ? Target.slice(1) : posix.join(base, Target));
    check(!dest.startsWith("../") && files.has(dest));
    rels.set(Id, { kind, path: dest });
  }
  return rels;
}

function readProse(root: Element): string {
  const chunks: string[] = [];
  function walk(node: Element) {
    if (node.name === "t") chunks.push(node.text);
    else if (node.name === "br" || node.name === "cr") chunks.push("\n");
    else if (node.name === "tab") chunks.push("\t");
    else if (node.name !== "del" && node.name !== "moveFrom") {
      for (const c of node.children) walk(c);
      if (node.name === "p") chunks.push("\n");
    }
  }
  walk(root);
  if (chunks.at(-1) === "\n") chunks.pop();
  return chunks.join("");
}

function columnName(index: number): string {
  let out = "";
  for (; index; index = Math.floor((index - 1) / 26)) out = String.fromCharCode(65 + (index - 1) % 26) + out;
  return out;
}

function richText(node: Element): string {
  const value = node.children.map(c => c.name === "t" ? c.text : c.name === "r" ? child(c, "t").text : "").join("");
  const decoded = value.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  check(!badXml.test(decoded));
  return decoded;
}

function checkSheetName(name: string, names: Set<string>) {
  check(typeof name === "string" && name.trim() && name.length <= 31 && !/[\\/?*:\[\]\x00-\x1f]|^'|'$/.test(name)
    && !names.has(name.toLowerCase()), "Invalid or duplicate worksheet name");
  names.add(name.toLowerCase());
}

function sheetCells(sheet: Element, strings: string[], budget: { cells: number; text: number }): OfficeCell[] {
  const cells: OfficeCell[] = [];
  const shared = new Map<string, string>();
  let rowNumber = 0;
  for (const row of children(child(sheet, "sheetData"), "row")) {
    const rowCells = children(row, "c");
    const firstRef = rowCells[0]?.attrs.r?.match(/^[A-Z]{1,3}([1-9]\d{0,6})$/);
    const next = Number(row.attrs.r ?? firstRef?.[1] ?? rowNumber + 1);
    check(Number.isInteger(next) && next > rowNumber && next <= 1_048_576);
    rowNumber = next;
    let column = 0;
    for (const cell of rowCells) {
      check(++budget.cells <= MAX_CELLS, "Workbook exceeds 10,000 cells");
      const ref = cell.attrs.r ?? columnName(column + 1) + rowNumber;
      const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
      check(match && Number(match[2]) === rowNumber);
      const n = [...match[1]].reduce((sum, ch) => sum * 26 + ch.charCodeAt(0) - 64, 0);
      check(n > column && n <= 16_384);
      column = n;
      const values = children(cell, "v");
      const formulas = children(cell, "f");
      check(values.length <= 1 && formulas.length <= 1);
      let value = values[0]?.text ?? "";
      switch (cell.attrs.t ?? "n") {
        case "inlineStr": value = children(cell, "is").length ? richText(child(cell, "is")) : ""; break;
        case "s":
          check(/^\d+$/.test(value) && Number(value) < strings.length);
          value = strings[Number(value)];
          break;
        case "b":
          check(["0", "1", "true", "false", ""].includes(value));
          if (value) value = value === "1" || value === "true" ? "TRUE" : "FALSE";
          break;
        case "n":
          check(!value || (value.length <= 80 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value)
            && Number.isFinite(Number(value))));
          break;
        case "e": case "d": case "str": break;
        default: throw new Error("Unsupported spreadsheet cell type");
      }
      const result: OfficeCell = { ref, value };
      const formula = formulas[0];
      if (formula) {
        // Multi-cell arrays and data tables may have formula results without an <f> on each cell.
        // Do not expose their cached values as ordinary, independently entered prices.
        check(!formula.attrs.t || ["normal", "shared"].includes(formula.attrs.t) ||
          formula.attrs.t === "array" && formula.attrs.ref === ref, "Unsupported array or table formula");
        if (formula.attrs.t === "shared") {
          const id = formula.attrs.si;
          check(id !== undefined);
          if (formula.text) {
            check(!shared.has(id));
            shared.set(id, ref);
          } else {
            check(shared.has(id));
            result.sharedFormulaRef = shared.get(id);
          }
        }
        if (formula.text) result.formula = formula.text;
        else check(result.sharedFormulaRef, "Unsupported formula without a source");
      }
      budget.text += value.length + (result.formula?.length ?? 0);
      check(budget.text <= MAX_TEXT, "Office text exceeds 500,000 characters");
      if (value || formula) cells.push(result);
    }
  }
  return cells;
}

// Formulas, cached results and all document text are untrusted data. Never evaluate them.
export function inspectOffice(format: OfficeFormat, bytes: Buffer): OfficeInspection {
  const files = unzip(bytes);
  const types = children(readXml(files.get("[Content_Types].xml"), "Types"), "Override");
  const roots = [...relationships(files, "").values()].filter(r => r.kind === "officeDocument");
  check(roots.length === 1);
  const main = roots[0].path;
  const type = types.filter(t => t.attrs.PartName === "/" + main);
  check(type.length === 1 && type[0].attrs.ContentType === mainType(format), "Office document type does not match its extension");
  const budget = { text: 0, cells: 0 };
  if (format === "docx") {
    const root = readXml(files.get(main), "document");
    const text = readProse(child(root, "body"));
    check(text.length <= MAX_TEXT, "Office text exceeds 500,000 characters");
    return { format, text };
  }
  const rels = relationships(files, main);
  const seen = new Set<string>();
  function related(node: Element, kind: string, root: string): Element {
    const ids = Object.keys(node.attrs).filter(key => key.endsWith(":id"));
    check(ids.length === 1);
    const r = rels.get(node.attrs[ids[0]]);
    check(r?.kind === kind && !seen.has(r.path));
    seen.add(r.path);
    return readXml(files.get(r.path), root);
  }
  if (format === "pptx") {
    const root = readXml(files.get(main), "presentation");
    const slideIds = children(child(root, "sldIdLst"), "sldId");
    check(slideIds.length > 0 && slideIds.length <= 500, "Expected 1 to 500 PowerPoint slides");
    const slides = slideIds.map(id => {
      const text = readProse(child(related(id, "slide", "sld"), "cSld")).trim();
      budget.text += text.length;
      check(budget.text <= MAX_TEXT, "Office text exceeds 500,000 characters");
      return text;
    });
    return { format, slides, text: slides.map((s, i) => "Slide " + (i + 1) + "\n" + s).join("\n\n") };
  }
  const tables = [...rels.values()].filter(r => r.kind === "sharedStrings");
  check(tables.length <= 1);
  const strings = tables.length ? children(readXml(files.get(tables[0].path), "sst"), "si").map(richText) : [];
  const root = readXml(files.get(main), "workbook");
  const sheetIds = children(child(root, "sheets"), "sheet");
  check(sheetIds.length > 0 && sheetIds.length <= 100, "Expected 1 to 100 worksheets");
  const names = new Set<string>();
  const sheets = sheetIds.map(id => {
    const name = id.attrs.name;
    checkSheetName(name, names);
    const cells = sheetCells(related(id, "worksheet", "worksheet"), strings, budget);
    return { name, cells };
  });
  const text = sheets.map(sheet => "[" + sheet.name + "]\n" + sheet.cells.map(c => {
    const formula = c.formula ? "=" + c.formula : c.sharedFormulaRef ? "Shared formula from " + c.sharedFormulaRef : "";
    return c.ref + "\t" + (formula ? formula + "\t" + (c.value ? "cached " + c.value : "no cached value") : c.value);
  }).join("\n")).join("\n\n");
  return { format, sheets, text };
}

// Stored ZIP entries keep small exports deterministic and avoid temporary files.
function zip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let length = 0;
  for (const [path, source] of Object.entries(files)) {
    const content = Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + source);
    const name = Buffer.from(path);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(content), 14);
    header.writeUInt32LE(content.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, content);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    length += entry.length + name.length;
    offset += header.length + name.length + content.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(length, 12);
  end.writeUInt32LE(offset, 16);
  check(offset + length + end.length <= MAX_INPUT, "Office document exceeds 8 MiB");
  return Buffer.concat([...local, ...directory, end]);
}

function escapeXml(s: string): string {
  check(!badXml.test(s), "Unsupported XML character");
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;");
}

function links(items: [string, string][]): string {
  return '<Relationships xmlns="' + packageNs + '/relationships">' +
    items.map(([kind, path], i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + relNs + '/' + kind +
      '" Target="' + path + '"/>').join("") + '</Relationships>';
}

function manifest(types: Record<string, string>): string {
  return '<Types xmlns="' + packageNs + '/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    Object.entries(types).map(([path, mime]) => '<Override PartName="/' + path + '" ContentType="' + mime + '"/>').join("") +
    '</Types>';
}

const styles = '<styleSheet xmlns="' + sheetNs + '">' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FF175967"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">' +
  '<alignment vertical="top" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">' +
  '<alignment vertical="center" wrapText="1"/></xf></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

export function exportXlsx(sheets: ExportSheet[]): Buffer {
  check(Array.isArray(sheets) && sheets.length > 0 && sheets.length <= 100, "Expected 1 to 100 worksheets");
  const files: Record<string, string> = { "xl/styles.xml": styles, "_rels/.rels": links([["officeDocument", "xl/workbook.xml"]]) };
  const types: Record<string, string> = {
    "xl/workbook.xml": mainType("xlsx"),
    "xl/styles.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
  };
  const names = new Set<string>();
  const parts: [string, string][] = [];
  let count = 0;
  let chars = 0;
  const titles = sheets.map(({ name, rows }, i) => {
    checkSheetName(name, names);
    check(Array.isArray(rows) && rows.length <= MAX_CELLS);
    const widths: number[] = [];
    const data = rows.map((row, r) => {
      check(Array.isArray(row));
      count += Math.max(1, row.length);
      check(count <= MAX_CELLS, "Workbook exceeds 10,000 cells");
      const cells = row.map((value, c) => {
        if (value === null) return "";
        const ref = columnName(c + 1) + (r + 1);
        const open = '<c r="' + ref + '" s="' + (r === 0 ? 1 : 0) + '"';
        check(typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value));
        const s = String(value);
        chars += s.length;
        check(chars <= MAX_TEXT, "Office text exceeds 500,000 characters");
        check(s.length <= 32_767, "Spreadsheet cell exceeds 32,767 characters");
        widths[c] = Math.max(widths[c] ?? 12, Math.min(55, s.replace(/[^\x00-\x7f]/g, "XX").length + 3));
        if (typeof value === "number") return open + '><v>' + value + '</v></c>';
        if (typeof value === "boolean") return open + ' t="b"><v>' + Number(value) + '</v></c>';
        // Always inline strings, even for formula-looking input. Escape Excel's own _xHHHH_ syntax.
        return open + ' t="inlineStr"><is><t xml:space="preserve">' +
          escapeXml(value.replace(/_(?=x[0-9a-fA-F]{4}_)/g, "_x005F_")) + '</t></is></c>';
      }).join("");
      return '<row r="' + (r + 1) + '">' + cells + '</row>';
    }).join("");
    const cols = widths.map((width, c) => '<col min="' + (c + 1) + '" max="' + (c + 1) +
      '" width="' + width + '" customWidth="1"/>').join("");
    const path = "worksheets/sheet" + (i + 1) + ".xml";
    parts.push(["worksheet", path]);
    files["xl/" + path] = '<worksheet xmlns="' + sheetNs + '">' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      (cols ? '<cols>' + cols + '</cols>' : '') + '<sheetData>' + data + '</sheetData></worksheet>';
    types["xl/" + path] = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
    return '<sheet name="' + escapeXml(name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
  });
  files["xl/workbook.xml"] = '<workbook xmlns="' + sheetNs + '" xmlns:r="' + relNs + '">' +
    '<bookViews><workbookView/></bookViews><sheets>' + titles.join("") + '</sheets></workbook>';
  files["xl/_rels/workbook.xml.rels"] = links([...parts, ["styles", "styles.xml"]]);
  files["[Content_Types].xml"] = manifest(types);
  return zip(files);
}

export function exportDocx(title: string, body: string): Buffer {
  check(typeof title === "string" && typeof body === "string");
  check(title.length + body.length + 1 <= MAX_TEXT, "Office text exceeds 500,000 characters");
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  check(lines.length <= 10_000 && (body.match(/\t/g)?.length ?? 0) <= 10_000, "Too many paragraphs or tabs");
  function paragraph(s: string, heading: boolean): string {
    const style = heading ? '<w:b/><w:color w:val="175967"/><w:sz w:val="36"/>' : '<w:sz w:val="22"/>';
    const text = escapeXml(s).replaceAll("\t", '</w:t><w:tab/><w:t xml:space="preserve">');
    return '<w:p><w:pPr>' + (heading ? '<w:keepNext/>' : '') + '<w:spacing w:after="' + (heading ? 260 : 110) +
      '"/></w:pPr><w:r><w:rPr>' + style + '</w:rPr><w:t xml:space="preserve">' + text + '</w:t></w:r></w:p>';
  }
  const document = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    (title ? paragraph(title, true) : "") + lines.map(line => paragraph(line, false)).join("") +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="600" w:footer="600" w:gutter="0"/>' +
    '</w:sectPr></w:body></w:document>';
  return zip({
    "[Content_Types].xml": manifest({ "word/document.xml": mainType("docx") }),
    "_rels/.rels": links([["officeDocument", "word/document.xml"]]),
    "word/document.xml": document,
  });
}
