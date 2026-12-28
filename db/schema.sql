-- Applied on every server start; every statement must be idempotent.

-- 1) Sanitized webhook payloads for replay and normalization.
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
CREATE INDEX IF NOT EXISTS messages_conversation_history_idx ON messages (conversation_id, id);

CREATE TABLE IF NOT EXISTS admin_agent_replies (
  message_id bigint PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  body       text NOT NULL
);

-- 5) Files attached to messages (voice notes, images, documents).
CREATE TABLE IF NOT EXISTS media (
  id                  bigserial PRIMARY KEY,
  message_id          bigint NOT NULL UNIQUE REFERENCES messages (id),
  wa_media_id         text NOT NULL,
  kind                text NOT NULL,           -- audio, image, video, document, sticker
  mime_type           text,
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'stored', 'failed', 'screened')),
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
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'media'::regclass AND conname = 'media_status_check'
             AND pg_get_constraintdef(oid) NOT LIKE '%screened%') THEN
    ALTER TABLE media DROP CONSTRAINT media_status_check;
    ALTER TABLE media ADD CONSTRAINT media_status_check CHECK (status IN ('pending', 'stored', 'failed', 'screened'));
  END IF;
END $$;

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
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS context_usage jsonb;

CREATE TABLE IF NOT EXISTS conversation_summaries (
  conversation_id    bigint NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  audience           text NOT NULL CHECK (audience IN ('customer', 'boss')),
  through_message_id bigint NOT NULL,
  summary            text NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, audience)
);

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

-- Durable preferences for one verified boss sender on the agent number.
CREATE TABLE IF NOT EXISTS boss_rules (
  id          bigserial PRIMARY KEY,
  boss_wa_id  text NOT NULL CHECK (boss_wa_id ~ '^[0-9]{6,20}$'),
  rule        text NOT NULL CHECK (char_length(rule) BETWEEN 1 AND 400),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS boss_rules_owner_rule_idx
  ON boss_rules (boss_wa_id, lower(rule));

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

-- 17) Chats synced from read-only linked phones. Separate from the Cloud API
--     conversations table. Several phones can be linked at once; a chat is
--     unique per phone, so the same WhatsApp jid on two phones stays two
--     threads. Boss numbers may read them through linked_list_chats and
--     linked_read_chat. The agent never replies here, and customers are
--     never offered those tools.
--     Existing databases used jid as the primary key. session_id 'legacy'
--     is that original phone, so those rows stay one thread.
CREATE TABLE IF NOT EXISTS linked_sessions (
  id         text PRIMARY KEY,
  phone      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO linked_sessions (id)
VALUES ('legacy')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS linked_chats (
  jid        text PRIMARY KEY,
  title      text,
  is_group   boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS id bigint GENERATED BY DEFAULT AS IDENTITY;
CREATE UNIQUE INDEX IF NOT EXISTS linked_chats_id_idx ON linked_chats (id);
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS session_id text NOT NULL DEFAULT 'legacy';
-- saved_name: name saved in WhatsApp (Baileys contact.name). notify_name: profile
-- push name. verified_name: business name. names keeps every one of those we
-- have actually received, so a later push name cannot hide an older one.
-- phone_digits is only set from a phone jid or a contact phoneNumber.
-- A linked device is not given the phone address book as its own field.
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS saved_name text;
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS verified_name text;
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS notify_name text;
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS phone_digits text;
ALTER TABLE linked_chats ADD COLUMN IF NOT EXISTS names text[] NOT NULL DEFAULT '{}';

-- WhatsApp addresses one person twice: 852…@s.whatsapp.net and a hidden @lid.
-- alias_jid is the extra address. canonical_jid is the phone address we keep.
CREATE TABLE IF NOT EXISTS linked_jid_aliases (
  session_id    text NOT NULL,
  alias_jid     text NOT NULL,
  canonical_jid text NOT NULL,
  PRIMARY KEY (session_id, alias_jid)
);

-- 18) One row per message a linked phone is given. (session_id, wa_message_id)
--     dedupes history sync and live redelivery for that phone. The same
--     message on another phone is stored again. media_path is relative to
--     MEDIA_DIR (voice notes and PDFs only). transcript is filled later and
--     does not block the insert.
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
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS session_id text NOT NULL DEFAULT 'legacy';
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS media_mime text;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS media_state text;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS media_error text;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS media_attempt_at timestamptz;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS visual_note text;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS visual_attempts int NOT NULL DEFAULT 0;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS visual_attempt_at timestamptz;
CREATE INDEX IF NOT EXISTS linked_photos_to_read ON linked_messages (session_id, id DESC)
  WHERE raw_type='image' AND media_state='stored' AND visual_note IS NULL AND visual_attempts<3;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS transcript_attempts int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS linked_messages_chat_idx ON linked_messages (chat_jid, sent_at);
CREATE INDEX IF NOT EXISTS linked_messages_sent_idx ON linked_messages (sent_at DESC);
CREATE INDEX IF NOT EXISTS linked_messages_session_chat_idx ON linked_messages (session_id, chat_jid, sent_at);

-- Move a pre-multi-phone database onto (session_id, jid) and
-- (session_id, wa_message_id). Fresh databases take the same path: the
-- CREATE statements above still use the original keys, and this block
-- replaces them. Safe to run on every startup.
DO $linked$
DECLARE
  pk_name text;
  con_name text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'linked_chats'::regclass
      AND conname = 'linked_chats_session_id_fkey'
  ) THEN
    ALTER TABLE linked_chats
      ADD CONSTRAINT linked_chats_session_id_fkey
      FOREIGN KEY (session_id) REFERENCES linked_sessions (id);
  END IF;

  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'linked_messages'::regclass
      AND c.contype = 'f'
      AND c.confrelid = 'linked_chats'::regclass
      AND cardinality(c.conkey) = 1
  LOOP
    EXECUTE format('ALTER TABLE linked_messages DROP CONSTRAINT %I', con_name);
  END LOOP;

  SELECT c.conname INTO pk_name
  FROM pg_constraint c
  WHERE c.conrelid = 'linked_chats'::regclass
    AND c.contype = 'p'
    AND cardinality(c.conkey) = 1;
  IF pk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE linked_chats DROP CONSTRAINT %I', pk_name);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'linked_chats'::regclass AND contype = 'p'
  ) THEN
    ALTER TABLE linked_chats ADD PRIMARY KEY (session_id, jid);
  END IF;

  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'linked_messages'::regclass
      AND c.contype = 'u'
      AND cardinality(c.conkey) = 1
      AND a.attname = 'wa_message_id'
  LOOP
    EXECUTE format('ALTER TABLE linked_messages DROP CONSTRAINT %I', con_name);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'linked_messages'::regclass
      AND conname = 'linked_messages_session_chat_fkey'
  ) THEN
    ALTER TABLE linked_messages
      ADD CONSTRAINT linked_messages_session_chat_fkey
      FOREIGN KEY (session_id, chat_jid)
      REFERENCES linked_chats (session_id, jid);
  END IF;
END
$linked$;

CREATE UNIQUE INDEX IF NOT EXISTS linked_messages_session_wa_idx
  ON linked_messages (session_id, wa_message_id);

-- 19) One logout email per linked phone. Inserted when that phone's creds are
--     about to be deleted (WhatsApp loggedOut / badSession, or Disconnect in
--     /admin). pending survives a restart that happens before Gmail accepts
--     the message; the next boot sends it once. A restart while creds are
--     still registered drops the row, so a logged-in restart sends nothing.
--     sent is never mailed again. One pending row per phone.
CREATE TABLE IF NOT EXISTS linked_logout_alerts (
  id          bigserial PRIMARY KEY,
  session_id  text NOT NULL,
  phone       text,
  label       text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS linked_logout_alerts_pending_session
  ON linked_logout_alerts (session_id) WHERE status = 'pending';

-- Token totals on a reply or transcript. Null on rows written before usage was logged.
-- usage_captured means the HTTP call is in llm_usage, so the row is not counted again.
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS input_tokens int;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS output_tokens int;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS usage_captured boolean NOT NULL DEFAULT false;

ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS input_tokens int;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS output_tokens int;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS audio_seconds numeric;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS usage_captured boolean NOT NULL DEFAULT false;

ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS transcript_input_tokens int;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS transcript_output_tokens int;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS transcript_audio_seconds numeric;
ALTER TABLE linked_messages ADD COLUMN IF NOT EXISTS transcript_usage_captured boolean NOT NULL DEFAULT false;

-- 20) One row per chat completion or transcription HTTP call that returned a body.
--     input_tokens and output_tokens stay null when that response had no usage object.
--     audio_seconds is set when a transcription response reports duration.
--     Older agent replies and transcripts are not backfilled.
CREATE TABLE IF NOT EXISTS llm_usage (
  id             bigserial PRIMARY KEY,
  kind           text NOT NULL CHECK (kind IN ('chat', 'transcription')),
  model          text NOT NULL,
  input_tokens   int,
  output_tokens  int,
  audio_seconds  numeric,
  created_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE llm_usage ADD COLUMN IF NOT EXISTS cached_tokens int;
CREATE INDEX IF NOT EXISTS llm_usage_created_idx ON llm_usage (created_at);

CREATE TABLE IF NOT EXISTS demo_cases (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('engineering', 'household', 'meeting', 'documents')),
  title text NOT NULL,
  owner_wa_id text,
  revision int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS demo_sources (
  case_id uuid NOT NULL REFERENCES demo_cases(id),
  id uuid NOT NULL,
  message_id bigint REFERENCES messages(id),
  name text NOT NULL,
  mime text NOT NULL,
  data bytea NOT NULL,
  sha256 text NOT NULL,
  inspection jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (case_id, id),
  UNIQUE (case_id, message_id)
);

CREATE TABLE IF NOT EXISTS demo_versions (
  case_id uuid NOT NULL REFERENCES demo_cases(id),
  revision int NOT NULL,
  kind text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (case_id, revision)
);

CREATE TABLE IF NOT EXISTS demo_files (
  case_id uuid NOT NULL,
  revision int NOT NULL,
  filename text NOT NULL,
  mime text NOT NULL,
  data bytea NOT NULL,
  sha256 text NOT NULL,
  PRIMARY KEY (case_id, revision, filename),
  FOREIGN KEY (case_id, revision) REFERENCES demo_versions(case_id, revision)
);

-- Only normalized style choices and pending evidence, never free-form directives.
CREATE TABLE IF NOT EXISTS reply_preferences (
  conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  boss boolean NOT NULL,
  last_trigger bigint NOT NULL,
  preferences jsonb NOT NULL DEFAULT '{}',
  paused boolean NOT NULL DEFAULT false,
  PRIMARY KEY (conversation_id, boss)
);

-- One classification job per claimed turn. Content stays in the message archive.
CREATE TABLE IF NOT EXISTS feedback_jobs (
  run_id bigint PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  boss boolean NOT NULL,
  previous_trigger bigint NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','done','failed')),
  outcome text CHECK(outcome IN ('positive','negative','neutral')),
  issue text,
  attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feedback_queue ON feedback_jobs(available_at) WHERE state='pending';
CREATE INDEX IF NOT EXISTS feedback_recent ON feedback_jobs(created_at);
CREATE TABLE IF NOT EXISTS learning_defaults (
  phone_id text NOT NULL,
  boss boolean NOT NULL,
  issue text NOT NULL,
  enabled boolean NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(phone_id,boss,issue)
);
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS reply_personalized boolean;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS team_defaults text[];
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS feedback_route text;

ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS delivery_state text
  CHECK (delivery_state IN ('ready', 'sending', 'sent', 'unknown', 'skipped'));
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS delivery_recipient text;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS delivery_phone text;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS delivery_source text
  CHECK (delivery_source IN ('api', 'boss-api', 'demo-api'));
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS delivery_deadline timestamptz;
CREATE INDEX IF NOT EXISTS agent_runs_ready_idx ON agent_runs(id) WHERE delivery_state = 'ready';

ALTER TABLE boss_numbers ADD COLUMN IF NOT EXISTS archive_grant uuid;
ALTER TABLE boss_numbers ALTER COLUMN archive_grant SET DEFAULT gen_random_uuid();
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS archive_grant uuid;

CREATE TABLE IF NOT EXISTS wiki_pages (
  id bigserial PRIMARY KEY,
  conversation_id bigint NOT NULL REFERENCES conversations(id),
  granted_at timestamptz NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80)
);
CREATE UNIQUE INDEX IF NOT EXISTS wiki_title_idx ON wiki_pages(conversation_id, granted_at, lower(title));

CREATE TABLE IF NOT EXISTS wiki_versions (
  id bigserial PRIMARY KEY,
  page_id bigint NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
  source_id bigint NOT NULL REFERENCES messages(id),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  state text NOT NULL CHECK (state IN ('draft','published','rejected')),
  author text NOT NULL CHECK (author IN ('boss','suggestion','admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wiki_versions_page_idx ON wiki_versions(page_id, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS wiki_origin_idx ON wiki_versions(source_id) WHERE author <> 'admin';
CREATE INDEX IF NOT EXISTS wiki_source_idx ON wiki_versions(source_id);
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS boss_wiki_versions bigint[];
ALTER TABLE conversation_summaries ADD COLUMN IF NOT EXISTS wiki_filtered boolean NOT NULL DEFAULT false;

ALTER TABLE google_account ADD COLUMN IF NOT EXISTS generation uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS google_account_generation ON google_account(generation);

CREATE TABLE IF NOT EXISTS customer_google (
  chat_id bigint PRIMARY KEY REFERENCES linked_chats(id) ON DELETE CASCADE,
  phone text NOT NULL CHECK (phone ~ '^[1-9][0-9]{5,14}$'),
  generation uuid NOT NULL REFERENCES google_account(generation) ON DELETE CASCADE,
  email text NOT NULL UNIQUE CHECK (email=lower(email) AND length(email) BETWEEN 5 AND 254),
  link_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  linked_at timestamptz NOT NULL DEFAULT now(),
  revision uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  snapshot jsonb NOT NULL DEFAULT '{}',
  checked_at timestamptz,
  due_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  lease_until timestamptz
);
CREATE INDEX IF NOT EXISTS customer_google_due ON customer_google(due_at);

CREATE OR REPLACE FUNCTION rotate_customer_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.client_id,OLD.client_secret,OLD.refresh_token,OLD.email,OLD.connected_at)
    IS DISTINCT FROM (NEW.client_id,NEW.client_secret,NEW.refresh_token,NEW.email,NEW.connected_at) THEN
    DELETE FROM customer_google WHERE generation=OLD.generation;
    NEW.generation := gen_random_uuid();
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER customer_account_changed BEFORE UPDATE ON google_account
  FOR EACH ROW EXECUTE FUNCTION rotate_customer_account();

CREATE OR REPLACE VIEW customer_directory AS
  SELECT c.id AS chat_id, c.session_id, s.phone AS business_phone, c.phone_digits AS phone,
         c.saved_name, c.verified_name, c.notify_name
  FROM linked_chats c JOIN linked_sessions s ON s.id=c.session_id
  WHERE NOT c.is_group AND c.phone_digits ~ '^[1-9][0-9]{5,14}$'
    AND c.jid=c.phone_digits || '@s.whatsapp.net'
    AND EXISTS (SELECT 1 FROM linked_messages m WHERE m.session_id=c.session_id AND m.chat_jid=c.jid);

ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS rule_owner_since timestamptz;

ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS ai_route text;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS rule_pending jsonb;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS ai_owner_since timestamptz;
CREATE TABLE IF NOT EXISTS yuni_reports (
  id bigserial PRIMARY KEY,
  owner text NOT NULL REFERENCES boss_numbers(wa_id) ON DELETE CASCADE,
  owner_since timestamptz NOT NULL,
  conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  grant_id uuid NOT NULL,
  report text NOT NULL,
  audience text NOT NULL,
  language text NOT NULL,
  minute integer NOT NULL CHECK(minute BETWEEN 0 AND 1439),
  weekday integer CHECK(weekday BETWEEN 0 AND 6),
  event boolean NOT NULL DEFAULT false,
  source_id bigint UNIQUE NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  last_observed bigint,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS yuni_report_active ON yuni_reports(owner,grant_id,report,audience,minute,coalesce(weekday,-1),event) WHERE enabled;
CREATE TABLE IF NOT EXISTS yuni_report_runs (
  report_id bigint NOT NULL REFERENCES yuni_reports(id) ON DELETE CASCADE,
  slot text NOT NULL,
  state text NOT NULL CHECK (state IN ('claimed','skipped','sent','unknown','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(report_id,slot)
);
ALTER TABLE yuni_report_runs ADD COLUMN IF NOT EXISTS attempts smallint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS boss_rule_history (
  id bigserial PRIMARY KEY,
  boss_wa_id text NOT NULL,
  owner_since timestamptz NOT NULL,
  conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  trigger_id bigint NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  source_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  rule_id bigint NOT NULL,
  before_rule text,
  after_rule text,
  undone boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (before_rule IS DISTINCT FROM after_rule)
);
ALTER TABLE boss_rule_history ADD COLUMN IF NOT EXISTS list_layout text CHECK (list_layout IN ('numbered','plain'));
CREATE INDEX IF NOT EXISTS boss_rule_history_recent ON boss_rule_history(boss_wa_id,owner_since,conversation_id,id DESC);
ALTER TABLE yuni_reports ADD COLUMN IF NOT EXISTS period_selector jsonb NOT NULL DEFAULT '"all"'::jsonb;

ALTER TABLE media ADD COLUMN IF NOT EXISTS stage_timings jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS stage_timings jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS agent_turn_memory (
  run_id bigint PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  after_id bigint NOT NULL,
  grant_id uuid,
  archive_id text,
  subject jsonb,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '15 minutes'
);
CREATE INDEX IF NOT EXISTS agent_turn_expiry ON agent_turn_memory(expires_at);

CREATE TABLE IF NOT EXISTS preview_turn_memory (
  token_hash text PRIMARY KEY,
  sealed bytea NOT NULL,
  lease uuid,
  leased_until timestamptz,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '15 minutes'
);
CREATE INDEX IF NOT EXISTS preview_turn_expiry ON preview_turn_memory(expires_at);
