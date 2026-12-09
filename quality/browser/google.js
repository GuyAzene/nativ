// Paste into the browser console on a Google Maps transit-directions page
// (links from `bun quality/src/links.ts`). Returns every route Google
// suggests, each one opened, with all it shows:
//   - the row as listed: leave and arrive times, duration, the lines, where
//     you board, walking minutes, fare when shown;
//   - the route's details: every step with its time, the stop's name and ID
//     (the stop code in MoT's feed), each ride's line and where it heads,
//     minutes and stops ridden, walks with minutes and metres, the operators.
//     Only what the page shows: the folded lists (every stop on the way, the
//     turns of a walk) stay out.
// Both are kept as tokens: the page's text pieces in order, with icons as
// "[Bus]", "[Train]", "[Walk]" (their labels), so a line can be told from
// its mode. quality/src/refs.ts reads them into routes.
// Google's class names are machine-generated and may change; if this
// returns no cards, the page changed and this script needs updating.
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
  // A route row has exactly one "—" (leave—arrive); the list around them has several.
  const rows = () =>
    [...document.querySelectorAll(".m6QErb.XiKgde > div")].filter((d) => ((d.innerText || "").match(/—/g) || []).length === 1);
  const panel = () => document.querySelector('[role="main"]');
  const visible = (e) => e && e.offsetParent !== null;
  const backButton = () => [...document.querySelectorAll('button[aria-label="Back"]')].find(visible);
  // Buttons and labels of the page itself, not of the route.
  const CHROME = /^\[(Toggle|Back|Send |Share|Print|Close|Copy|Collapse|Directions from|Menu|Search|Remove|Reverse|Zoom|Show|Browse|From your device)/;

  // Text that isn't drawn (folded lists, a hidden second copy of each step)
  // has an empty innerText; those parts are skipped.
  const shown = (n) => n.checkVisibility() && !(n.innerText === "" && n.textContent.trim() !== "");
  const tokens = (el) => {
    const out = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeType === 1 && (/^(STYLE|SCRIPT)$/.test(n.tagName) || !shown(n)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeType === 1) {
        const label = n.getAttribute("aria-label") || n.getAttribute("alt");
        if (label && !CHROME.test("[" + label)) out.push("[" + label + "]");
      } else {
        const t = n.textContent.trim();
        if (t) out.push(t);
      }
    }
    return out;
  };

  for (let i = 0; i < 24 && rows().length === 0; i++) await sleep(500);
  await sleep(1000);

  const count = rows().length;
  const cards = [];
  for (let i = 0; i < count; i++) {
    const row = rows()[i];
    if (!row) break;
    const card = { listed: tokens(row) };
    // Selecting a row shows its "Details" button; that opens the steps.
    row.click();
    const details = await until(() => [...row.querySelectorAll("button")].find((b) => /Details/.test(b.innerText)), 3000);
    details?.click();
    if (await until(() => rows().length === 0 && backButton(), 8000)) {
      // The steps fill in after the header. Two layouts:
      //   most routes: the summary again, "Add to Calendar", the steps,
      //     then "Tickets and information" and the operators;
      //   routes Google sells tickets for: the summary, "Buy tickets",
      //     "More info on" and the operator, the steps, "Add to Calendar".
      // The summary is dropped; everything after it is kept.
      await until(() => ((t) => t.includes("Tickets and information") || t.includes("Buy tickets"))(tokens(panel())), 6000);
      await sleep(300);
      const all = tokens(panel());
      const calendar = all.indexOf("Add to Calendar");
      const buy = all.indexOf("Buy tickets");
      card.details = buy >= 0 && buy < calendar ? all.slice(buy, calendar) : all.slice(calendar + 1);
    }
    cards.push(card);
    backButton()?.click();
    await until(() => rows().length >= count, 8000);
    await sleep(500);
  }
  return { app: "google", page: location.pathname.split("/@")[0], cards };
})();
