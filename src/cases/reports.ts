import { pool } from "../db.ts";
import { pdfFromHtml, reportHtml, type DemoFile } from "./documents.ts";
import { authorizedCase, checkRevision, getFile, saveVersion, source, transaction, type DemoActor } from "./store.ts";
import { clean, DemoError, id, list, record } from "./workflows.ts";

const REPORT_TYPES = new Set(["survey", "proposal", "specification", "contract_draft", "invoice_draft",
  "filing_checklist", "completion", "progress", "meeting_minutes", "review"]);

export async function exportStoredPdf(caseId: string, actor: DemoActor, payload: Record<string, unknown>) {
  const project = await authorizedCase(pool, caseId, actor);
  checkRevision(payload.expectedRevision, project);
  const file = await getFile(project.id, Number(payload.fileVersion), clean(payload.filename, "file name", 160), actor);
  if (file.mime !== "text/html") throw new DemoError("Choose a generated HTML file.");
  const bytes = await pdfFromHtml(file.data);
  return await transaction(async db => {
    const locked = await authorizedCase(db, caseId, actor, true);
    checkRevision(payload.expectedRevision, locked);
    return await saveVersion(db, locked, "pdf", { sourceRevision: Number(payload.fileVersion), sourceFile: file.filename,
      sourceHash: file.sha256, status: "generated" }, [
      { filename: file.filename.replace(/\.html$/, ".pdf"), mime: "application/pdf", bytes },
    ]);
  });
}

export async function generateReport(caseId: string, actor: DemoActor, payload: Record<string, unknown>) {
  const project = await authorizedCase(pool, caseId, actor);
  checkRevision(payload.expectedRevision, project);
  const type = clean(payload.reportType, "report type");
  if (!REPORT_TYPES.has(type)) throw new DemoError("Unsupported report type.");
  const photos = await Promise.all(list(payload.photos ?? [], "photos", 12).map(async (value) => {
    const photo = record(value);
    const row = await source(pool, project.id, id(photo.sourceId), true);
    if (!row.mime.startsWith("image/") || !row.data) throw new DemoError("Choose an uploaded image from this case.");
    return { filename: row.name, mime: row.mime, bytes: row.data, sourceId: row.id, sha256: row.sha256,
      caption: clean(photo.caption, "photo caption", 500) };
  }));
  if (photos.reduce((bytes, photo) => bytes + photo.bytes.length, 0) > 12 * 1024 * 1024) {
    throw new DemoError("Report images may total up to 12 MiB.", 413);
  }
  const references = await Promise.all(list(payload.sourceIds ?? [], "source references", 30)
    .map(async value => await source(pool, project.id, id(value))));
  const text = ["Draft for human review", clean(payload.body, "report body", 30_000),
    ...references.map(item => `Source · ${item.name} · ${item.id} · SHA-256 ${item.sha256}`)].join("\n\n");
  const html = reportHtml(project.title, text, photos);
  const files: DemoFile[] = [{ filename: `${type}.html`, mime: "text/html", bytes: html }];
  if (payload.pdf === true) files.push({ filename: `${type}.pdf`, mime: "application/pdf", bytes: await pdfFromHtml(html) });
  return await transaction(async (db) => {
    const locked = await authorizedCase(db, project.id, actor, true);
    checkRevision(payload.expectedRevision, locked);
    return await saveVersion(db, locked, "report", { type, body: text, status: "draft",
      photos: photos.map(({ bytes, ...photo }) => photo),
      sources: references.map(item => ({ id: item.id, sha256: item.sha256 })) }, files);
  });
}
