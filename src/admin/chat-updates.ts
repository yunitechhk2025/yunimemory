import type { Response } from "express";

const clients = new Set<Response>();

export function watchChats(res: Response) {
  res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
  res.write(": connected\n\n");
  clients.add(res);
  const timer = setInterval(() => res.write(": heartbeat\n\n"), 25000);
  res.once("close", () => {
    clients.delete(res);
    clearInterval(timer);
  });
}

export function notifyChats() {
  for (const client of clients) client.write("data: refresh\n\n");
}
