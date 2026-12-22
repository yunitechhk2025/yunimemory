import { config } from "./config.ts";
import { numberADigits } from "./number-a.ts";

// Only an exact phone JID can provide customer context. Unresolved LIDs stay in the admin archive.
export const archiveRows = config.linked ? `
  SELECT s.id AS source_id, c.phone_digits AS contact_wa_id, m.id AS message_id,
         CASE WHEN m.from_me THEN 'outbound' ELSE 'inbound' END AS direction,
         m.raw_type AS type, m.text_body AS content, m.sent_at
  FROM linked_messages m
  JOIN linked_chats c ON c.session_id=m.session_id AND c.jid=m.chat_jid
  JOIN linked_sessions s ON s.id=c.session_id
  WHERE s.phone='${numberADigits}' AND NOT c.is_group AND c.jid=c.phone_digits || '@s.whatsapp.net'
` : `
  SELECT cv.business_phone_number_id AS source_id, a.contact_wa_id, a.message_id,
         a.direction, a.type, a.content, a.sent_at
  FROM ai_messages a JOIN conversations cv ON cv.id=a.conversation_id WHERE cv.channel='human'
`;
