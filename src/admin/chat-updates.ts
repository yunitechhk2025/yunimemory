import type { Response } from "express";

const clients = new Set<Response>();
const localStreams = new Set<Response>();
const maxLocalStreams = 3;

export function watchChats(res: Response) {
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(res.req.hostname);
  if (local && localStreams.size >= maxLocalStreams) {
    res.status(204).end();
    return;
  }
  if (local) localStreams.add(res);
  res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
  res.write(": connected\n\n");
  clients.add(res);
  const timer = setInterval(() => res.write(": heartbeat\n\n"), 25000);
  res.once("close", () => {
    clients.delete(res);
    localStreams.delete(res);
    clearInterval(timer);
  });
}

export function notifyChats() {
  for (const client of clients) client.write("data: refresh\n\n");
}
