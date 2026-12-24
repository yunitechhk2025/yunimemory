import test from "node:test";
import assert from "node:assert/strict";
import {sharedAccess} from "../src/intelligence/shared-access.ts";

test("independent reads overlap, writers wait across tool rounds and queued authority expires",{timeout:3000},async()=>{
  const access=sharedAccess();
  const allowed=async()=>true;
  let release!:()=>void;
  const wait=new Promise<void>(done=>{release=done});
  const events:string[]=[];
  const first=access(false,allowed,async()=>{events.push("read");await wait;events.push("read done")});
  const second=access(false,allowed,async()=>{events.push("independent read")});
  const change=access(true,allowed,async()=>{
    events.push("tool read");
    await new Promise(resolve=>setImmediate(resolve));
    events.push("tool write");
    throw new Error("fixture");
  });
  let valid=true;
  const revoked=access(true,async()=>valid,async()=>events.push("revoked"));
  const last=access(false,allowed,async()=>events.push("next"));
  await second;
  assert.deepEqual(events,["read","independent read"]);
  valid=false;
  release();
  await Promise.all([first,assert.rejects(change,/fixture/),assert.rejects(revoked,/expired/),last]);
  assert.deepEqual(events,["read","independent read","read done","tool read","tool write","next"]);
});
