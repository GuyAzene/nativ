// Paste into the browser console on a Moovit trip-plan page (see `bun quality/src/links.ts`).
// Returns one line per suggested route:
//   "49 min | 8:45 AM-9:31 AM | bus:47/48 > bus:178"
// The first time is when you board the first vehicle (Moovit shows "Leaves at").
// Walking-only and bike routes are skipped.
(async () => {
  const routesOnPage = () =>
    [...document.querySelectorAll('[class*="SuggestedRoute-module"][class*="__route"]')];
  // Routes load one by one, a few seconds after the page. Wait until the list
  // stops growing for 2 seconds (giving up after ~15s).
  let count = -1;
  for (let i = 0, stable = 0; i < 30 && stable < 4; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const now = routesOnPage().length;
    stable = now > 0 && now === count ? stable + 1 : 0;
    count = now;
  }

  // Trains and light rail are drawn with an embedded operator logo (a data: image)
  // instead of a named icon. We recognise those logos by a short fingerprint.
  const fingerprint = (s) => { let x = 5381; for (let i = 0; i < s.length; i++) x = ((x * 33) ^ s.charCodeAt(i)) >>> 0; return x.toString(36); };
  const LOGOS = { axgqkm: "rail" }; // axgqkm = Israel Railways
  const modeOf = (iconSrc) => {
    if (iconSrc.startsWith("data:")) return LOGOS[fingerprint(iconSrc)] || "logo#" + fingerprint(iconSrc);
    const name = (iconSrc.match(/routeTypes\/([A-Za-z_]+)/) || [])[1] || "?";
    if (/bicycle|bike|scooter/i.test(name)) return null; // bike routes are dropped
    if (/walk/i.test(name)) return "walk";
    if (/light|tram|metro|subway|carmelit/i.test(name)) return "lightrail";
    if (/rail|train/i.test(name)) return "rail";
    if (/bus|shuttle|taxi|sherut/i.test(name)) return "bus";
    return name;
  };

  return routesOnPage().map((route) => {
    const text = route.innerText;
    const allLegs = [...route.querySelectorAll('img[src*="routeTypes"], img[src^="data:"]')].map((icon) => {
      let box = icon.parentElement;
      for (let i = 0; i < 4 && box && !box.innerText.trim(); i++) box = box.parentElement;
      const lines = (box?.innerText || "").split("/").map((s) => s.trim()).filter(Boolean);
      return { mode: modeOf(icon.getAttribute("src")), lines };
    });
    if (allLegs.some((l) => l.mode === null)) return null; // a bike route
    const legs = allLegs.filter((l) => l.mode !== "walk"); // walks between rides aren't listed
    if (legs.length === 0) return null; // walking-only route
    const dur = (text.match(/(\d+ hr\s*)?(\d+ min)?/) || [""])[0].trim() || "?";
    const board = (text.match(/Leaves at ([\d:]+ [AP]M)/) || [])[1] || "?";
    const arrive = (text.match(/Arrive at ([\d:]+ [AP]M)/) || [])[1] || "?";
    // Train line names differ between apps, so trains are recorded as just "rail".
    return `${dur} | ${board}-${arrive} | ` + legs.map((l) => (l.mode === "rail" ? "rail" : l.mode + ":" + (l.lines.join("/") || "?"))).join(" > ");
  }).filter(Boolean);
})();
