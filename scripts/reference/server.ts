import {replyToAgentConversations} from "./agent.ts";
import { numberALink } from "../../src/number-a-link.ts";
import { createApp } from "./app.ts";
import { config } from "../../src/config.ts";
import { applySchema } from "../../src/db.ts";
import { kick, runWorker } from "../../src/worker.ts";

const app = createApp(kick);

await applySchema();
const enabled = Object.values(config.channels).filter(Boolean).map((c) => c!.name);
app.listen(config.port, () => {
  console.log(`Yuni memory listening on port ${config.port}; channels: ${enabled.join(", ") || "none"}`);
});
void runWorker(replyToAgentConversations);
if (config.linked && config.adminPassword) void numberALink.restore();
