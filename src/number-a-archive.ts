import { config } from "./config.ts";
import { numberADigits } from "./number-a.ts";

export function maskLoginPair(text:string) {
  return text.replace(/^\s*[^\s@]+@[^\s@]+\.[^\s@]+\s+(?=\S*(?:[0-9]|[^\p{L}\s]))\S{8,}\s*$/u,"[LOGIN DETAILS HIDDEN]");
}

export const customerDisplayName = "coalesce(c.verified_name,c.notify_name,c.saved_name)";

export const linkedContent = `NULLIF(concat_ws(chr(10), NULLIF(
  CASE WHEN m.raw_type='video' AND m.visual_note IS NOT NULL
    THEN replace(m.text_body,'[Attachment could not be safely processed]','') ELSE m.text_body END,''),
  CASE WHEN m.visual_note IS NOT NULL THEN '[AI ' || m.raw_type || ' note] ' || m.visual_note END),'')`;

// Only an exact phone JID can provide customer context. Unresolved LIDs stay in the admin archive.
export const archiveRows = config.linked ? `
  SELECT s.id AS source_id, c.phone_digits AS contact_wa_id, ${customerDisplayName} AS customer_name,
         c.saved_name,c.notify_name,c.verified_name,m.id AS message_id,
         CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS direction,
         m.raw_type AS type, m.text_body AS message_text, ${linkedContent} AS content, m.sent_at
  FROM linked_messages m
  JOIN linked_chats c ON c.session_id=m.session_id AND c.jid=m.chat_jid
  JOIN linked_sessions s ON s.id=c.session_id
  WHERE s.phone='${numberADigits}' AND NOT c.is_group AND c.jid=c.phone_digits || '@s.whatsapp.net'
` : `
  SELECT cv.business_phone_number_id AS source_id, a.contact_wa_id, a.contact_name AS customer_name,
         NULL::text AS saved_name,a.contact_name AS notify_name,NULL::text AS verified_name,a.message_id,
         a.direction, a.type, a.content AS message_text, a.content, a.sent_at
  FROM ai_messages a JOIN conversations cv ON cv.id=a.conversation_id WHERE cv.channel='human'
`;
