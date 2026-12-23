import {createApp as app} from "../../src/app.ts";
import {agentChat} from "./preview.ts";
export const createApp=(wake:()=>void)=>app(wake,agentChat);
