import { once } from "node:events";
import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// Use the production entry point, but bind to an OS-assigned loopback port in tests.
const loopback = `
import { Server } from 'node:net';
const listen = Server.prototype.listen;
Server.prototype.listen = function (_port, callback) {
  this.once('listening', () => process.send(this.address().port));
  return listen.call(this, 0, '127.0.0.1', callback);
};
process.once('disconnect', () => process.exit(0));
`;

export async function startTestServer(env: NodeJS.ProcessEnv,entry="src/server.ts") {
  const child = fork(entry, [], {
    env: { PATH: process.env.PATH, ...env, PORT: "0" },
    execArgv: ["--import", "data:text/javascript," + encodeURIComponent(loopback)],
    stdio: "inherit",
  });

  const startup = new AbortController();
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once("message", (message) => {
        if (typeof message === "number") resolve(message);
        else reject(new Error("The test server reported an invalid port"));
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`The test server exited before listening (${code})`)));
      void delay(20_000, undefined, { signal: startup.signal, ref: false }).then(
        () => reject(new Error("The test server did not start within 20 seconds")),
        () => {},
      );
    });
    return {
      origin: `http://127.0.0.1:${port}`,
      async close() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill();
        await exited;
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    startup.abort();
  }
}
