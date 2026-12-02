// Paste into the browser console on a Google Maps transit-directions page
// (see `bun quality/src/links.ts`). Returns one line per suggested route:
//   "49 min | 8:42 AM-9:31 AM | bus:47 > bus:178"
// The first time is when you leave the start point (including the walk).
// Google's class names are machine-generated and may change; if this returns
// nothing, the page layout changed and this script needs updating.
(async () => {
  const rowsOnPage = () =>
    [...document.querySelectorAll(".m6QErb.XiKgde > div")].filter((d) => /—/.test(d.innerText || ""));
  for (let i = 0; i < 24 && rowsOnPage().length === 0; i++) await new Promise((r) => setTimeout(r, 500));

  const MODES = { Bus: "bus", Train: "rail", "Light rail": "lightrail", Tram: "lightrail", Subway: "lightrail", Walk: "walk" };
  const seen = new Set();
  const out = [];

  for (const row of rowsOnPage()) {
    // Read the row as a flat list of tokens: icon labels as "[Bus]", plus visible text.
    const tokens = [];
    const walk = document.createTreeWalker(row, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeType === 1) {
        const label = n.getAttribute("aria-label") || n.getAttribute("alt");
        if (label) tokens.push("[" + label + "]");
      } else {
        const t = n.textContent.trim();
        if (t && /[\w֐-׿—]/.test(t)) tokens.push(t);
      }
    }
    const dur = tokens.find((t) => /^(\d+ hr)?\s?(\d+ min)?$/.test(t) && /\d/.test(t)) || "?";
    const dash = tokens.indexOf("—");
    const leave = (tokens[dash - 1] || "?").replace(/\s*\(.*\)/, "");
    const arrive = tokens[dash + 1] || "?";

    const legs = [];
    let leg = null;
    for (const t of tokens.slice(dash + 2)) {
      const icon = t.match(/^\[(.+)\]$/);
      if (icon) {
        if (MODES[icon[1]]) { leg = { mode: MODES[icon[1]], lines: [] }; legs.push(leg); }
        else if (icon[1] === ", then") leg = null;
        else if (/Walking|Details/.test(icon[1])) break;
        continue;
      }
      // A clock time or "from" means we've run past the leg list into details.
      if (/^\d{1,2}:\d\d/.test(t) || t === "from") break;
      if (leg && leg.mode !== "walk") leg.lines.push(t);
      else if (!leg) break;
    }
    const transit = legs.filter((l) => l.mode !== "walk");
    // Train line names differ between apps, so trains are recorded as just "rail".
    const line = `${dur} | ${leave}-${arrive} | ` + transit.map((l) => (l.mode === "rail" ? "rail" : l.mode + ":" + (l.lines.join("/") || "?"))).join(" > ");
    if (!seen.has(line)) { seen.add(line); out.push(line); }
  }
  return out;
})();
