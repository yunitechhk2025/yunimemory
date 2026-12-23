import assert from "node:assert/strict";
import test from "node:test";
import { ToolTurn } from "../src/tool-turn.ts";
import type { ChatMessage } from "../src/llm.ts";

function call(id: string, args: unknown = {}, name = "todo_add") {
  return { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } };
}

const parameters = { properties: { text: { type: "string" }, n: { type: "integer" } } };

function fixture(result = "Added open to-do #1: buy milk", deadline = Date.now() + 5000) {
  const calls: string[] = [];
  const turn = new ToolTurn({
    definitions: ["todo_add", "todo_list"].map(name => ({ function: { name, parameters } })),
    async run(name) {
      calls.push(name);
      if (result === "timeout") throw new Error("secret");
      return result;
    },
  }, deadline);
  return { calls, turn };
}

test("validate the entire batch before dispatch", async () => {
  const malformed = call("2");
  malformed.function.arguments = "{";
  for (const invalid of [call("2", {}, "gmail_delete_draft"), call("2", null), call("2", []),
    call("2", { text: 123 }), call("2", { recipient: "unauthorized" }),
    call("2", { text: "4111 1111 1111 1111" }), call("1"), malformed]) {
    const { calls, turn } = fixture();
    assert.match(await turn.execute([call("1"), invalid], []) ?? "", /validate/);
    assert.deepEqual(calls, []);
  }
});

test("equivalent writes reuse evidence across rounds, reads stay fresh", async () => {
  const { calls, turn } = fixture();
  const exchange: ChatMessage[] = [];
  await turn.execute([call("1", { text: "buy milk", n: 1 })], exchange);
  await turn.execute([call("2", { n: 1, text: "buy milk" })], exchange);
  await turn.execute([call("3", {}, "todo_list"), call("4", {}, "todo_list")], exchange);
  assert.deepEqual(calls, ["todo_add", "todo_list", "todo_list"]);
  assert.deepEqual(exchange.map(m => m.tool_call_id), ["1", "2", "3", "4"]);
  assert.equal(turn.finish("Email sent"), "Added open to-do #1: buy milk");
});

test("unconfirmed writes stop dependent actions and never expose errors", async () => {
  for (const result of ["timeout", "Nothing to add.", "Error: secret", "", "Success"]) {
    const { calls, turn } = fixture(result);
    assert.match(await turn.execute([call("1"), call("2", { text: "later" })], []) ?? "",
      /^I couldn't (verify|confirm)/);
    assert.deepEqual(calls, ["todo_add"]);
  }
});

test("expired turns and excessive batches execute nothing", async () => {
  const expired = fixture(undefined, 0);
  assert.match(await expired.turn.execute([call("1")], []) ?? "", /Time limit/);
  assert.deepEqual(expired.calls, []);
  const { calls, turn } = fixture();
  assert.match(await turn.execute(Array.from({ length: 13 }, (_, i) => call(String(i))), []) ?? "", /limit for this request/);
  assert.deepEqual(calls, []);
});

test("partial failure preserves the verified result and stops subsequent writes", async () => {
  let invoked = 0;
  const turn = new ToolTurn({
    definitions: [{ function: { name: "todo_add", parameters } }],
    async run() {
      if (++invoked === 1) return "Added open to-do #1: buy milk";
      throw new Error("timeout");
    },
  }, Date.now() + 5000);
  const result = await turn.execute(["buy milk", "call vendor", "send quote"].map((text, i) =>
    call(String(i), { text })), []);
  assert.equal(invoked, 2);
  assert.match(result ?? "", /couldn't verify.*\nAdded open to-do #1: buy milk$/);
});

test("failed reads explain the lookup in the user's language without a write warning", async () => {
  for (const failure of ["timeout", "Error: secret", ""]) {
    const {turn, calls} = fixture(failure);
    const result = await turn.execute([call("1", {}, "todo_list"), call("2")], [
      {role:"user",content:"幫我查待辦事項"}, {role:"assistant",content:null},
    ]);
    assert.match(result ?? "", /未能讀取.*待辦/);
    assert.doesNotMatch(result ?? "", /secret|last action/);
    assert.deepEqual(calls, ["todo_list"]);
    assert.match(await fixture(failure).turn.execute([call("1", {}, "todo_list")], []) ?? "", /couldn't read.*to-do/);
  }
});

test("tool errors and confirmed changes use the resolved language",async()=>{
  const turn=new ToolTurn({
    language:"simplified",
    definitions:["todo_add","todo_list"].map(name=>({function:{name,parameters}})),
    async run(name) {return name==="todo_add" ? "Added open to-do #7: Meet Sam" : "Error: secret";}
  },Date.now()+10000);
  const reply=await turn.execute([call("1",{text:"Meet Sam"}),call("2",{},"todo_list")],[]);
  assert.match(reply!,/未能读取待办事项.*\n已添加待办.*Meet Sam/);
  assert.doesNotMatch(reply!,/secret/);
});
