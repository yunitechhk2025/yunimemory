import { numberALink } from "./number-a-link.ts";
import { createApp } from "./app.ts";
import { config } from "./config.ts";
import { applySchema } from "./db.ts";
import { kick, runWorker } from "./worker.ts";

const app = createApp(kick);

await applySchema();
const enabled = Object.values(config.channels).filter(Boolean).map((c) => c!.name);
app.listen(config.port, () => {
  console.log(`Yuni memory listening on port ${config.port}; channels: ${enabled.join(", ") || "none"}`);
});
void runWorker();
if (config.linked && config.adminPassword) void numberALink.restore();
