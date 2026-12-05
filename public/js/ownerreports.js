/**
 * Owner updates: for each agisted mob, what has changed since its last update,
 * and the update itself, ready to copy into an email or save as a PDF. The
 * app never emails anyone: it's sent by hand, then marked as sent here.
 *
 * The update is built once as a small piece of HTML with its styles set
 * through the CSSOM (the page's CSP blocks style attributes in markup), shown
 * as it is in the dialog, and copied as it is — so what's pasted into Outlook
 * looks like what was on screen.
 */
import { get, send } from "./api.js";
import { escapeHtml, localGet, localSet } from "./map.js";

const day = (d) => new Date(`${d}T00:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
const longDay = (d) => new Date(`${d}T00:00:00`).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const when = (t) => new Date(t).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
const n0 = (v) => Math.round(v).toLocaleString("en-AU");
const roundTo = (v, step) => Math.round(v / step) * step;
/** Weights older than this many days aren't put in an update. */
const WEIGHT_DAYS = 60;

export async function openOwnerUpdates(ctx) {
  const d = ctx.dialog;
  d.innerHTML = '<div class="dlg wide"><div class="body"><p class="muted">Looking for changes…</p></div></div>';
  if (!d.open) d.showModal();
  let r;
  try { r = await get("/api/owner-updates"); }
  catch (e) { d.querySelector(".body").innerHTML = `<div class="note err">${escapeHtml(e.message)}</div>`; return; }

  const owners = [...new Set(r.groups.map((g) => g.owner))];
  d.innerHTML = `
    <div class="dlg wide">
      <header><h2>Owner updates</h2></header>
      <div class="body">
        <p class="small">Agisted cattle on hand, by owner. An owner's mobs in the same paddock share one update. Each shows what has changed since its last update: open it to copy into an email or save as a PDF, then mark it as sent.</p>
        ${!r.groups.length ? '<p class="muted">No agisted cattle on hand.</p>' : owners.map((o) => `
          <h3>${escapeHtml(o)}</h3>
          ${r.groups.filter((g) => g.owner === o).map((g) => {
            const changes = mergeChanges(g.mobs);
            const sent = g.mobs.map((m) => m.last_sent);
            const lastSent = sent.some((x) => x === null) ? null : Math.min(...sent);
            return `
            <div class="ownmob">
              <div><b>${escapeHtml(g.paddocks.join(" + ") || "No paddock")}</b>
                <button class="btn${changes.length ? " primary" : ""}" data-open="${g.mobs.map((m) => m.mob_id).join(",")}">Open update</button></div>
              <div class="small">${g.mobs.map((m) => `${escapeHtml(m.mob)} <span class="muted">· ${m.head} hd</span>`).join("<br>")}</div>
              ${changes.length
                ? `<ul class="small ownchanges">${changes.map((c) => `<li>${day(c.date)}: ${escapeHtml(c.text)}</li>`).join("")}</ul>
                   <p class="muted tiny">${lastSent ? `Changes since the update sent ${when(lastSent)}.` : "Not all sent before: changes in the last 60 days."}</p>`
                : `<p class="muted tiny">No changes${lastSent ? ` since the update sent ${when(lastSent)}` : " in the last 60 days"}.</p>`}
            </div>`;
          }).join("")}`).join("")}
        ${r.sent.length ? `<details class="gap-top"><summary class="small">Updates sent</summary>
          <table class="list small"><tbody>${r.sent.map((s) => `<tr><td>${when(s.sent_at)}</td><td>${escapeHtml(s.owner)}</td><td>${escapeHtml(s.mobs)}</td><td class="muted">${escapeHtml(s.username || "")}</td></tr>`).join("")}</tbody></table></details>` : ""}
      </div>
      <footer class="btns"><button class="btn" id="ouClose">Close</button></footer>
    </div>`;
  d.querySelectorAll("[data-open]").forEach((b) => { b.onclick = () => openReport(ctx, b.dataset.open); });
  d.querySelector("#ouClose").onclick = () => d.close();
}

/**
 * The changes of several mobs as one list: the same change on the same day
 * (they moved together) once, otherwise named for the mob it happened to.
 */
function mergeChanges(mobs) {
  const by = new Map();
  for (const m of mobs) for (const c of m.changes) {
    const k = `${c.date}|${c.text}`;
    if (!by.has(k)) by.set(k, { ...c, mobs: [] });
    by.get(k).mobs.push(m.mob);
  }
  return [...by.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).map((c) => ({
    date: c.date,
    text: mobs.length > 1 && c.mobs.length < mobs.length ? `${c.text} (${c.mobs.join(", ")})` : c.text,
  }));
}

/* --------------------------------- one update --------------------------------- */

async function openReport(ctx, mobIds) {
  const d = ctx.dialog;
  d.innerHTML = '<div class="dlg wide"><div class="body"><p class="muted">Working out the figures…</p></div></div>';
  let r;
  try { r = await get(`/api/owner-updates/report?mobs=${encodeURIComponent(mobIds)}`); }
  catch (e) { d.querySelector(".body").innerHTML = `<div class="note err">${escapeHtml(e.message)}</div>`; return; }
  const property = ctx.state.meta?.propertyName || "";
  const signoff = localGet("ownerSignoff") || `Regards,\nDavid\n${property}`;

  d.innerHTML = `
    <div class="dlg wide ownreport">
      <header class="noprint"><h2>Update for ${escapeHtml(r.owner)}</h2></header>
      <div class="body">
        <div class="noprint">
          <p class="small"><b>Subject:</b> <span id="ouSubject">${escapeHtml(subject(r, property))}</span> <button class="linkbtn tiny" id="ouCopySubject">Copy</button></p>
          <div class="f"><label for="ouNote">A line of your own at the top (optional)</label><textarea id="ouNote" rows="2"></textarea></div>
          <div class="f"><label for="ouSign">Sign-off</label><textarea id="ouSign" rows="3">${escapeHtml(signoff)}</textarea></div>
        </div>
        <div id="ouMail" class="ownmail"></div>
      </div>
      <footer class="btns noprint">
        <button class="btn" id="ouBack">Back</button>
        <button class="btn" id="ouPdf">Save as PDF…</button>
        <button class="btn primary" id="ouCopy">Copy for email</button>
        ${ctx.canEdit ? '<button class="btn" id="ouSent">Mark as sent</button>' : ""}
      </footer>
    </div>`;
  const draw = () => {
    const host = d.querySelector("#ouMail");
    host.replaceChildren(mailNode(r, { note: d.querySelector("#ouNote").value, signoff: d.querySelector("#ouSign").value }));
  };
  draw();
  d.querySelector("#ouNote").oninput = draw;
  d.querySelector("#ouSign").oninput = () => { localSet("ownerSignoff", d.querySelector("#ouSign").value); draw(); };
  d.querySelector("#ouBack").onclick = () => openOwnerUpdates(ctx);
  d.querySelector("#ouCopySubject").onclick = () => copyText(d.querySelector("#ouSubject").textContent, ctx);
  d.querySelector("#ouCopy").onclick = () => copyMail(d.querySelector("#ouMail").firstElementChild, ctx);
  d.querySelector("#ouPdf").onclick = () => {
    // The browser's print, with only the update showing: choose "Save as PDF" as the printer.
    document.body.classList.add("printing-update");
    const done = () => { document.body.classList.remove("printing-update"); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    window.print();
  };
  d.querySelector("#ouSent")?.addEventListener("click", async () => {
    try {
      await send("POST", "/api/owner-updates/sent", { mobs: r.mobs.map((m) => m.mob_id) });
      ctx.toast(`Marked as sent to ${r.owner}`);
      openOwnerUpdates(ctx);
    } catch (e) { ctx.toast(e.message, { error: true }); }
  });
}

function subject(r, property) {
  const where = r.paddock?.names.join(" + ");
  const who = r.mobs.length === 1 ? `${r.mobs[0].mob} ` : "";
  return r.move && where
    ? `Your cattle at ${property}: ${who}moved to ${where} on ${day(r.move.date)}`
    : `Your cattle at ${property}: update${where ? ` from ${where}` : ""}`;
}

/* ------------------------------ the email itself ------------------------------ */

// Plain, email-safe styles: Outlook keeps inline styles and simple tables, little else.
const S = {
  wrap: "font-family: Calibri, Arial, sans-serif; font-size: 14px; color: #222; line-height: 1.45; max-width: 640px;",
  h: "font-size: 15px; font-weight: bold; margin: 18px 0 6px 0; color: #222;",
  table: "border-collapse: collapse; width: 100%; max-width: 640px; margin: 0 0 6px 0;",
  th: "text-align: left; vertical-align: top; padding: 5px 10px 5px 0; border-bottom: 1px solid #ddd; color: #555; font-weight: normal; width: 38%;",
  td: "text-align: left; vertical-align: top; padding: 5px 0; border-bottom: 1px solid #ddd;",
  p: "margin: 0 0 10px 0;",
  small: "font-size: 12px; color: #666; margin: 14px 0 10px 0;",
  ul: "margin: 0 0 6px 18px; padding: 0;",
};

/** The email as a DOM node, styled through the CSSOM so it can be shown, copied and printed as is. */
function mailNode(r, { note, signoff }) {
  const p = r.paddock;
  const rows = (pairs) => `<table data-s="table">${pairs.filter(Boolean).map(([k, v]) => `<tr><th data-s="th">${k}</th><td data-s="td">${v}</td></tr>`).join("")}</table>`;
  const head = (t) => `<div data-s="h">${t}</div>`;
  const b = (t) => `<b>${t}</b>`;

  const parts = [];
  parts.push(`<p data-s="p">Hi,</p>`);
  if (note?.trim()) parts.push(`<p data-s="p">${escapeHtml(note.trim()).replace(/\n/g, "<br>")}</p>`);
  parts.push(`<p data-s="p">Here's an update on your cattle on agistment${r.made_on ? `, as at ${escapeHtml(longDay(r.made_on))}` : ""}.</p>`);

  const many = r.mobs.length > 1;
  const mobRows = many
    ? [["Mobs", r.mobs.map((m) => `${escapeHtml(m.mob)}: ${n0(m.head)} head`).join("<br>")], ["Head", `${n0(r.head)} in all`]]
    : [["Mob", escapeHtml(r.mobs[0].mob)], ["Head", n0(r.head)]];
  if (r.move) {
    parts.push(head("The move"));
    parts.push(rows([
      ...mobRows,
      ["Moved", escapeHtml(longDay(r.move.date))],
      ["From", escapeHtml(r.move.from.join(" + "))],
      ["To", b(escapeHtml(r.move.to.join(" + "))) + (p ? ` (${n0(p.area_ha)} ha)` : "")],
    ]));
  } else {
    parts.push(head("Your cattle"));
    parts.push(rows([...mobRows, ["Paddock", p ? `${b(escapeHtml(p.names.join(" + ")))} (${n0(p.area_ha)} ha)` : "—"]]));
  }

  // The move shown above isn't repeated; anything else that happened is listed.
  const moveText = r.move ? `Moved from ${r.move.from.join(" + ")} to ${r.move.to.join(" + ")}` : null;
  const other = mergeChanges(r.mobs).filter((c) => !(r.move && c.date === r.move.date && c.text === moveText));
  if (other.length) {
    parts.push(head(r.last_sent ? "Also since our last update" : "Also lately"));
    parts.push(`<ul data-s="ul">${other.map((c) => `<li>${escapeHtml(day(c.date))}: ${escapeHtml(c.text)}</li>`).join("")}</ul>`);
  }

  if (p) {
    const f = p.feed, dof = p.days_of_feed;
    const dofText = !dof || (dof.median === null && dof.dry === null && !f) ? null
      : dof.median === null ? `more than ${dof.horizon} days at this stocking`
      : dof.median <= 0 ? "the paddock is at or below the level we leave behind, so they'll be moved shortly"
      : `about ${b(`${n0(roundTo(dof.median, dof.median >= 30 ? 5 : 1))} days`)} at this stocking before the paddock is grazed down to the ${n0(p.residual ?? 0)} kg/ha we leave behind${dof.dry !== null && dof.dry < dof.median ? `; about ${n0(roundTo(dof.dry, dof.dry >= 30 ? 5 : 1))} days if the coming months are dry` : ""}`;
    parts.push(head(r.move ? "The new paddock" : "The paddock"));
    parts.push(rows([
      p.rest_days !== null && r.move ? ["Rest before they went in", `${b(`${n0(p.rest_days)} days`)}${p.rested_since ? ` (no stock in it since ${escapeHtml(day(p.rested_since))})` : ""}`] : null,
      ["Stocking", `${n0(p.head_total)} head in the paddock: ${b(`${p.head_per_ha.toFixed(2)} head per hectare`)}${p.ae_per_ha !== null ? `, about ${p.ae_per_ha.toFixed(1)} AE per hectare` : ""}`],
      f ? ["Feed today", `about ${b(`${n0(roundTo(f.kg_ha, 10))} kg of dry matter per hectare`)}${f.green_kg_ha !== null ? `, of which about ${n0(roundTo(f.green_kg_ha, 10))} kg/ha (${f.green_pct}%) is green` : ""}`] : null,
      f ? ["Feed in the paddock", `about ${n0(roundTo(f.tonnes, 10))} tonnes of dry matter`] : null,
      dofText ? ["Days of feed", dofText] : null,
    ]));
  }

  if (r.rain) {
    const vs = r.rain.median30 === null ? "" : r.rain.median30 <= 0 ? ""
      : r.rain.last30 >= 2 * r.rain.median30 ? `, more than double the usual ${n0(r.rain.median30)} mm for this time of year`
      : r.rain.last30 >= 1.2 * r.rain.median30 ? `, above the usual ${n0(r.rain.median30)} mm for this time of year`
      : r.rain.last30 >= 0.8 * r.rain.median30 ? `, about the usual ${n0(r.rain.median30)} mm for this time of year`
      : `, below the usual ${n0(r.rain.median30)} mm for this time of year`;
    parts.push(head("The season"));
    parts.push(rows([["Rain, last 30 days", `${b(`${n0(r.rain.last30)} mm`)}${vs}`]]));
  }

  // Weights more than two months old say little about how they're doing now: left out.
  const fresh = new Date(`${r.made_on}T00:00:00`);
  fresh.setDate(fresh.getDate() - WEIGHT_DAYS);
  const weighed = r.mobs.filter((m) => m.weights && new Date(`${m.weights.date}T00:00:00`) >= fresh);
  if (weighed.length === 1 && !many) {
    const w = weighed[0].weights;
    parts.push(head("Weights"));
    parts.push(rows([
      ["Last weighed", `${escapeHtml(day(w.date))}${w.optiweigh ? ", on the Optiweigh" : ""}`],
      ["Average weight", b(`${n0(w.kg)} kg`)],
      w.adg !== null ? [w.adg < 0 ? "Losing" : "Gaining", b(`${Math.abs(w.adg).toFixed(2)} kg a day`)] : null,
    ]));
  } else if (weighed.length) {
    // One row per mob: its average, gain, and when and how it was weighed.
    parts.push(head("Weights"));
    parts.push(rows(weighed.map((m) => {
      const w = m.weights;
      return [escapeHtml(m.mob), `${b(`${n0(w.kg)} kg`)} average${w.adg !== null ? `, ${w.adg < 0 ? "losing" : "gaining"} ${b(`${Math.abs(w.adg).toFixed(2)} kg a day`)}` : ""} <span>(${escapeHtml(day(w.date))}${w.optiweigh ? ", Optiweigh" : ""})</span>`];
    })));
  }

  const f = p?.feed;
  const notes = [];
  if (f) notes.push(`The feed figures are ${f.source === "Cibo Labs PastureKey" ? "Cibo Labs PastureKey satellite estimates" : "satellite estimates"}${f.reading_date ? ` (latest reading ${escapeHtml(day(f.reading_date))}${f.error ? `, accurate to about ±${n0(roundTo(f.error, 10))} kg/ha` : ""})` : ""}, not measured on the ground.`);
  if (p?.days_of_feed) notes.push("Days of feed is a forecast based on past seasons' weather.");
  if (notes.length) parts.push(`<p data-s="small">${notes.join(" ")}</p>`);
  parts.push(`<p data-s="p">Any questions, just reply to this email.</p>`);
  if (signoff?.trim()) parts.push(`<p data-s="p">${escapeHtml(signoff.trim()).replace(/\n/g, "<br>")}</p>`);

  const box = document.createElement("div");
  box.innerHTML = parts.join("");
  box.dataset.s = "wrap";
  for (const el of [box, ...box.querySelectorAll("[data-s]")]) {
    el.style.cssText = S[el.dataset.s] || "";
    el.removeAttribute("data-s");
  }
  return box;
}

/* ----------------------------------- copying ---------------------------------- */

async function copyMail(node, ctx) {
  const html = node.outerHTML;
  const text = node.innerText;
  try {
    // Needs a secure page (https, or localhost); on a plain LAN address it isn't there.
    await navigator.clipboard.write([new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([text], { type: "text/plain" }),
    })]);
  } catch {
    // The older way: select what's shown and copy the selection, styles and all.
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    sel.removeAllRanges();
    sel.addRange(range);
    const ok = document.execCommand("copy");
    sel.removeAllRanges();
    if (!ok) { ctx.toast("Couldn't copy: select the update and press Ctrl+C", { error: true }); return; }
  }
  ctx.toast("Copied: start a new email in Outlook and press Ctrl+V");
}

async function copyText(text, ctx) {
  try { await navigator.clipboard.writeText(text); ctx.toast("Subject copied"); }
  catch { ctx.toast("Couldn't copy the subject: select it and press Ctrl+C", { error: true }); }
}
