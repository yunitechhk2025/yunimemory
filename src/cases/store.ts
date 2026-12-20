import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db.ts";
import type { DemoFile, SourceInspection } from "./documents.ts";
import { DemoError, id } from "./workflows.ts";

export type DemoActor = { role: "admin" } | { role: "boss"; waId: string };
export const DEMO_ADMIN: DemoActor = { role: "admin" };
export interface CaseRow { id: string; kind: string; title: string; owner_wa_id: string | null; revision: number }
interface SourceRow { id: string; name: string; mime: string; sha256: string; inspection: SourceInspection; data?: Buffer }

export function actorValues(actor: DemoActor): [boolean, string | null] {
  return actor.role === "admin" ? [true, null] : [false, actor.waId];
}

export async function authorizedCase(db: PoolClient | typeof pool, caseId: string, actor: DemoActor, lock = false): Promise<CaseRow> {
  const { rows } = await db.query<CaseRow>(
    `SELECT * FROM demo_cases WHERE id = $1 AND ($2 OR
       (owner_wa_id = $3 AND EXISTS (SELECT 1 FROM boss_numbers WHERE wa_id = $3)))
       ${lock ? "FOR UPDATE" : ""}`, [id(caseId, "case ID"), ...actorValues(actor)],
  );
  if (!rows[0]) throw new DemoError("Case not found.", 404);
  return rows[0];
}

export async function transaction<T>(callback: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await callback(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}

export async function source(db: PoolClient | typeof pool, caseId: string, sourceId: string, includeBytes = false): Promise<SourceRow> {
  const { rows } = await db.query<SourceRow>(
    `SELECT id, name, mime, sha256, inspection ${includeBytes ? ", data" : ""}
     FROM demo_sources WHERE case_id = $1 AND id = $2`, [caseId, id(sourceId, "source ID")],
  );
  if (!rows[0]) throw new DemoError("Source not found in this case.", 404);
  return rows[0];
}

export async function getSource(caseId: string, sourceId: string, actor: DemoActor, bytes = false) {
  const project = await authorizedCase(pool, caseId, actor);
  return await source(pool, project.id, sourceId, bytes);
}

export async function getFile(caseId: string, revision: number, filename: string, actor: DemoActor) {
  const project = await authorizedCase(pool, caseId, actor);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new DemoError("Invalid file revision.");
  const { rows } = await pool.query("SELECT filename, mime, data, sha256 FROM demo_files WHERE case_id = $1 AND revision = $2 AND filename = $3",
    [project.id, revision, filename]);
  if (!rows[0]) throw new DemoError("File not found in this case.", 404);
  return rows[0] as { filename: string; mime: string; data: Buffer; sha256: string };
}

export function sha256(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

export async function saveVersion(db: PoolClient, project: CaseRow, kind: string, data: unknown, files: DemoFile[] = []) {
  const revision = project.revision + 1;
  await db.query("INSERT INTO demo_versions (case_id, revision, kind, data) VALUES ($1, $2, $3, $4)",
    [project.id, revision, kind, JSON.stringify(data)]);
  for (const file of files) {
    await db.query("INSERT INTO demo_files (case_id, revision, filename, mime, data, sha256) VALUES ($1,$2,$3,$4,$5,$6)",
      [project.id, revision, file.filename, file.mime, file.bytes, sha256(file.bytes)]);
  }
  await db.query("UPDATE demo_cases SET revision = $2 WHERE id = $1", [project.id, revision]);
  return { revision, kind, data, files: files.map(({ filename, mime, bytes }) => ({ filename, mime, sha256: sha256(bytes) })) };
}

export function checkRevision(input: unknown, project: CaseRow): void {
  if (input !== project.revision) throw new DemoError("This case changed. Refresh it before editing.", 409);
}

export async function latest<T>(db: PoolClient, caseId: string, kind: string): Promise<T | undefined> {
  const { rows } = await db.query("SELECT data FROM demo_versions WHERE case_id = $1 AND kind = $2 ORDER BY revision DESC LIMIT 1",
    [caseId, kind]);
  return rows[0]?.data;
}

export function requireKind(project: CaseRow, ...kinds: string[]) {
  if (!kinds.includes(project.kind)) throw new DemoError(`This action is unavailable for a ${project.kind} case.`);
}
