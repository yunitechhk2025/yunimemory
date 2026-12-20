import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";
import { pool } from "../db.ts";
import { redactSensitive } from "../sensitive.ts";
import { inspectSource, SOURCE_LIMIT } from "./documents.ts";
import { authorizedCase, checkRevision, saveVersion, sha256, transaction, type DemoActor } from "./store.ts";
import { clean, DemoError } from "./workflows.ts";

export async function addSource(caseId: string, actor: DemoActor, name: string, bytes: Buffer, opts: {
  expectedRevision?: number; messageId?: string; transcript?: string | null;
} = {}) {
  await authorizedCase(pool, caseId, actor);
  const filename = clean(name, "file name", 150);
  if (filename !== path.basename(filename) || /[\\\r\n\0]/.test(filename)) throw new DemoError("Invalid file name.");
  const { mime, inspection } = await inspectSource(filename, bytes, opts.transcript);
  return await transaction(async (db) => {
    const project = await authorizedCase(db, caseId, actor, true);
    if (opts.expectedRevision !== undefined) checkRevision(opts.expectedRevision, project);
    const sourceId = randomUUID();
    const hash = sha256(bytes);
    const inserted = await db.query(
      `INSERT INTO demo_sources (id, case_id, message_id, name, mime, data, sha256, inspection)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (case_id, message_id) DO NOTHING RETURNING id`,
      [sourceId, project.id, opts.messageId ?? null, filename, mime, bytes, hash, JSON.stringify(inspection)],
    );
    if (!inserted.rowCount) {
      const { rows } = await db.query("SELECT id FROM demo_sources WHERE case_id = $1 AND message_id = $2", [project.id, opts.messageId]);
      return { id: String(rows[0].id), status: "already_added", revision: project.revision };
    }
    const result = await saveVersion(db, project, "source", { sourceId, name: filename, sha256: hash, status: inspection.status,
      messageId: opts.messageId ?? null });
    return { id: sourceId, status: inspection.status, revision: result.revision };
  });
}

export async function linkWhatsAppSource(caseId: string, actor: DemoActor, messageId: string, opts: {
  expectedRevision?: number; conversationId?: string;
} = {}) {
  const project = await authorizedCase(pool, caseId, actor);
  if (!/^[1-9]\d{0,17}$/.test(messageId)) throw new DemoError("Invalid message ID.");
  const { rows } = await pool.query(
    `SELECT m.id, m.type, a.content, a.content_source, md.storage_path, md.mime_type
     FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
     JOIN contacts c ON c.id = cv.contact_id JOIN ai_messages a ON a.message_id = m.id
     LEFT JOIN media md ON md.message_id = m.id AND md.status = 'stored'
     WHERE m.id = $1 AND m.direction = 'inbound' AND cv.channel IN ('agent','human')
       AND ($2::bigint IS NULL OR cv.id = $2)
       AND ($3::text IS NULL OR c.wa_id = $3)`,
    [messageId, opts.conversationId ?? null, actor.role === "boss" ? actor.waId : null],
  );
  const row = rows[0];
  if (!row) throw new DemoError("Message not available to this case operator.", 404);
  if (row.storage_path) {
    const root = path.resolve(config.mediaDir);
    const filename = path.resolve(root, row.storage_path);
    if (path.relative(root, filename).split(path.sep).includes("..")) throw new DemoError("Archived media is unavailable.", 404);
    let bytes: Buffer | undefined;
    try {
      if ((await stat(filename)).size <= SOURCE_LIMIT) bytes = await readFile(filename);
    } catch {
      // A screened transcript may still be available for the case.
    }
    if (bytes && bytes.length <= SOURCE_LIMIT) {
      try {
        return await addSource(project.id, actor, `whatsapp-${messageId}${path.extname(filename)}`, bytes,
          { ...opts, messageId, transcript: row.content_source === "transcript" ? row.content : null });
      } catch (err) {
        if (!(err instanceof DemoError && err.status === 415 && row.content_source === "transcript" && row.content)) throw err;
      }
    }
  }
  if (!row.content) throw new DemoError("The message has no available text or supported attachment.", 422);
  return await addSource(project.id, actor, `whatsapp-${messageId}.txt`, Buffer.from(redactSensitive(row.content)), { ...opts, messageId });
}
