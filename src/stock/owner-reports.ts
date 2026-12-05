/**
 * Updates for the owners of agisted cattle: which of their mobs have changed
 * since the last update that was sent, and the figures for one — where the
 * mob is, how long the paddock had rested, the stocking, the feed and how long
 * it should last, the rain, and the latest weights.
 *
 * Nothing is emailed from here. The report is copied into an email (or saved
 * as a PDF) by hand, then marked as sent; marking it keeps what was sent, and
 * which mob record it went up to, so the next one starts from there.
 */
import { paddockCells } from "../climate/silo.js";
import { db } from "../db/database.js";
import type { Outlook } from "../pasture/model.js";
import { paddockLatest } from "../pasture/cibo.js";
import { EVENT_ORDER, mobViews, paddockHistories, today, voidedIds } from "./store.js";
import { StockError } from "./actions.js";

const names = () => new Map((db.prepare("SELECT id, name, area_ha FROM features WHERE kind = 'paddock'").all() as Array<{ id: number; name: string; area_ha: number | null }>).map((f) => [f.id, f]));

interface EventRow { id: number; date: string; kind: string; head: number | null; head_change: number | null; weight_kg: number | null; adg_kg: number | null; paddock_ids: string | null; data: string }

/** A mob's events in order, mistakes and their markers left out. */
function mobEvents(mobId: number): EventRow[] {
  const voided = voidedIds();
  return (db.prepare(`SELECT id, date, kind, head, head_change, weight_kg, adg_kg, paddock_ids, data FROM mob_events WHERE mob_id = ? ORDER BY ${EVENT_ORDER}`).all(mobId) as EventRow[])
    .filter((e) => e.kind !== "void" && !voided.has(e.id));
}

export interface Change { date: string; text: string }

/** What happened to a mob after one of its records, in words, oldest first. */
function changesAfter(events: EventRow[], afterId: number): Change[] {
  const pad = names();
  const nm = (ids: number[]) => ids.map((id) => pad.get(id)?.name ?? `paddock #${id}`).join(" + ") || "no paddock";
  const out: Change[] = [];
  let where: number[] = [];
  // Records are dated, ids only count up; "after" is by the order they apply in.
  const cut = events.findIndex((e) => e.id === afterId);
  events.forEach((e, i) => {
    const ids = e.paddock_ids ? (JSON.parse(e.paddock_ids) as number[]) : null;
    const isNew = afterId === 0 || (cut >= 0 ? i > cut : e.id > afterId);
    if (isNew) {
      if (ids && (e.kind === "move" || e.kind === "opening") && JSON.stringify(ids) !== JSON.stringify(where)) {
        out.push({ date: e.date, text: e.kind === "opening" ? `In ${nm(ids)}` : `Moved from ${nm(where)} to ${nm(ids)}` });
      } else if (e.kind === "death") {
        out.push({ date: e.date, text: `${Math.abs(e.head_change ?? 0)} head died` });
      } else if (e.kind === "count") {
        out.push({ date: e.date, text: `Counted: ${e.head} head` });
      } else if (e.kind === "transfer" && e.head_change) {
        out.push({ date: e.date, text: e.head_change > 0 ? `${e.head_change} head joined the mob` : `${-e.head_change} head left the mob` });
      } else if (e.kind === "weigh" && e.weight_kg) {
        const ow = (JSON.parse(e.data || "{}") as Record<string, unknown>)["method"] === "optiweigh";
        // Optiweigh adds a weight most days: those show in the report's weights, not as changes.
        if (!ow) out.push({ date: e.date, text: `Weighed: ${Math.round(e.weight_kg)} kg average` });
      }
    }
    if (ids) where = ids;
  });
  return out;
}

const lastSent = (mobId: number) => db.prepare("SELECT id, last_event, sent_at, username FROM owner_reports WHERE mob_id = ? ORDER BY sent_at DESC LIMIT 1").get(mobId) as
  { id: number; last_event: number; sent_at: number; username: string | null } | undefined;

export interface PendingMob {
  mob_id: number; mob: string; owner: string; head: number; paddocks: string[];
  changes: Change[]; last_sent: number | null;
}

/** Every agisted mob on hand, with what has changed since its last update was sent. */
export function ownerUpdates(): { mobs: PendingMob[]; sent: Array<{ id: number; mob: string; owner: string; sent_at: number; username: string | null }> } {
  const pad = names();
  const mobs = mobViews().filter((v) => v.mob.owner && v.state.head > 0).map((v) => {
    const s = lastSent(v.mob.id);
    const events = mobEvents(v.mob.id);
    // Never sent: what's happened in the last 60 days, so the first update has something to say.
    const from = shiftDays(today(), -60);
    const changes = s ? changesAfter(events, s.last_event) : changesAfter(events, 0).filter((c) => c.date >= from);
    return {
      mob_id: v.mob.id, mob: v.mob.name, owner: v.mob.owner!, head: v.state.head,
      paddocks: v.state.paddock_ids.map((id) => pad.get(id)?.name ?? `#${id}`),
      changes, last_sent: s?.sent_at ?? null,
    };
  }).sort((a, b) => a.owner.localeCompare(b.owner) || a.mob.localeCompare(b.mob));
  const sent = db.prepare(`SELECT r.id, m.name AS mob, r.owner, r.sent_at, r.username FROM owner_reports r JOIN mobs m ON m.id = r.mob_id ORDER BY r.sent_at DESC LIMIT 30`).all() as
    Array<{ id: number; mob: string; owner: string; sent_at: number; username: string | null }>;
  return { mobs, sent };
}

function shiftDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

export interface OwnerReport {
  made_on: string;
  mob_id: number; mob: string; owner: string; head: number;
  /** The newest mob record this report covers. */
  last_event: number;
  changes: Change[];
  last_sent: number | null;
  move: { date: string; from: string[]; to: string[] } | null;
  paddock: {
    names: string[]; area_ha: number;
    rest_days: number | null; rested_since: string | null;
    head_total: number; head_per_ha: number; ae_total: number | null; ae_per_ha: number | null;
    feed: { kg_ha: number; green_kg_ha: number | null; green_pct: number | null; tonnes: number; reading_date: string | null; source: string | null; error: number | null } | null;
    days_of_feed: { median: number | null; dry: number | null; horizon: number } | null;
    residual: number | null;
  } | null;
  rain: { last30: number; median30: number | null; years: number } | null;
  weights: { date: string; kg: number; adg: number | null; optiweigh: boolean } | null;
}

/** The figures for one agisted mob's update, as of today. */
export function ownerReport(mobId: number, outlook: Outlook | null): OwnerReport {
  const views = mobViews();
  const v = views.find((x) => x.mob.id === mobId);
  if (!v || !v.mob.owner) throw new StockError("That isn't an agisted mob on hand");
  const pad = names();
  const events = mobEvents(mobId);
  const s = lastSent(mobId);
  const pending = ownerUpdates().mobs.find((m) => m.mob_id === mobId);

  // The latest move: the last record that changed where the mob is, and where it was before.
  let move: OwnerReport["move"] = null;
  let where: number[] = [];
  for (const e of events) {
    if (!e.paddock_ids) continue;
    const ids = JSON.parse(e.paddock_ids) as number[];
    if (JSON.stringify(ids) !== JSON.stringify(where) && where.length && (e.kind === "move" || e.kind === "opening")) {
      move = { date: e.date, from: where.map((id) => pad.get(id)?.name ?? `#${id}`), to: ids.map((id) => pad.get(id)?.name ?? `#${id}`) };
    }
    where = ids;
  }

  const ids = v.state.paddock_ids;
  let paddock: OwnerReport["paddock"] = null;
  if (ids.length) {
    const area = ids.reduce((s2, id) => s2 + (pad.get(id)?.area_ha ?? 0), 0);
    // Every mob in the same paddock(s) counts towards the stocking, whoever owns it.
    const here = views.filter((x) => x.state.head > 0 && x.state.paddock_ids.some((id) => ids.includes(id)));
    const head = here.reduce((s2, x) => s2 + x.state.head, 0);
    const ae = here.every((x) => x.ae_total !== null) ? here.reduce((s2, x) => s2 + (x.ae_total ?? 0), 0) : null;

    // The rest it had before this mob went in: the stretch with no stock that ended on or before the day it arrived.
    const hist = paddockHistories();
    const since = v.state.in_paddock_since;
    let rest: { from: string; to: string | null; days: number } | null = null;
    for (const id of ids) {
      const r = (hist.get(id)?.rests ?? []).filter((x) => x.to && since && x.to <= since).sort((a, b) => (a.to! < b.to! ? 1 : -1))[0];
      if (r && (!rest || r.to! > rest.to!)) rest = r;
    }

    // Feed: today's figure from the pasture model, area-weighted across the paddocks, and the reading it starts from.
    const ol = (outlook?.paddocks ?? []).filter((p) => ids.includes(p.id) && p.now !== null);
    const olArea = ol.reduce((s2, p) => s2 + p.area_ha, 0);
    const latest = new Map(paddockLatest().map((r) => [r.feature_id, r]));
    let feed: NonNullable<OwnerReport["paddock"]>["feed"] = null;
    if (ol.length && olArea > 0) {
      const kg = ol.reduce((s2, p) => s2 + p.now! * p.area_ha, 0) / olArea;
      const greens = ol.filter((p) => p.now_green !== null);
      const green = greens.length === ol.length ? ol.reduce((s2, p) => s2 + p.now_green! * p.area_ha, 0) / olArea : null;
      const reads = ids.map((id) => latest.get(id)).filter((r) => !!r).sort((a, b) => (a!.date < b!.date ? 1 : -1));
      const r0 = reads[0] ?? null;
      feed = {
        kg_ha: Math.round(kg), green_kg_ha: green === null ? null : Math.round(green),
        green_pct: green === null || kg <= 0 ? null : Math.round((green / kg) * 100),
        tonnes: Math.round((kg * olArea) / 1000),
        reading_date: r0?.date ?? null,
        source: r0 ? (r0.source === "cibo-pasturekey" ? "Cibo Labs PastureKey" : "satellite estimate") : null,
        error: r0?.error ?? null,
      };
    }
    // Days of feed with today's stock: the shortest of the paddocks (they're grazed together).
    let days: NonNullable<OwnerReport["paddock"]>["days_of_feed"] = null;
    if (ol.length && outlook) {
      const pick = (k: "median" | "low") => {
        const vals = ol.map((p) => p.days_left?.[k]);
        // null: lasts past the outlook's horizon.
        return vals.some((x) => x === undefined) ? null : vals.every((x) => x === null) ? null : Math.min(...vals.filter((x): x is number => x !== null));
      };
      days = { median: pick("median"), dry: pick("low"), horizon: outlook.horizon };
    }

    paddock = {
      names: ids.map((id) => pad.get(id)?.name ?? `#${id}`), area_ha: Math.round(area),
      rest_days: rest?.days ?? null, rested_since: rest?.from ?? null,
      head_total: head, head_per_ha: area > 0 ? Math.round((head / area) * 100) / 100 : 0,
      ae_total: ae === null ? null : Math.round(ae), ae_per_ha: ae === null || area <= 0 ? null : Math.round((ae / area) * 100) / 100,
      feed, days_of_feed: days, residual: outlook?.residual ?? null,
    };
  }

  // Rain at the paddock's weather grid point: the last 30 days, and the same 30 days' median over every year SILO has.
  let rain: OwnerReport["rain"] = null;
  const cell = ids.length ? paddockCells().get(ids[0]!) : undefined;
  if (cell) {
    const last = db.prepare("SELECT MAX(date) d FROM climate_daily WHERE cell = ? AND rain IS NOT NULL").get(cell) as { d: string | null };
    if (last.d) {
      const from = shiftDays(last.d, -29);
      const r30 = db.prepare("SELECT SUM(rain) mm FROM climate_daily WHERE cell = ? AND date BETWEEN ? AND ?").get(cell, from, last.d) as { mm: number | null };
      const md = (x: string) => x.slice(5);
      const wraps = md(from) > md(last.d);
      const yearly = (db.prepare(`
        SELECT CAST(strftime('%Y', date) AS INTEGER) - (CASE WHEN ? AND substr(date, 6) >= ? THEN -1 ELSE 0 END) AS y, SUM(rain) mm, COUNT(*) n
        FROM climate_daily WHERE cell = ? AND date < ? AND (${wraps ? "substr(date, 6) >= ? OR substr(date, 6) <= ?" : "substr(date, 6) BETWEEN ? AND ?"})
        GROUP BY y HAVING n >= 28 ORDER BY mm`).all(wraps ? 1 : 0, md(from), cell, from, md(from), md(last.d)) as Array<{ mm: number }>);
      rain = {
        last30: Math.round(r30.mm ?? 0),
        median30: yearly.length ? Math.round(yearly[Math.floor(yearly.length / 2)]!.mm) : null,
        years: yearly.length,
      };
    }
  }

  const lastWeigh = [...events].reverse().find((e) => e.kind === "weigh" && e.weight_kg);
  const weights = v.state.weight_kg !== null && v.state.last_weighed ? {
    date: v.state.last_weighed, kg: Math.round(v.state.weight_kg), adg: v.state.adg_kg === null ? null : Math.round(v.state.adg_kg * 100) / 100,
    optiweigh: !!lastWeigh && (JSON.parse(lastWeigh.data || "{}") as Record<string, unknown>)["method"] === "optiweigh",
  } : null;

  return {
    made_on: today(), mob_id: mobId, mob: v.mob.name, owner: v.mob.owner, head: v.state.head,
    last_event: events.length ? events[events.length - 1]!.id : 0,
    changes: pending?.changes ?? [], last_sent: s?.sent_at ?? null,
    move, paddock, rain, weights,
  };
}

/** Records that this mob's update was sent, and what it said. */
export function markSent(report: OwnerReport, username: string | null): number {
  const r = db.prepare("INSERT INTO owner_reports (mob_id, owner, last_event, report, username, sent_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(report.mob_id, report.owner, report.last_event, JSON.stringify(report), username, Date.now());
  return Number(r.lastInsertRowid);
}
