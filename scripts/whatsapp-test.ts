process.env.WA_HUMAN_SOURCE = "cloud";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import type { ChannelConfig } from "../src/config.ts";

test("Graph message and acknowledgement operations only use Number B", async () => {
  let requests = 0;
  const graph = createServer((_req, res) => {
    requests++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ messages: [{ id: "fixture-send" }] }));
  });
  graph.listen(0, "127.0.0.1");
  try {
    await once(graph, "listening");
    const address = graph.address();
    assert(address && typeof address !== "string");
    process.env.DATABASE_URL = "postgresql://fixture@127.0.0.1/unused";
    process.env.GRAPH_BASE_URL = `http://127.0.0.1:${address.port}`;
    for (const role of ["HUMAN", "AGENT"]) {
      process.env[`WA_${role}_VERIFY_TOKEN`] = "fixture-verify";
      process.env[`WA_${role}_APP_SECRET`] = "fixture-secret";
      process.env[`WA_${role}_ACCESS_TOKEN`] = "fixture-token";
      process.env[`WA_${role}_PHONE_NUMBER_ID`] = `fixture-${role.toLowerCase()}`;
    }

    const { config } = await import("../src/config.ts");
    const { sendText, sendReaction, markReadWithTyping } = await import("../src/integrations/whatsapp.ts");
    const human = config.channels.human!;
    const agent = config.channels.agent!;
    const agentLabelOnHuman: ChannelConfig = { ...agent, phoneNumberId: human.phoneNumberId };
    for (const channel of [human, agentLabelOnHuman, { ...agent, phoneNumberId: "fixture-other" }]) {
      await assert.rejects(sendText(channel, "85290000001", "Fixture"), /configured agent number/);
      await assert.rejects(sendReaction(channel, "85290000001", "fixture-inbound", "👌"), /configured agent number/);
      await assert.rejects(markReadWithTyping(channel, "fixture-inbound"), /configured agent number/);
    }
    assert.equal(requests, 0);
    assert.equal((await sendText(agent, "85290000001", "Fixture")).waMessageId, "fixture-send");
    assert.equal(requests, 1);
  } finally {
    await new Promise<void>((resolve, reject) => graph.close(error => error ? reject(error) : resolve()));
  }
});
