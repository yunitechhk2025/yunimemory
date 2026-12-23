import { customerGoogleReader, DRIVE } from "../integrations/google/client.ts";
import { redactSensitive } from "../sensitive.ts";
import { maskLoginPair } from "../number-a-archive.ts";

type Read = Awaited<ReturnType<typeof customerGoogleReader>>;
export const sources = ["Gmail","Drive","Calendar"] as const;
type Source = typeof sources[number];
interface Fact { id:string; at:string; label:string; text:string }
interface Page { records:Fact[]; limited:boolean }
export type Snapshot = Partial<Record<Source, Page | null>>;

export function validAddress(email:string) {
  return email.length<=254 && !email.includes("..") &&
    /^[a-z0-9][a-z0-9_.+-]{0,63}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u.test(email);
}

function clean(value:string) {
  const text = redactSensitive(value.normalize("NFKC")).replace(/\s+/gu," ").trim();
  if (/(?:\b(?:password|otp|passcode|verification code|sign.in code|access token|api key|reset link)\b|密碼|密码|驗證碼|验证码|登入碼|登录码)/iu.test(text)) return "[Sensitive details hidden]";
  if (/\S+@\S+\.\S+\s+(?=\S*(?:[0-9]|[^\p{L}\s]))\S{8,}/u.test(text)) return "[Login details hidden]";
  return maskLoginPair(text).replace(/https?:\/\/\S+/giu,"[link]").replace(/[^\s@]+@[^\s@]+\.\S+/gu,"[email]").slice(0,280);
}

function address(field:string) {
  const bare = field.trim().toLowerCase();
  const email = /^[^<>@,;]*<([^<>]+)>$/u.exec(bare)?.[1] ?? bare;
  return validAddress(email) ? email : "";
}

const gmail = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
async function mail(read:Read,email:string,own:string):Promise<Page> {
  const list = await read<{messages?:{id:string}[];nextPageToken?:string}>(gmail,{
    q:`{from:${email} to:${email}} -in:drafts -in:trash -in:spam newer_than:180d`,maxResults:"6",
  });
  const records:Fact[]=[];
  for (const {id} of (list.messages ?? []).slice(0,6)) {
    if (!/^[\w-]+$/u.test(id)) continue;
    const msg=await read<{id:string;internalDate:string;labelIds:string[];snippet?:string;
      payload:{headers:{name:string;value:string}[]}}>(gmail+"/"+id,{
      format:"full",fields:"id,internalDate,labelIds,snippet,payload(headers)",
    });
    if (msg.id!==id || msg.labelIds.some(x=>["DRAFT","SPAM","TRASH"].includes(x))) continue;
    const get=(name:string)=>msg.payload.headers.filter(h=>h.name.toLowerCase()===name).map(h=>h.value).join(",");
    const from=address(get("from")),to=address(get("to"));
    const incoming=from===email && to===own;
    if ((!incoming && !(from===own && to===email && msg.labelIds.includes("SENT"))) || get("cc") || get("bcc")) continue;
    const at=new Date(Number(msg.internalDate)).toISOString();
    records.push({id,at,label:incoming?"Received email":"Sent email",text:clean(get("subject"))+" — "+clean(msg.snippet ?? "")});
  }
  records.sort((a,b)=>b.at.localeCompare(a.at));
  return {records,limited:Boolean(list.nextPageToken)};
}

async function drive(read:Read,email:string):Promise<Page> {
  const list=await read<{files?:{id:string;name:string;modifiedTime:string;owners?:{emailAddress:string}[];
    permissions?:{emailAddress?:string;type:string;deleted?:boolean}[]}[];nextPageToken?:string;incompleteSearch?:boolean}>(DRIVE+"/files",{
    q:`trashed = false and ('${email}' in owners or '${email}' in writers or '${email}' in readers)`,
    pageSize:"12",orderBy:"modifiedTime desc",supportsAllDrives:"true",includeItemsFromAllDrives:"true",
    fields:"nextPageToken,incompleteSearch,files(id,name,modifiedTime,owners(emailAddress),permissions(type,emailAddress,deleted))",
  });
  const records:Fact[]=[];
  for (const f of list.files ?? []) {
    const owner=f.owners?.some(o=>o.emailAddress?.toLowerCase()===email);
    if (!owner && !f.permissions?.some(p=>p.type==="user" && !p.deleted && p.emailAddress?.toLowerCase()===email)) continue;
    records.push({id:f.id,at:new Date(f.modifiedTime).toISOString(),label:owner?"Customer-owned file modified":"Shared file modified",text:clean(f.name)});
  }
  return {records:records.slice(0,6),limited:Boolean(list.nextPageToken || list.incompleteSearch || records.length>6)};
}

async function calendar(read:Read,email:string):Promise<Page> {
  const now=Date.now();
  const list=await read<{items?:{id:string;summary?:string;status:string;start:{dateTime?:string;date?:string};
    attendees?:{email?:string;responseStatus?:string}[]}[];nextPageToken?:string}>(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events",{
      q:email,singleEvents:"true",orderBy:"startTime",maxResults:"50",showDeleted:"false",
      timeMin:new Date(now-30*86400000).toISOString(),timeMax:new Date(now+90*86400000).toISOString(),
      fields:"nextPageToken,items(id,summary,status,start(date,dateTime),attendees(email,responseStatus))",
    });
  const records:Fact[]=[];
  for (const event of list.items ?? []) {
    const guest=event.attendees?.find(a=>a.email?.toLowerCase()===email);
    if (!guest || event.status==="cancelled") continue;
    const at=new Date(event.start.dateTime ?? event.start.date+"T00:00:00+08:00").toISOString();
    records.push({id:event.id,at,label:`${event.start.date?"All-day ":""}Event (${event.status}), RSVP ${guest.responseStatus??"unknown"}`,text:clean(event.summary ?? "")});
  }
  records.sort((a,b)=>Math.abs(Date.parse(a.at)-now)-Math.abs(Date.parse(b.at)-now));
  return {records:records.slice(0,6),limited:Boolean(list.nextPageToken || records.length>6)};
}

export async function collectSources(generation:string,email:string,own:string,current:()=>Promise<boolean>):Promise<Snapshot> {
  if (!validAddress(email) || !validAddress(own) || email===own || !await current()) return {};
  const read=await customerGoogleReader(generation,current);
  const [Gmail,Drive,Calendar]=await Promise.all([
    mail(read,email,own).catch(()=>null),drive(read,email).catch(()=>null),calendar(read,email).catch(()=>null),
  ]);
  return {Gmail,Drive,Calendar};
}
