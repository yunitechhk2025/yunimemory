import { pool } from "../db.ts";
import { caseView, createCase } from "./service.ts";
import { linkWhatsAppSource } from "./sources.ts";
import { DemoError } from "./workflows.ts";

export function isDemoCommand(text: string | null): boolean {
  return Boolean(text && /^\/demo(?:\s|$)/i.test(text.trim()));
}

export async function demoCommand(run: { waId: string; conversationId: string; triggerMessageId: string }): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT body.text_body, ref.id AS quoted_id FROM messages body
     LEFT JOIN messages ref ON ref.wa_message_id = body.reply_to_wa_message_id AND ref.conversation_id = body.conversation_id
     WHERE body.id = $1 AND body.conversation_id = $2 AND body.direction = 'inbound'`,
    [run.triggerMessageId, run.conversationId],
  );
  const text = rows[0]?.text_body?.trim();
  if (!isDemoCommand(text)) return null;
  const actor = { role: "boss", waId: run.waId } as const;
  const [, command, ...args] = String(text).split(/\s+/);
  try {
    if (command === "new") {
      const [kind, ...title] = args;
      const project = await createCase(actor, { kind, title: title.join(" ") });
      return `Created ${project.title}. Case ID ${project.id}. Quote a message with /demo add ${project.id} to attach it.`;
    }
    if (command === "add" && args.length === 1) {
      const added = await linkWhatsAppSource(args[0], actor, rows[0].quoted_id ?? run.triggerMessageId,
        { conversationId: run.conversationId });
      return added.status === "already_added" ? "That message is already in this case." : `Saved source ${added.id} to this case. Review it in Demo Cases.`;
    }
    if (command === "status" && args.length === 1) {
      const view = await caseView(args[0], actor);
      const intake = view.versions.find(item => item.kind === "intake");
      const notes = view.versions.find(item => item.kind === "meeting");
      const questions = intake?.data.questions ?? [];
      const open = (notes?.data.actions ?? []).filter((item: { status: string }) => item.status !== "closed");
      return [`${view.case.title} · revision ${view.case.revision}`, ...questions.slice(0, 6),
        ...open.slice(0, 6).map((item: { action: string; due?: string }) => item.due ? `${item.action} (due ${item.due})` : item.action)].join("\n");
    }
    return "Use /demo new engineering, household, meeting or documents followed by a title, /demo add followed by the case ID on a quoted message, or /demo status followed by the case ID.";
  } catch (err) {
    if (err instanceof DemoError) return err.message;
    return "The case operation could not be completed.";
  }
}
