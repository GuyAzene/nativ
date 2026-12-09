// Paste into the browser console on a Moovit trip-plan page (links from
// `bun quality/src/links.ts`). Returns every route Moovit suggests, each one
// opened, with all it shows:
//   - the card as listed: its text (duration, arrival, fare, the lines, where
//     you board) and its legs (an icon and the text next to it, so walks
//     carry their minutes and rides their lines);
//   - the route's own page: the header (duration, fare, leave and arrive
//     times) and every step. A walk has the stop's name, its ID (the stop
//     code in MoT's feed), metres and minutes. A wait lists every line that
//     works, where each one heads, and the next departures. A ride has the
//     stop you get off at, its ID, the stops and minutes ridden, the fare.
// Steps are kept as Moovit's text (its first line says what the step is:
// "Walk to", "Wait for", "Ride to"), plus the step's icon and each line's
// icon, line and headsign; quality/src/refs.ts reads them into routes.
// Moovit's class names carry a build hash; the selectors match only the
// stable part ("SuggestedRoute-module"). If this returns no cards, the page
// changed and this script needs updating.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test, ms) => {
    for (let t = 0; t < ms; t += 250) {
      const v = test();
      if (v) return v;
      await sleep(250);
    }
    return null;
  };
  const routes = () => [...document.querySelectorAll('[class*="SuggestedRoute-module"][class*="__route"]')];
  const routePage = () => document.querySelector('[class*="ItineraryMainView-module"][class*="__container"]');
  const backButton = () => [...document.querySelectorAll("button, a, [role=button]")].find((e) => /^\s*Back\s*$/.test(e.innerText));

  // Routes load one by one after the page, sometimes seconds apart: wait
  // until the list has not changed for 4 seconds (at most 30 seconds).
  let last = "";
  for (let i = 0, same = 0; i < 60 && same < 8; i++) {
    await sleep(500);
    const now = routes().map((r) => r.innerText).join("|");
    same = now && now === last ? same + 1 : 0;
    last = now;
  }

  // Trains, light rail and cable cars are drawn with an operator logo (a
  // data: image); it is named by a short fingerprint of the image. Other
  // icons by their file name ("bus", "walk", "street").
  const fingerprint = (s) => {
    let x = 5381;
    for (let i = 0; i < s.length; i++) x = ((x * 33) ^ s.charCodeAt(i)) >>> 0;
    return x.toString(36);
  };
  const icon = (img) => {
    const src = (img && img.getAttribute("src")) || "";
    if (!src) return "";
    return src.startsWith("data:") ? "logo#" + fingerprint(src) : (src.match(/\/([\w-]+)\.(svg|png)/) || [])[1] || "?";
  };

  // The heading the card is listed under: "Suggested Routes", or "Combined
  // Transit & Personal Bike Routes" / "... Shared Bike Routes". A shared
  // bike is drawn with a station icon, not a route-type one, so without the
  // heading a "490, then a bike" card reads as "490" alone.
  const section = (route) => {
    for (let el = route, up = 0; el && up < 6; el = el.parentElement, up++) {
      for (let p = el.previousElementSibling; p; p = p.previousElementSibling) {
        const title = (p.innerText || "").split("\n")[0].trim();
        if (/Routes$/.test(title)) return title;
      }
    }
    return "";
  };

  const listed = (route) => ({
    text: route.innerText,
    section: section(route),
    legs: [...route.querySelectorAll('img[src*="routeTypes"], img[src^="data:"]')].map((img) => {
      let box = img.parentElement;
      for (let i = 0; i < 4 && box && !box.innerText.trim(); i++) box = box.parentElement;
      return { icon: icon(img), text: (box?.innerText || "").trim() };
    }),
  });

  const steps = () =>
    [...routePage().querySelectorAll('section[class*="routeStep"]')].map((s) => ({
      icon: icon(s.querySelector('[class*="typeIcon"] img')),
      lines: [...s.querySelectorAll('[class*="lineIcon"]')].map((l) => {
        const row = l.closest('[class*="multiOptionRow"], [class*="stepOption"]') || l.parentElement;
        return {
          icon: icon(l.querySelector("img")),
          line: l.innerText.trim(),
          headsign: row?.querySelector('[class*="stepSubtitle"]')?.innerText.trim() || "",
        };
      }),
      text: s.innerText.trim(),
    }));

  const count = routes().length;
  const cards = [];
  for (let i = 0; i < count; i++) {
    const route = routes()[i];
    if (!route) break;
    const card = listed(route);
    (route.querySelector('[class*="routeInner"]') || route).click();
    if (await until(() => routePage()?.querySelector('section[class*="routeStep"]'), 8000)) {
      await sleep(500); // the steps fill in after the header
      const text = routePage().innerText;
      card.header = text.slice(0, text.indexOf("Start from")).trim();
      card.steps = steps();
    }
    cards.push(card);
    backButton()?.click();
    await until(() => !routePage() && routes().length >= count, 8000);
    await sleep(300);
  }
  return { app: "moovit", page: location.pathname, cards };
})();
