import { cancelEvent, createEvent, listEvents, upcomingEvents, updateEvent } from "./calendar.ts";
import { googleErrorMessage } from "./client.ts";
import { describe, listDriveFolder, readDriveFile, recentDriveFiles, searchDrive } from "./drive.ts";
import { createDraft, deleteDraft, draftSummaries, readDraft, readGmail, searchGmail, updateDraft } from "./gmail.ts";

async function guarded(work: () => Promise<string>): Promise<string> {
  try {
    return await work();
  } catch (err) {
    throw new Error(googleErrorMessage(err));
  }
}

/** Drive, Calendar and Gmail drafts, so /admin can show which permissions are missing. */
export async function googleAccessCheck(): Promise<{ name: string; ok: boolean; detail: string }[]> {
  const check = async (name: string, work: () => Promise<string>) => {
    try {
      return { name, ok: true, detail: await work() };
    } catch (err) {
      return { name, ok: false, detail: googleErrorMessage(err).slice(0, 300) };
    }
  };
  return Promise.all([
    check("Drive", async () => {
      const files = await recentDriveFiles(3);
      return files.length ? files.map((f) => f.name).join(", ") : "Drive is empty";
    }),
    check("Calendar", () => upcomingEvents()),
    check("Gmail", async () => {
      const drafts = await draftSummaries();
      return drafts.length ? `${drafts.length} drafts` : "No drafts";
    }),
  ]);
}

/** Tool definitions in OpenAI chat/completions format. */
export const GOOGLE_TOOLS = [
  {
    type: "function",
    function: {
      name: "drive_search",
      description: "Search the boss's Google Drive by keyword (matches file names and file contents). Returns names, types and ids.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Keyword, e.g. a client name or 報價單" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_recent_files",
      description: "List the most recently modified files in the boss's Google Drive. Use for general questions like 'what is in my Drive' or 'my latest files'.",
      parameters: {
        type: "object",
        properties: { limit: { type: "integer", description: "How many files, 1-30. Default 15." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_list_folder",
      description: "List every file in one Google Drive folder, given the folder name or id. Use \"root\" for the top level of My Drive.",
      parameters: {
        type: "object",
        properties: { folder: { type: "string", description: "Folder name or folder id" } },
        required: ["folder"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drive_read_file",
      description: "Read the text of one Drive file by id: Google Docs, Sheets, Slides, PDF, Word (.docx) or Excel (.xlsx). Get the id from drive_search or drive_list_folder first.",
      parameters: {
        type: "object",
        properties: { file_id: { type: "string" } },
        required: ["file_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_list_events",
      description: "List Google Calendar titles, times (Hong Kong) and locations. Defaults to the next 7 days.",
      parameters: {
        type: "object",
        properties: {
          time_min: { type: "string", description: "Range start, ISO 8601 with +08:00, or YYYY-MM-DD. Optional." },
          time_max: { type: "string", description: "Range end, same format. Optional." },
          query: { type: "string", description: "Optional keyword, e.g. a client or meeting name." },
          include_event_ids: { type: "boolean", description: "Set true when finding an event to update or cancel." },
          include_details: { type: "boolean", description: "Set true when asked for descriptions or guest counts. Use a narrow date range or keyword." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_create_event",
      description: "Add an event to the boss's primary calendar. Does not invite anyone and sends no email. Times are Hong Kong time.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "Event title" },
          start: { type: "string", description: "ISO 8601 with +08:00, e.g. 2026-12-08T15:00:00+08:00. YYYY-MM-DD makes it all-day." },
          end: { type: "string", description: "Same format. For a one-day all-day event, end is the next date." },
          location: { type: "string" },
          description: { type: "string" },
        },
        required: ["summary", "start", "end"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_update_event",
      description: "Change the title, time or place of one event. Get event_id from calendar_list_events with include_event_ids=true. If the event has guests, they are notified of the change.",
      parameters: {
        type: "object",
        properties: {
          event_id: { type: "string" },
          summary: { type: "string" },
          start: { type: "string" },
          end: { type: "string" },
          location: { type: "string" },
          description: { type: "string" },
        },
        required: ["event_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calendar_cancel_event",
      description: "Cancel one calendar event by id from calendar_list_events with include_event_ids=true. If it has guests, they are notified. If several events could match, ask the boss before cancelling.",
      parameters: {
        type: "object",
        properties: { event_id: { type: "string" } },
        required: ["event_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_search",
      description: "Search the boss's Gmail. Uses Gmail search syntax, e.g. \"報價 newer_than:14d\". Returns subject, sender, date and message_id. Does not save any address.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_read",
      description: "Read one email in full by message_id from gmail_search.",
      parameters: {
        type: "object",
        properties: { message_id: { type: "string" } },
        required: ["message_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_list_drafts",
      description: "List the boss's Gmail drafts with their draft ids. Nothing is sent.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_read_draft",
      description: "Read one Gmail draft by draft_id.",
      parameters: {
        type: "object",
        properties: { draft_id: { type: "string" } },
        required: ["draft_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_create_draft",
      description: "Save a Gmail draft with no recipient and do not send it. The boss adds the recipient in Gmail and clicks Send. Pass reply_to_message_id so the draft stays on that email thread.",
      parameters: {
        type: "object",
        properties: {
          subject: { type: "string" },
          body: { type: "string" },
          reply_to_message_id: { type: "string", description: "Optional. message_id of the email being replied to." },
        },
        required: ["body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_update_draft",
      description: "Replace the subject or text of an existing draft. Still not sent, and the recipient stays empty.",
      parameters: {
        type: "object",
        properties: {
          draft_id: { type: "string" },
          subject: { type: "string" },
          body: { type: "string" },
        },
        required: ["draft_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gmail_delete_draft",
      description: "Delete one Gmail draft by draft_id. Does not delete the original email.",
      parameters: {
        type: "object",
        properties: { draft_id: { type: "string" } },
        required: ["draft_id"],
      },
    },
  },
];

export async function runGoogleTool(name: string, args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  return guarded(async () => {
    switch (name) {
      case "drive_search": return searchDrive(text("query"));
      case "drive_recent_files": {
        const n = Number(args.limit);
        return describe(await recentDriveFiles(Number.isInteger(n) && n >= 1 && n <= 30 ? n : 15));
      }
      case "drive_list_folder": return listDriveFolder(text("folder"));
      case "drive_read_file": return readDriveFile(text("file_id"));
      case "calendar_list_events": return listEvents(args);
      case "calendar_create_event": return createEvent(args);
      case "calendar_update_event": return updateEvent(args);
      case "calendar_cancel_event": return cancelEvent(args);
      case "gmail_search": return searchGmail(text("query"));
      case "gmail_read": return readGmail(text("message_id"));
      case "gmail_list_drafts": {
        const drafts = await draftSummaries();
        if (drafts.length === 0) return "No drafts.";
        return drafts.map((d) => `${d.subject} draft_id=${d.id}`).join("\n");
      }
      case "gmail_read_draft": return readDraft(args);
      case "gmail_create_draft": return createDraft(args);
      case "gmail_update_draft": return updateDraft(args);
      case "gmail_delete_draft": return deleteDraft(args);
      default: return `Unknown tool ${name}`;
    }
  });
}
