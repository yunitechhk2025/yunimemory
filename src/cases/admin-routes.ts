import express from "express";
import { requireXhr } from "../admin/request.ts";
import { caseView, createCase, editCase, listCases } from "./service.ts";
import { addSource, linkWhatsAppSource } from "./sources.ts";
import { DEMO_ADMIN, getFile, getSource } from "./store.ts";
import { SOURCE_LIMIT } from "./documents.ts";
import { DemoError, record } from "./workflows.ts";

export const demoAdmin = express.Router();

demoAdmin.use((req, res, next) => {
  if (req.method === "POST" && !requireXhr(req, res)) return;
  next();
});

demoAdmin.get("/cases", async (_req, res) => res.json(await listCases(DEMO_ADMIN)));
demoAdmin.post("/cases", express.json({ limit: "8kb" }), async (req, res) =>
  res.status(201).json(await createCase(DEMO_ADMIN, req.body)));
demoAdmin.get("/cases/:id", async (req, res) => res.json(await caseView(req.params.id, DEMO_ADMIN)));
demoAdmin.post("/cases/:id/actions", express.json({ limit: "128kb" }), async (req, res) =>
  res.json(await editCase(req.params.id, DEMO_ADMIN, req.body)));
demoAdmin.post("/cases/:id/sources", express.raw({ type: () => true, limit: SOURCE_LIMIT }), async (req, res) => {
  const { revision } = req.query;
  let name: string | undefined;
  try {
    const encoded = req.get("x-yuni-filename");
    if (encoded) name = decodeURIComponent(encoded);
  } catch {
    throw new DemoError("Invalid encoded file name.");
  }
  if (!Buffer.isBuffer(req.body) || typeof name !== "string" || typeof revision !== "string" || !/^\d+$/.test(revision)) {
    throw new DemoError("Supply a file, its name and the open case revision.");
  }
  res.status(201).json(await addSource(req.params.id, DEMO_ADMIN, name, req.body, { expectedRevision: Number(revision) }));
});
demoAdmin.post("/cases/:id/whatsapp-source", express.json({ limit: "8kb" }), async (req, res) => {
  const input = record(req.body);
  if (!Number.isSafeInteger(input.expectedRevision)) throw new DemoError("Supply the open case revision.");
  res.json(await linkWhatsAppSource(req.params.id, DEMO_ADMIN, String(input.messageId ?? ""), { expectedRevision: Number(input.expectedRevision) }));
});
demoAdmin.get("/cases/:id/sources/:source", async (req, res) => res.json(await getSource(req.params.id, req.params.source, DEMO_ADMIN)));
demoAdmin.get("/cases/:id/sources/:source/download", async (req, res) => {
  const item = await getSource(req.params.id, req.params.source, DEMO_ADMIN, true);
  res.attachment(item.name).type(item.mime).set("X-Content-Type-Options", "nosniff").send(item.data);
});
demoAdmin.get("/cases/:id/files/:revision/:name", async (req, res) => {
  const item = await getFile(req.params.id, Number(req.params.revision), req.params.name, DEMO_ADMIN);
  if (req.query.view === "print" && item.mime === "text/html") {
    res.set("Content-Security-Policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox")
      .set("X-Content-Type-Options", "nosniff").type("html").send(item.data);
    return;
  }
  res.attachment(item.filename).type(item.mime).set("X-Content-Type-Options", "nosniff").send(item.data);
});
demoAdmin.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof DemoError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const status = (err as { status?: number })?.status;
  if (status === 413 || status === 400) {
    res.status(status).json({ error: status === 413 ? "Request exceeds the file or form limit." : "Invalid request body." });
    return;
  }
  console.error("Demo case request failed", err instanceof Error ? err.name : "unknown error");
  res.status(500).json({ error: "The demo operation could not be completed." });
});
