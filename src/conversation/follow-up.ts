import type {Activity} from "./activity.ts";

type Subject = {sources?:import("../intelligence/model.ts").Plan["sources"];requested?:import("../intelligence/model.ts").Plan["topic"];range?:import("./activity.ts").Period;whatsAppOnly?:boolean};
export type CustomerRef = Subject & { phone:string; label:string };
export type Clarification = Subject & {
  matchIssue?:"unverified"|"noMatch";
  pending:"messages"|"chat"|"requirements"|"overview"|"status";
  latestOnly?:boolean;
  day?:"today"|"yesterday";
  chinese:boolean;
  whatsAppOnly:boolean;
};
export type CustomerFocus = CustomerRef | Clarification | Activity;
export type Discussion = {offset:number;period?:import("./activity.ts").Period};
export type SubjectState = {directory?:{numbered:boolean};discussion?:Discussion;focus:CustomerFocus; origin?:string; rootId?:string; positions?:string[]};
export type Task = SubjectState & {request:string;active:boolean;expires?:number; background?:{phone:string;request:string;expires:number}};
export type Exchange = {question:string;answer?:string;status:"answered"|"failed"|"unconfirmed"|"pending";private:boolean};
export type Thread = {previousReply?:string;turns:Exchange[];tasks:Task[]};

export type Receipt={conversation:string;sender:string;grant:string;trigger:string;reply:string;expires:number};
export function directReply(run:{conversationId:string;waId:string;afterId:string;quote:string|null;preceding:string;grant:string|null},
  item:Receipt,now:number) {
  return item.expires>now && item.conversation===run.conversationId && item.sender===run.waId &&
    item.grant===run.grant && item.trigger===run.afterId && item.reply===run.preceding &&
    (!run.quote || run.quote===item.reply);
}

export function checkpoint(task:SubjectState):SubjectState {
  const focus=task.focus;
  return {...(task.directory && {directory:task.directory}),focus:"phone" in focus?{...focus,label:""}:focus,origin:task.origin,rootId:task.rootId,positions:task.positions,discussion:task.discussion};
}

export function activeBackground(task:Task|undefined,now:number){
  if(!task?.background || task.background.expires<=now || !("phone" in task.focus) ||
    task.background.phone!==task.focus.phone) return;
  return task.background;
}
