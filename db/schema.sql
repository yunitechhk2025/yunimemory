-- Applied on every server start; every statement must be idempotent.

-- 1) Raw webhook payloads, exactly as Meta sent them. Source of truth:
--    everything below can be rebuilt from this table.
CREATE TABLE IF NOT EXISTS webhook_events (
  id           bigserial PRIMARY KEY,
  received_at  timestamptz NOT NULL DEFAULT now(),
  payload      jsonb NOT NULL,
  processed_at timestamptz,          -- NULL = not yet normalized
  error        text                  -- set when normalization failed
);
CREATE INDEX IF NOT EXISTS webhook_events_pending_idx
  ON webhook_events (id) WHERE processed_at IS NULL AND error IS NULL;

-- 2) One row per customer.
CREATE TABLE IF NOT EXISTS contacts (
  id           bigserial PRIMARY KEY,
  wa_id        text NOT NULL UNIQUE, -- customer's WhatsApp ID (phone number digits)
  profile_name text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- 3) One thread per (business number, customer).
CREATE TABLE IF NOT EXISTS conversations (
  id                       bigserial PRIMARY KEY,
  contact_id               bigint NOT NULL REFERENCES contacts (id),
  business_phone_number_id text NOT NULL,
  business_display_number  text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  last_message_at          timestamptz,
  UNIQUE (business_phone_number_id, contact_id)
);

-- 4) One row per message, in both directions.
CREATE TABLE IF NOT EXISTS messages (
  id                     bigserial PRIMARY KEY,
  wa_message_id          text NOT NULL UNIQUE, -- dedupe key (Meta retries deliveries)
  conversation_id        bigint NOT NULL REFERENCES conversations (id),
  direction              text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  type                   text NOT NULL,        -- text, audio, image, video, document, ...
  text_body              text,                 -- text body, media caption or button label
  reply_to_wa_message_id text,                 -- message this one quotes, if any
  sent_at                timestamptz NOT NULL,
  raw                    jsonb NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (conversation_id, sent_at);

-- 5) Files attached to messages (voice notes, images, documents).
CREATE TABLE IF NOT EXISTS media (
  id                  bigserial PRIMARY KEY,
  message_id          bigint NOT NULL UNIQUE REFERENCES messages (id),
  wa_media_id         text NOT NULL,
  kind                text NOT NULL,           -- audio, image, video, document, sticker
  mime_type           text,
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'stored', 'failed')),
  attempts            int NOT NULL DEFAULT 0,
  last_attempt_at     timestamptz,
  error               text,
  storage_path        text,                    -- relative to MEDIA_DIR
  size_bytes          bigint,
  sha256              text,                    -- of the stored file
  transcribe_attempts int NOT NULL DEFAULT 0,
  transcribe_error    text,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS media_pending_idx ON media (id) WHERE status = 'pending';

-- 6) Speech-to-text output. Kept separate from messages so a voice note can
--    be re-transcribed with a better model without losing the old result.
CREATE TABLE IF NOT EXISTS transcripts (
  id         bigserial PRIMARY KEY,
  media_id   bigint NOT NULL REFERENCES media (id),
  model      text NOT NULL,
  language   text,
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (media_id, model)
);

-- 7) Delivery receipts for outbound messages (sent / delivered / read / failed).
CREATE TABLE IF NOT EXISTS message_status_events (
  id              bigserial PRIMARY KEY,
  wa_message_id   text NOT NULL,
  status          text NOT NULL,
  recipient_wa_id text,
  occurred_at     timestamptz NOT NULL,
  raw             jsonb NOT NULL,
  UNIQUE (wa_message_id, status, occurred_at)
);

-- Columns added after the first release.
ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS channel text;  -- 'human' or 'agent'
ALTER TABLE conversations  ADD COLUMN IF NOT EXISTS channel text;
ALTER TABLE messages       ADD COLUMN IF NOT EXISTS sender_type text; -- customer, staff, agent
ALTER TABLE messages       ADD COLUMN IF NOT EXISTS source text;      -- webhook, echo, api

-- 8) One row per reply attempt on the agent number. trigger_message_id is the
--    newest user message the reply answers; UNIQUE makes each batch answered once.
CREATE TABLE IF NOT EXISTS agent_runs (
  id                 bigserial PRIMARY KEY,
  conversation_id    bigint NOT NULL REFERENCES conversations (id),
  trigger_message_id bigint NOT NULL UNIQUE REFERENCES messages (id),
  status             text NOT NULL CHECK (status IN ('running', 'replied', 'failed', 'skipped')),
  model              text,
  input              jsonb,                    -- messages sent to the LLM
  output             text,                     -- text sent to the user
  reply_message_id   bigint REFERENCES messages (id),
  error              text,
  latency_ms         int,
  created_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);
CREATE INDEX IF NOT EXISTS agent_runs_conversation_idx
  ON agent_runs (conversation_id, trigger_message_id);

-- 9) Extra LLMs the agent tries, in priority order, together with the env LLM_* fallback.
--    Added from /admin. api_key stays server-side; the viewer only shows a hint.
--    Env order is app_settings.llm_env_priority (default 1000, so it stays last until dragged).
CREATE TABLE IF NOT EXISTS llm_routes (
  id         bigserial PRIMARY KEY,
  provider   text NOT NULL CHECK (provider IN ('gemini', 'openai')),
  model      text NOT NULL,
  base_url   text NOT NULL,
  api_key    text NOT NULL,
  priority   int NOT NULL DEFAULT 10,
  enabled    boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 10) Speech-to-text settings saved from /admin. One row. When present, it
--     overrides env TRANSCRIBE_*. api_key stays server-side; the viewer shows a hint.
CREATE TABLE IF NOT EXISTS transcribe_config (
  id         int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  base_url   text NOT NULL,
  model      text NOT NULL,
  api_key    text NOT NULL DEFAULT '',
  enabled    boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 11) Small integer settings. llm_env_priority is the env LLM_* fallback's place
--     in the model order. Missing key means 1000 (last until dragged in /admin).
CREATE TABLE IF NOT EXISTS app_settings (
  key   text PRIMARY KEY,
  value int NOT NULL
);

-- 12) WhatsApp numbers (digits with country code, like wa_id) that may use the
--     boss-only Google tools on the agent number. Managed in /admin.
CREATE TABLE IF NOT EXISTS boss_numbers (
  wa_id      text PRIMARY KEY CHECK (wa_id ~ '^[0-9]{6,20}$'),
  label      text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 13) The boss's Google account. One row. OAuth client from Google Cloud plus the
--     refresh token from "Connect Google" in /admin. Secrets never leave the server.
CREATE TABLE IF NOT EXISTS google_account (
  id            int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  client_id     text NOT NULL,
  client_secret text NOT NULL,
  refresh_token text,
  email         text,
  connected_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- 14) One to-do list for the boss. No email addresses and no per-number split.
CREATE TABLE IF NOT EXISTS todos (
  id           bigserial PRIMARY KEY,
  text         text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS todos_open_idx ON todos (created_at, id) WHERE status = 'open';

-- 15) Scheduled brief toggles. app_settings stores integers only, so booleans live here.
--     Morning defaults on. The Friday 18:00 wrap defaults off.
CREATE TABLE IF NOT EXISTS brief_settings (
  id               int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  morning_enabled  boolean NOT NULL DEFAULT true,
  friday_enabled   boolean NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
INSERT INTO brief_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 16) One row per boss per Hong Kong date per brief. A later restart the same day
--     does not send again. status skipped means the 24-hour window was closed.
CREATE TABLE IF NOT EXISTS brief_deliveries (
  kind        text NOT NULL CHECK (kind IN ('morning', 'friday')),
  wa_id       text NOT NULL,
  hk_date     date NOT NULL,
  status      text NOT NULL CHECK (status IN ('sent', 'skipped')),
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, wa_id, hk_date)
);

-- What AI jobs should read: one row per message with a single `content`
-- column, whether the customer typed it or said it.
CREATE OR REPLACE VIEW ai_messages AS
SELECT
  m.id              AS message_id,
  m.conversation_id,
  c.wa_id           AS contact_wa_id,
  c.profile_name    AS contact_name,
  m.direction,
  m.type,
  m.sent_at,
  COALESCE(t.text, m.text_body) AS content,
  CASE
    WHEN t.text IS NOT NULL THEN 'transcript'
    WHEN m.text_body IS NOT NULL THEN 'text'
  END               AS content_source,
  t.language        AS transcript_language,
  md.storage_path   AS media_path,
  m.reply_to_wa_message_id,
  cv.channel,
  m.sender_type
FROM messages m
JOIN conversations cv ON cv.id = m.conversation_id
JOIN contacts c ON c.id = cv.contact_id
LEFT JOIN media md ON md.message_id = m.id
LEFT JOIN LATERAL (
  SELECT text, language
  FROM transcripts
  WHERE media_id = md.id
  ORDER BY created_at DESC
  LIMIT 1
) t ON true;

-- 17) Chats synced to the read-only linked device (Number A). Separate from
--     the Cloud API conversations table. Boss numbers may read them through
--     linked_list_chats and linked_read_chat. The agent never replies here,
--     and customers are never offered those tools.
CREATE TABLE IF NOT EXISTS linked_chats (
  jid        text PRIMARY KEY,
  title      text,
  is_group   boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS id bigint GENERATED BY DEFAULT AS IDENTITY;
CREATE UNIQUE INDEX IF NOT EXISTS linked_chats_id_idx ON linked_chats (id);

-- 18) One row per message the linked device is given. wa_message_id dedupes
--     history sync and live redelivery. media_path is relative to MEDIA_DIR
--     (voice notes and PDFs only). transcript is filled later and does not
--     block the insert.
CREATE TABLE IF NOT EXISTS linked_messages (
  id                bigserial PRIMARY KEY,
  wa_message_id     text NOT NULL UNIQUE,
  chat_jid          text NOT NULL REFERENCES linked_chats (jid),
  sender_jid        text,
  sender_name       text,
  sent_at           timestamptz NOT NULL,
  text_body         text,
  media_path        text,
  raw_type          text NOT NULL,
  from_me           boolean NOT NULL DEFAULT false,
  transcript        text,
  transcript_model  text,
  transcript_error  text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS linked_messages_chat_idx ON linked_messages (chat_jid, sent_at);
CREATE INDEX IF NOT EXISTS linked_messages_sent_idx ON linked_messages (sent_at DESC);
