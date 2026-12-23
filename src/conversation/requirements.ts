export const outsideArchiveLookup = `NOT EXISTS (
  SELECT 1 FROM agent_runs lookup
  WHERE lookup.conversation_id=a.conversation_id AND (lookup.archive_grant IS NOT NULL OR lookup.ai_owner_since IS NOT NULL)
    AND lookup.trigger_message_id>=a.message_id AND NOT EXISTS (
      SELECT 1 FROM agent_runs prior WHERE prior.conversation_id=a.conversation_id
        AND prior.trigger_message_id>=a.message_id AND prior.trigger_message_id<lookup.trigger_message_id)
)`;
