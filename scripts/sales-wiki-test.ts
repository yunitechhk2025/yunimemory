import test from "node:test";
import assert from "node:assert/strict";
import { screenMedia } from "../src/local-media.ts";
import { UNSCREENED_ATTACHMENT } from "../src/sensitive.ts";

test("both WhatsApp channels accept screened UTF-8 text files and reject invalid or oversized input",async () => {
  const read = (data:Buffer) => screenMedia("document","text/plain; charset=utf-8",data);
  const text = await read(Buffer.from("需要報價 4111 1111 1111 1111"));
  assert.match(text,/需要報價/);
  assert.doesNotMatch(text,/4111/);
  assert.notEqual(await read(Buffer.alloc(32768,65)),UNSCREENED_ATTACHMENT);
  for (const data of [Buffer.alloc(32769,65),Buffer.from([0xff,0x41]),Buffer.from("a\0b")]) {
    assert.equal(await read(data),UNSCREENED_ATTACHMENT);
  }
});
