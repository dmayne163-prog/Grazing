/** Owner updates for agisted cattle: what's changed, one mob's report, and marking it sent. */
import { Router } from "express";
import { requireAdmin, requireAuth } from "../auth/middleware.js";
import { addEvent } from "../db/database.js";
import { logger } from "../logger.js";
import { StockError } from "../stock/actions.js";
import { markSent, ownerReport, ownerUpdates } from "../stock/owner-reports.js";
import { outlook } from "./pasture-routes.js";

const log = logger("owner-reports");
export const ownerApi = Router();
ownerApi.use(requireAuth);

ownerApi.get("/owner-updates", (_req, res) => {
  res.json(ownerUpdates());
});

/** The mobs an update covers, from ?mobs=1,2 or { mobs: [1, 2] }. */
const mobList = (v: unknown): number[] => {
  const list = Array.isArray(v) ? v : String(v ?? "").split(",");
  return [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
};

ownerApi.get("/owner-updates/report", async (req, res) => {
  const ids = mobList(req.query["mobs"]);
  if (!ids.length) { res.status(400).json({ error: "Which mobs?" }); return; }
  try {
    const o = await outlook().catch(() => null);
    res.json(ownerReport(ids, o));
  } catch (e) {
    if (e instanceof StockError) { res.status(400).json({ error: e.message }); return; }
    log.error("owner report failed", e);
    res.status(500).json({ error: "The report couldn't be worked out" });
  }
});

/** Marks the update sent: the report is worked out again here, so what's kept is what the figures were. */
ownerApi.post("/owner-updates/sent", requireAdmin, async (req, res) => {
  const ids = mobList((req.body ?? {})["mobs"]);
  if (!ids.length) { res.status(400).json({ error: "Which mobs?" }); return; }
  try {
    const o = await outlook().catch(() => null);
    const r = ownerReport(ids, o);
    markSent(r, req.user?.username ?? null);
    addEvent({ ts: Date.now(), source: "stock", kind: "action", severity: "info", message: `${req.user?.username ?? null} sent ${r.owner} an update on ${r.mobs.map((m) => m.mob).join(" + ")}`, value: null });
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof StockError) { res.status(400).json({ error: e.message }); return; }
    log.error("marking an owner update sent failed", e);
    res.status(500).json({ error: "Couldn't mark it sent" });
  }
});
