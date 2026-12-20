import type { Request, Response } from "express";

export function limit(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

// Browsers auto-send basic auth cross-site; a custom header forces a CORS preflight that fails.
export function requireXhr(req: Request, res: Response): boolean {
  if (req.get("x-requested-with") === "yunimemory") return true;
  res.sendStatus(403);
  return false;
}
