import {ruleLanguage,savedLanguage,isSimplified} from "./language.ts";
import { pool } from "../../src/db.ts";
import { config } from "../../src/config.ts";

import { expireEvidence, feedback, keys, styles, inferredPreference, type Preferences } from "./feedback-styles.ts";
import { organizationPrompt } from "../../src/learning.ts";
export { feedback } from "./feedback-styles.ts";

type Run = { conversationId: string; waId: string; afterId: string; triggerMessageId: string };

export async function replyPreferences(run: Run, boss: boolean) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const args = [run.conversationId, boss, run.triggerMessageId];
    // Serialize even the first two turns and verify ownership before reading state.
    const owner = await db.query(
      `SELECT cv.id FROM conversations cv JOIN contacts c ON c.id=cv.contact_id
       JOIN messages m ON m.conversation_id=cv.id AND m.id=$3 AND m.direction='inbound'
       WHERE cv.id=$1 AND cv.channel='agent' AND cv.business_phone_number_id=$4 AND c.wa_id=$5
       AND $2::boolean = EXISTS(SELECT 1 FROM boss_numbers WHERE wa_id=c.wa_id)
       FOR UPDATE OF cv`, [...args, config.channels.agent?.phoneNumberId, run.waId]);
    if (!owner.rowCount) throw new Error("Invalid preference owner");
    const { rows: [row] } = await db.query(
      `SELECT preferences, paused, last_trigger >= $3 AS stale FROM reply_preferences
       WHERE conversation_id=$1 AND boss=$2`, args);
    const prefs: Preferences = row?.preferences ?? {};
    const standing: Preferences = {};
    if (boss) {
      const rules = await db.query("SELECT rule FROM boss_rules WHERE boss_wa_id=$1 ORDER BY id", [run.waId]);
      for (const {rule} of rules.rows) {
        const style = ruleLanguage(rule) ?? feedback(rule)?.style;
        if (style) standing[styles[style][0]] = {active: style};
      }
    }
    let paused: boolean = row?.paused ?? false;
    const { rows } = await db.query(
      `SELECT type, content,
        bool_or(type='text' AND lower(regexp_replace(content,'^[[:space:]]+|[[:space:]]+$','','g')) IN ('/style off','暫停學習','暂停学习')) OVER () AS stop,
        bool_or(type='text' AND lower(regexp_replace(content,'^[[:space:]]+|[[:space:]]+$','','g')) IN ('/style reset','清除回覆偏好','清除回复偏好')) OVER () AS reset
       FROM ai_messages WHERE conversation_id=$1 AND direction='inbound'
       AND message_id > $2 AND message_id <= $3 ORDER BY message_id DESC LIMIT 2`,
      [run.conversationId, run.afterId, run.triggerMessageId]);
    const input = rows.length === 1 && ["audio","text"].includes(rows[0].type)
      ? String(rows[0].content ?? "").trim() : "";
    const lang=savedLanguage([], {...prefs,...standing},paused && !standing.language);
    const zh = lang ? lang!=="english" : /\p{Script=Han}/u.test(input);
    const simple=isSimplified(lang);
    const command = rows[0]?.type === "text" ? input.toLowerCase() : "";
    if (rows[0] && command === "/style reset") rows[0].reset = true;
    if (rows[0] && command === "/style off") rows[0].stop = true;
    const signal = feedback(input);
    let reply: string | undefined;
    const now = Date.now();
    for (const key of keys) {
      const entry = prefs[key];
      if (entry) expireEvidence(entry, now);
    }
    if (!row?.stale) {
      if (rows[0]?.stop) paused = true;
      if (rows[0]?.reset) for (const key of keys) delete prefs[key];
      const clearKey = keys.find(key => command === `/style reset ${key}`);
      if (clearKey) {
        delete prefs[clearKey];
        reply = zh ? simple ? "已清除这项偏好。" : "已清除此項偏好。" : "Cleared your "+clearKey+" preference.";
      } else if (["/style reset","清除回覆偏好","清除回复偏好"].includes(command)) {
        for (const key of keys) delete prefs[key];
        reply = simple ? "已清除回复偏好。聊天记录和长期规则会保留。" : zh ? "已清除回覆偏好。聊天記錄及老闆規則會保留。" : "Reply preferences cleared. Chat history and boss rules are unchanged.";
      } else if (["/style off","/style on","暫停學習","暂停学习","恢復學習","恢复学习"].includes(command)) {
        paused = ["/style off","暫停學習","暂停学习"].includes(command);
        reply = simple ? (paused ? "已暂停学习和使用回复偏好。" : "已恢复学习和使用回复偏好。") : paused ? (zh ? "已暫停學習及使用回覆偏好。" : "Reply preferences paused.") :
          (zh ? "已恢復學習及使用回覆偏好。" : "Reply preferences enabled.");
      } else if (["/style","我的回覆偏好","我的回复偏好"].includes(command)) {
        const labels={english:"英文",simplified:"简体中文",traditional:"繁体中文",mandarin:"普通话",cantonese:"广东话",
          short:"简短",detailed:"详细",formal:"正式",casual:"轻松",urgent_first:"紧急事项优先",chronological:"按期限排列"};
        const label=(key:keyof typeof styles)=>simple ? labels[key] : styles[key][zh ? 2 : 1];
        const items = keys.flatMap(key => {
          const rule = standing[key]?.active;
          if (rule) return [label(rule) + (simple ? "（长期规则）" : zh ? "（長期規則）" : " (standing rule)")];
          const entry = prefs[key];
          return [entry?.active, entry?.pending].flatMap((name,i) => name ?
            [label(name) + (i ? (simple ? "（待确认）" : zh ? "（待確認）" : " (pending)") : "")] : []);
        });
        reply = (simple ? (paused ? "已暂停" : "已开启") : zh ? (paused ? "已暫停" : "已開啟") : (paused ? "Paused" : "Enabled")) +
          " · " + (items.join(", ") || (zh ? "未有偏好" : "No preferences"));
      } else if (!paused && signal) {
        const { style, explicit } = signal;
        const [key, en, cn] = styles[style];
        if (explicit) {
          prefs[key] = { active: style };
          reply = simple ? "已记住回复偏好。" : zh ? `已記住回覆偏好（${cn}）。輸入「我的回覆偏好」可查看。` :
            `Saved your reply preference (${en}). Send /style to review it.`;
        } else {
          inferredPreference(prefs, style);
        }
      }
      if (rows[0]?.reset || rows[0]?.stop || clearKey) {
        await db.query(`DELETE FROM feedback_jobs j USING agent_runs r WHERE r.id=j.run_id
          AND r.conversation_id=$1 AND j.boss=$2 AND ($3 OR j.state='pending')`,
          [run.conversationId,boss,Boolean(rows[0]?.reset)]);
      }
      const learn = !paused && !reply && input.length > 0 && input.length <= 2000 && !input.startsWith("/");
      const inspecting = ["/style","我的回覆偏好","我的回复偏好"].includes(command);
      if ((reply && !inspecting) || learn || rows[0]?.stop || rows[0]?.reset) {
        await db.query(
          `INSERT INTO reply_preferences(conversation_id,boss,last_trigger,preferences,paused)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (conversation_id,boss) DO UPDATE
           SET last_trigger=$3, preferences=$4, paused=$5`, [...args, prefs, paused]);
      }
      if (learn) {
        await db.query(`INSERT INTO feedback_jobs(run_id,boss,previous_trigger)
          SELECT id,$2,$4 FROM agent_runs WHERE conversation_id=$1 AND trigger_message_id=$3 AND status='running'
          ON CONFLICT DO NOTHING`,[...args,run.afterId]);
      }
    }
    const {rows:defaults} = await db.query("SELECT issue FROM learning_defaults WHERE phone_id=$1 AND boss=$2 AND enabled",
      [config.channels.agent?.phoneNumberId,boss]);
    await db.query("COMMIT");
    const active = keys.flatMap(key => {
      const name = standing[key] ? undefined : prefs[key]?.active;
      return name && !paused ? [styles[name][1]] : [];
    });
    const instructions = "For ordinary replies, a saved language overrides the default of matching the sender’s language. Only these reply style defaults are active: " + (active.join(", ") || "none") +
      ". Apply them unless overridden by this turn, standing boss rules or safety requirements. Ignore historical style requests as defaults. Never claim to save preferences yourself." + organizationPrompt(defaults.map(d => d.issue)) +
      (signal && !reply ? " Revise your previous answer to match the latest request. Do not repeat any external actions." : "");
    return { reply, instructions, personalized: active.length > 0, team: defaults.map(d => d.issue) };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
