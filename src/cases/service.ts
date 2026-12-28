import { randomUUID } from "node:crypto";
import { redactSensitive } from "../sensitive.ts";
import QRCode from "qrcode";
import { pool } from "../db.ts";
import { reportHtml, type DemoFile } from "./documents.ts";
import { prepareDraft } from "./drafts.ts";
import { exportXlsx, exportDocx, officeMime } from "./formats.ts";
import { exportStoredPdf, generateReport } from "./reports.ts";
import {
  actorValues, authorizedCase, checkRevision, latest, requireKind, saveVersion, source, transaction, type CaseRow, type DemoActor,
} from "./store.ts";
import { calculateQuote, clean, clarify, day, DemoError, editIntake, household, id, list, meeting, optional, record,
  type IntakeField } from "./workflows.ts";

const KINDS = ["engineering", "household", "meeting", "documents"];

function newCaseId() {
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = randomUUID();
    if (redactSensitive(candidate) === candidate) return candidate;
  }
  throw new DemoError("Could not create a usable case ID.", 503);
}

export async function createCase(actor: DemoActor, input: unknown) {
  const data = record(input);
  if (!KINDS.includes(String(data.kind))) throw new DemoError("Choose engineering, household, meeting or documents.");
  const owner = actor.role === "boss" ? actor.waId : optional(data.owner, "boss number", 20);
  if (owner && !/^\d{5,20}$/.test(owner)) throw new DemoError("Enter the boss number with country code and digits only.");
  const { rows } = await pool.query<CaseRow>(
    `INSERT INTO demo_cases (id, kind, title, owner_wa_id)
     SELECT $1, $2, $3, $4::text WHERE $4::text IS NULL OR EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id = $4)
     RETURNING *`, [newCaseId(), data.kind, clean(data.title, "case title", 200), owner || null],
  );
  if (!rows[0]) throw new DemoError("This owner is not a configured boss.");
  return rows[0];
}

export async function listCases(actor: DemoActor) {
  const { rows } = await pool.query(
    `SELECT id, kind, title, revision, created_at FROM demo_cases WHERE $1 OR
      (owner_wa_id = $2 AND EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id = $2))
     ORDER BY created_at DESC LIMIT 100`, actorValues(actor),
  );
  return rows;
}

export async function caseView(caseId: string, actor: DemoActor) {
  const project = await authorizedCase(pool, caseId, actor);
  const [sources, versions, files] = await Promise.all([
    pool.query(`SELECT id, name, mime, sha256, created_at, inspection->>'status' AS status,
      inspection->>'detail' AS detail, message_id FROM demo_sources WHERE case_id = $1 ORDER BY created_at DESC LIMIT 100`, [project.id]),
    pool.query("SELECT revision, kind, data, created_at FROM demo_versions WHERE case_id = $1 ORDER BY revision DESC LIMIT 50", [project.id]),
    pool.query("SELECT revision, filename, mime, sha256 FROM demo_files WHERE case_id = $1 ORDER BY revision DESC, filename LIMIT 100", [project.id]),
  ]);
  return { case: project, sources: sources.rows, versions: versions.rows, files: files.rows };
}

function textFile(filename: string, text: string): DemoFile {
  return { filename, mime: "text/plain", bytes: Buffer.from(text) };
}

function reportFiles(filename: string, title: string, text: string): DemoFile[] {
  return [
    { filename: `${filename}.html`, mime: "text/html", bytes: reportHtml(title, text) },
    { filename: `${filename}.docx`, mime: officeMime.docx, bytes: exportDocx(title, text) },
  ];
}

function downloadMeeting(project: CaseRow, data: ReturnType<typeof meeting>): DemoFile[] {
  const text = [data.date, data.notes, ...data.decisions.map(text => `Decision · ${text}`),
    ...data.questions.map(text => `Open question · ${text}`), ...data.actions.map(item =>
      [item.id, item.action, item.owner, item.due, item.status].filter(Boolean).join(" · "))].filter(Boolean).join("\n");
  return [...reportFiles("minutes", project.title, text),
    { filename: "follow-up.xlsx", mime: officeMime.xlsx, bytes: exportXlsx([
      { name: "Actions", rows: [["ID", "Action", "Owner", "Due", "Status"], ...data.actions.map(item =>
        [item.id, item.action, item.owner, item.due, item.status])] },
      { name: "Decisions", rows: [["Decision"], ...data.decisions.map(item => [item])] },
      { name: "Open questions", rows: [["Question"], ...data.questions.map(item => [item])] },
    ]) }];
}

export async function editCase(caseId: string, actor: DemoActor, input: unknown) {
  const payload = record(input);
  const action = payload.action;
  if (action === "report") return await generateReport(caseId, actor, payload);
  if (action === "export_pdf") return await exportStoredPdf(caseId, actor, payload);
  if (action === "interpret" || action === "transcribe" || action === "translate") {
    return await prepareDraft(caseId, actor, payload);
  }
  return await transaction(async (db) => {
    const project = await authorizedCase(db, caseId, actor, true);
    checkRevision(payload.expectedRevision, project);
    switch (action) {
      case "intake": {
        const prior = await latest<{ fields: IntakeField[] }>(db, project.id, "intake");
        const updates = list(payload.fields, "fields", 40);
        const sources = await Promise.all(updates.map(value => source(db, project.id, id(record(value).sourceId))));
        const fields = editIntake(prior?.fields ?? [], updates, new Set(sources.map(item => item.id)));
        const defaults = project.kind === "engineering" ? ["scope", "location", "quantity"] : [];
        const required = list(payload.required ?? defaults, "required fields", 30).map(value => clean(value, "required field", 40));
        return await saveVersion(db, project, "intake", { fields, required, questions: clarify(fields, required) });
      }
      case "confirm_transcript": {
        const item = await source(db, project.id, id(payload.sourceId));
        if (!item.mime.startsWith("audio/")) throw new DemoError("Choose an audio source.");
        const text = clean(payload.transcript, "reviewed transcript", 30_000);
        await db.query("UPDATE demo_sources SET inspection = $3 WHERE case_id = $1 AND id = $2",
          [project.id, item.id, JSON.stringify({ status: "ready", text })]);
        return await saveVersion(db, project, "confirmed_transcript", { sourceId: item.id, sha256: item.sha256,
          previous: item.inspection, text });
      }
      case "quote": {
        requireKind(project, "engineering");
        const intake = await latest<{ fields: IntakeField[]; required: string[] }>(db, project.id, "intake");
        const rules = list(payload.rules, "rules", 80);
        const sourceIds = [...new Set(rules.map(item => id(record(item).sourceId)))];
        const sources = await Promise.all(sourceIds.map(sourceId => source(db, project.id, sourceId)));
        const required = [...new Set([...(intake?.required ?? ["scope", "location", "quantity"]),
          ...list(payload.required ?? [], "required fields", 30)])];
        const quote = calculateQuote({ ...payload, required }, intake?.fields ?? [], sources.map(item => ({ ...item, sheets: item.inspection.sheets })));
        const text = ["Draft for human review",
          quote.markup.percentage == null ? "Markup needs confirmation" : `Markup ${quote.markup.percentage}%`,
          ...quote.issues, ...quote.lines.map(line =>
          `${line.group} · ${line.label}${line.optional ? " (optional)" : ""} · ${line.quantity} × HKD ${line.rate} = HKD ${line.amount} · ${line.price.filename}${line.price.cell ? ` ${line.price.sheet}!${line.price.cell}` : ""} · Source ${line.price.sourceId}`),
          ...quote.scenarios.map(item => item.total == null ? `${item.group} · total pending review` : `${item.group} · draft total HKD ${item.total}`)].join("\n");
        const workbook = exportXlsx([{ name: "Quote", rows: [
          ["Scenario", "Item", "Optional", "Quantity", "HKD rate", "HKD amount", "Source ID", "Sheet", "Cell", "Formula", "Shared formula"],
          ...quote.lines.map(line => [line.group, line.label, line.optional, line.quantity, line.rate, line.amount, line.price.sourceId,
            line.price.sheet ?? "", line.price.cell ?? "", line.price.formula ?? "", line.price.sharedFormulaRef ?? ""]),
        ] }, { name: "Review", rows: [["Status", quote.status], ["Markup percent", quote.markup.percentage],
          ["Markup source", quote.markup.sourceId], ...quote.issues.map(issue => ["Review", issue]),
          ...quote.scenarios.map(item => [item.group, item.total ?? "Pending review"])] }]);
        return await saveVersion(db, project, "quote", { ...quote, intake: intake ?? null }, [
          ...reportFiles("quote", project.title, text), { filename: "quote.xlsx", mime: officeMime.xlsx, bytes: workbook },
        ]);
      }
      case "household": {
        requireKind(project, "household");
        const data = household(payload);
        const staff = data.rules.filter(rule => !rule.private);
        const renderRules = (rules: { id: string; text: string }[]) => rules.map(rule => `${rule.id}. ${rule.text}`).join("\n");
        const menu = data.menu.map(item => [item.date, item.meal, item.recipe].filter(Boolean).join(" · ")).join("\n");
        const shopping = data.shopping.map(item => `${item.name} · ${item.location} · HKD ${item.budget}`).join("\n");
        const files = [
          ...reportFiles("staff-rules", "Staff rules", renderRules(staff)),
          ...data.translations.map(item => ({
            filename: `staff-rules-${item.language}.html`, mime: "text/html",
            bytes: reportHtml("Staff rules", renderRules(item.rules)),
          })),
          ...reportFiles("menu", "Menu and shopping", `${menu}\n\n${shopping}\nBudget HKD ${data.budgetHKD}`),
          ...data.menuTranslations.map(item => {
            const meals = item.menu.map((meal, index) => [data.menu[index].date, meal.meal, meal.recipe].filter(Boolean).join(" · "));
            const items = item.shopping.map((product, index) =>
              `${product.name} · ${product.location} · HKD ${data.shopping[index].budget}`);
            return { filename: `menu-${item.language}.html`, mime: "text/html",
              bytes: reportHtml("Menu and shopping", [...meals, "", ...items, `Budget HKD ${data.budgetHKD}`].join("\n")) };
          }),
        ];
        return await saveVersion(db, project, "household", data, files);
      }
      case "acknowledgement": {
        requireKind(project, "household");
        const revision = Number(payload.version);
        const { rows } = await db.query("SELECT data FROM demo_versions WHERE case_id = $1 AND revision = $2 AND kind = 'household'",
          [project.id, Number.isSafeInteger(revision) && revision > 0 ? revision : 0]);
        if (!rows[0]) throw new DemoError("Choose a household version from this case.", 404);
        const response = clean(payload.response, "response", 1000);
        const question = /^2\s+([A-Za-z0-9_-]+)(?:\s+([\s\S]+))?$/.exec(response);
        if (response !== "1" && (!question || !rows[0].data.rules.some((rule: { id: string; private: boolean }) => rule.id === question[1] && !rule.private))) {
          throw new DemoError("Use 1 to acknowledge or 2 followed by a staff rule ID and an optional question.");
        }
        const evidence = await source(db, project.id, id(payload.sourceId));
        return await saveVersion(db, project, "acknowledgement", { revision, response, sourceId: evidence.id, status: "recorded_manually" });
      }
      case "meeting": {
        requireKind(project, "meeting", "engineering");
        const data = meeting(payload);
        return await saveVersion(db, project, "meeting", data, downloadMeeting(project, data));
      }
      case "follow_up": {
        requireKind(project, "meeting", "engineering");
        const previous = await latest<ReturnType<typeof meeting>>(db, project.id, "meeting");
        const selected = previous?.actions.find(item => item.id === payload.actionId);
        if (!previous || !selected) throw new DemoError("Follow-up item not found in this case.", 404);
        const changed = { ...selected };
        for (const key of ["owner", "due", "status"] as const) {
          if (key in payload) changed[key] = String(payload[key] ?? "");
        }
        if (payload.description != null) changed.action = clean(payload.description, "action");
        const data = meeting({ ...previous, actions: previous.actions.map(item => item.id === selected.id ? changed : item) });
        return await saveVersion(db, project, "meeting", { ...data, changedAction: selected.id }, downloadMeeting(project, data));
      }
      case "site": {
        requireKind(project, "engineering");
        if (!["site_visit", "diary", "door_inspection", "progress", "completion", "filing", "appointment"].includes(String(payload.recordType))) {
          throw new DemoError("Choose a supported engineering record type.");
        }
        const sources = await Promise.all(list(payload.sourceIds ?? [], "sources", 20).map(item => source(db, project.id, id(item))));
        const entry = { type: payload.recordType, reference: clean(payload.reference, "site or asset reference"),
          date: day(payload.date, "observed date"), due: day(payload.due, "follow-up date"),
          location: optional(payload.location, "location"), owner: optional(payload.owner, "owner"),
          observations: clean(payload.observations, "observations", 10000), materials: optional(payload.materials, "materials", 3000),
          defects: optional(payload.defects, "defects", 4000), next: optional(payload.next, "follow-up", 3000),
          sources: sources.map(item => ({ id: item.id, sha256: item.sha256 })), status: "requires_human_review" };
        const files = reportFiles("site-record", project.title, JSON.stringify(entry, null, 2));
        if (entry.type === "door_inspection") files.push({
          filename: "asset-tag.png", mime: "image/png",
          bytes: await QRCode.toBuffer(`Yuni case ${project.id}\nAsset ${entry.reference}`, { type: "png", width: 320 }),
        });
        return await saveVersion(db, project, "site", entry, files);
      }
      case "review": {
        const revision = Number(payload.version);
        const { rows } = await db.query("SELECT kind, data FROM demo_versions WHERE case_id = $1 AND revision = $2",
          [project.id, Number.isSafeInteger(revision) && revision > 0 ? revision : 0]);
        const target = rows[0];
        if (!target || !["quote", "report", "household", "meeting", "site"].includes(target.kind)) {
          throw new DemoError("Choose a reviewable version from this case.", 404);
        }
        if (!["approved", "changes_requested"].includes(String(payload.decision))) throw new DemoError("Invalid review decision.");
        if (payload.decision === "approved" && target.kind === "quote") {
          if (target.data.status !== "draft") throw new DemoError("Resolve quote issues before approval.", 409);
          const { rowCount } = await db.query("SELECT 1 FROM demo_versions WHERE case_id = $1 AND revision > $2 AND kind IN ('intake', 'quote')",
            [project.id, revision]);
          if (rowCount) throw new DemoError("Recalculate from the current case before approval.", 409);
        }
        return await saveVersion(db, project, "review", { targetRevision: revision, kind: target.kind, decision: payload.decision,
          note: clean(payload.note, "review note"), actor: actor.role });
      }
      case "research": {
        const sources = await Promise.all(list(payload.references, "references", 30).map(async value => {
          const item = record(value);
          const url = clean(item.url, "source URL", 1500);
          if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new DemoError("Use an HTTPS source URL.");
          const checkedOn = day(item.checkedOn, "research date");
          if (!checkedOn) throw new DemoError("Enter the date the source was checked.");
          const evidence = await source(db, project.id, id(item.sourceId));
          return { url, checkedOn, sourceId: evidence.id, note: clean(item.note, "research note"), uncertainty: optional(item.uncertainty, "uncertainty") };
        }));
        if (!sources.length) throw new DemoError("Add at least one research reference.");
        return await saveVersion(db, project, "research", { status: "recorded_manually", sources }, [
          textFile("sources.txt", sources.map(item => `${item.checkedOn} · ${item.url} · ${item.note} · ${item.uncertainty}`).join("\n")),
        ]);
      }
      case "delivery": {
        const rev = Number(payload.fileVersion);
        if (!Number.isSafeInteger(rev) || rev < 1) throw new DemoError("Choose a file revision.");
        const filename = clean(payload.filename, "file name", 160);
        const { rowCount } = await db.query("SELECT 1 FROM demo_files WHERE case_id = $1 AND revision = $2 AND filename = $3",
          [project.id, rev, filename]);
        if (!rowCount) throw new DemoError("File not found in this case.", 404);
        const status = payload.status;
        if (!["prepared", "reported_sent", "reported_received", "failed"].includes(String(status))) throw new DemoError("Invalid delivery status.");
        const evidence = payload.sourceId ? await source(db, project.id, id(payload.sourceId)) : undefined;
        if (status !== "prepared" && !evidence) throw new DemoError("Attach evidence from this case before recording a delivery outcome.");
        return await saveVersion(db, project, "delivery", { status, filename, fileVersion: rev, sourceId: evidence?.id ?? null,
          recipient: clean(payload.recipient, "reviewed recipient"), channel: clean(payload.channel, "intended channel"),
          note: optional(payload.note, "delivery note"), evidenceType: "manual" });
      }
      default: throw new DemoError("Unknown demo action.");
    }
  });
}
