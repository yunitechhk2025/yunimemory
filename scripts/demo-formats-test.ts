import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { exportDocx, exportXlsx, inspectOffice, officeMime, type OfficeFormat } from "../src/cases/formats.ts";

// Exercise Deflate and streamed ZIP data descriptors independently of the stored-entry exporters.
function fixture(parts: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, xml] of Object.entries(parts)) {
    const data = Buffer.from(xml);
    const compressed = deflateRawSync(data);
    const header = Buffer.alloc(30 + path.length);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(path.length, 26);
    header.write(path, 30);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(crc32(data), 4);
    descriptor.writeUInt32LE(compressed.length, 8);
    descriptor.writeUInt32LE(data.length, 12);
    const entry = Buffer.alloc(46 + path.length);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4, 14);
    descriptor.copy(entry, 16, 4);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    entry.write(path, 46);
    local.push(header, compressed, descriptor);
    central.push(entry);
    offset += header.length + compressed.length + descriptor.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
function mainParts(format: OfficeFormat, path: string): Record<string, string> {
  return {
    "[Content_Types].xml": '<Types><Override PartName="/' + path + '" ContentType="' + officeMime[format] + '.main+xml"/></Types>',
    "_rels/.rels": '<Relationships><Relationship Id="root" Type="' + ns + '/officeDocument" Target="' + path + '"/></Relationships>',
  };
}

test("XLSX exports preserve data types, Unicode, gaps, extra columns and literal formulas", () => {
  const first = ["費用 <示例> & demo", 0, false, null, "=2+3", "_x0041_", ...Array(20).fill(null), 19.5];
  const bytes = exportXlsx([{ name: "試算 & 草稿", rows: [first] }, { name: "Notes", rows: [["  text  "]] }]);
  const { sheets } = inspectOffice("xlsx", bytes);
  assert.deepEqual(sheets, [
    { name: "試算 & 草稿", cells: [
      { ref: "A1", value: first[0] }, { ref: "B1", value: "0" }, { ref: "C1", value: "FALSE" },
      { ref: "E1", value: "=2+3" }, { ref: "F1", value: "_x0041_" }, { ref: "AA1", value: "19.5" },
    ] },
    { name: "Notes", cells: [{ ref: "A1", value: "  text  " }] },
  ]);
  assert.throws(() => inspectOffice("docx", bytes), /type/);
  assert.throws(() => exportXlsx([{ name: "A", rows: [] }, { name: "a", rows: [] }]), /duplicate/);
  assert.throws(() => exportXlsx([{ name: "B", rows: [[NaN]] }]));
  assert.throws(() => exportXlsx([{ name: "B", rows: [Array(10_001).fill(1)] }]), /10,000/);
});

test("XLSX reads rich shared strings, formula sources and saved results without evaluation", () => {
  const parts = {
    ...mainParts("xlsx", "xl/workbook.xml"),
    "xl/workbook.xml": '<workbook xmlns:r="' + ns + '"><sheets><sheet name="Rates" sheetId="1" r:id="sheetRef"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="sheetRef" Type="' + ns +
      '/worksheet" Target="/xl/worksheets/sheet7.xml"/><Relationship Id="table" Type="' + ns +
      '/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
    "xl/sharedStrings.xml": '<sst><si><r><t>試</t></r><r><t>&amp;驗</t></r><rPh><t>ignore</t></rPh></si></sst>',
    "xl/worksheets/sheet7.xml": '<worksheet><sheetData><row r="3"><c r="A3" t="s"><v>0</v></c>' +
      '<c r="B3"><v>2</v></c><c r="C3"><f t="shared" si="8" ref="C3:C4">B3*7</f><v>13.50</v></c>' +
      '<c r="D3"><f>IF(B3&lt;0,0,B3)</f></c></row><row r="4"><c r="C4"><f t="shared" si="8"/><v>22</v></c></row>' +
      '</sheetData></worksheet>',
  };
  const result = inspectOffice("xlsx", fixture(parts));
  assert.deepEqual(result.sheets?.[0].cells, [
    { ref: "A3", value: "試&驗" }, { ref: "B3", value: "2" }, { ref: "C3", formula: "B3*7", value: "13.50" },
    { ref: "D3", formula: "IF(B3<0,0,B3)", value: "" }, { ref: "C4", value: "22", sharedFormulaRef: "C3" },
  ]);
  assert.match(result.text, /no cached value/);
  const worksheet = parts["xl/worksheets/sheet7.xml"];
  const inspectSheet = (xml: string) => inspectOffice("xlsx", fixture({ ...parts, "xl/worksheets/sheet7.xml": xml }));
  assert.throws(() => inspectSheet(worksheet.replace("B3", "A3")));
  assert.throws(() => inspectSheet(worksheet.replace('t="shared"', 't="array"')), /array/);
  assert.throws(() => inspectSheet(worksheet.replace('si="8"', 'si="7"')));
  assert.throws(() => inspectSheet(worksheet.replace('t="s"', 't="s" t="str"')));
  assert.throws(() => inspectSheet(worksheet.replace("<v>0</v>", "<v>99</v>")));
});

test("PPTX follows presentation order including blank slides and refuses remote slide sources", () => {
  const parts = {
    ...mainParts("pptx", "ppt/presentation.xml"),
    "ppt/presentation.xml": '<p:presentation xmlns:p="urn:p" xmlns:r="' + ns + '"><p:sldIdLst>' +
      '<p:sldId id="256" r:id="b"/><p:sldId id="257" r:id="a"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="a" Type="' + ns +
      '/slide" Target="slides/slide1.xml"/><Relationship Id="b" Type="' + ns + '/slide" Target="slides/slide2.xml"/></Relationships>',
    "ppt/slides/slide1.xml": '<sld><cSld/></sld>',
    "ppt/slides/slide2.xml": '<sld><cSld><p><r><t>&#x6587;</t></r><r><t>本</t></r><br/><r><t>Slide</t></r></p><p/></cSld></sld>',
  };
  assert.deepEqual(inspectOffice("pptx", fixture(parts)).slides, ["文本\nSlide", ""]);
  parts["ppt/_rels/presentation.xml.rels"] = parts["ppt/_rels/presentation.xml.rels"]
    .replace('Target="slides/slide2.xml"', 'TargetMode="External" Target="https://example.invalid/test"');
  assert.throws(() => inspectOffice("pptx", fixture(parts)));
});

test("DOCX supports paragraphs, tabs, Unicode and escaped metadata", () => {
  const bytes = exportDocx("報告 <示例>", "測試\r\n\r\nA\tB & C📝");
  assert.equal(inspectOffice("docx", bytes).text, "報告 <示例>\n測試\n\nA\tB & C📝");
  assert.throws(() => exportDocx("Draft", "a".repeat(500_001)), /500,000/);
  assert.throws(() => exportDocx("", "\0"), /XML/);
});

test("Reject truncation, corrupted bytes, excessive expansion, unsafe paths, DTDs and malformed XML", () => {
  const bytes = exportDocx("Draft", "Original");
  assert.throws(() => inspectOffice("docx", bytes.subarray(0, bytes.length - 1)));
  bytes[bytes.indexOf("Original")] ^= 1;
  assert.throws(() => inspectOffice("docx", bytes));
  assert.throws(() => inspectOffice("docx", Buffer.alloc(8 * 1024 * 1024 + 1)), /8 MiB/);
  const copy = exportDocx("Test", "Text");
  copy.writeUInt32LE(32 * 1024 * 1024 + 1, copy.readUInt32LE(copy.length - 6) + 24);
  assert.throws(() => inspectOffice("docx", copy), /32 MiB/);
  const base = mainParts("docx", "word/document.xml");
  const xml = "<document><body><p><t>sample</t></p></body></document>";
  const read = (source: string, extra = {}) => inspectOffice("docx", fixture({ ...base, "word/document.xml": source, ...extra }));
  assert.equal(read(xml).text, "sample");
  assert.throws(() => read(xml, { "../escape": "test" }));
  assert.throws(() => read(xml, { "Word/Document.xml": xml }));
  assert.throws(() => read(xml.replace("</p>", "</x>")));
  assert.throws(() => read(xml.replace("sample", "&unknown;")));
  assert.throws(() => read(xml.replace("sample", "&#0;")));
  assert.throws(() => read(xml.replace("sample", "a".repeat(500_001))), /500,000/);
  assert.throws(() => read('<!DOCTYPE document [<!ENTITY x "hello">]>' + xml));
});
