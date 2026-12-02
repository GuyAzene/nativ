// POST /plan, start to finish. Each step is a function in this folder; this
// file is the order they run in. docs/ROUTING.md explains the why.
//
//   1. ask OTP                      otp.ts, itinerary.ts
//   2. group itineraries into cards cards.ts
//   3. add candidates OTP pruned    candidates/bundles.ts, then candidates/direct.ts
//   4. cost every card              cost.ts
//   5. merge                        merge.ts
//   6. remove what isn't worth it   rules.ts
//   7. rank and cut                 rank.ts
//   8. add parallel lines           parallel-lines.ts
//   9. answer                       response.ts

import { otpPlan } from "../otp";
import type { Trace } from "../trace";
import { groupIntoCards, keepEarnedTransfers } from "./cards";
import { addBundles } from "./candidates/bundles";
import { addDirectRides } from "./candidates/direct";
import { loadHeadways, newContext } from "./context";
import { generalizedCost } from "./cost";
import { addStopAndRouteInfo, changesToSameLine, fromOtp, walkOverGraphGaps } from "./itinerary";
import { mergeLastRides, oneBadgePerLabel, oneCardPerFirstLine } from "./merge";
import { addParallelLines, removeRepeatedParallels } from "./parallel-lines";
import { byCost, oneCardPerChain, rank } from "./rank";
import { buildResponse, type PlanResponse } from "./response";
import { applyRules } from "./rules";
import type { Coord } from "./types";

// The app shows at most this many cards.
export const MAX_CARDS = 6;
// Ranked cards kept before parallel lines are added. Adding lines can make
// two cards look the same (then one goes), so keep a few spare.
const SPARE_CARDS = 4;

export type PlanRequest = { from: Coord; to: Coord; time?: string; arriveBy?: boolean };

export async function planTrip(req: PlanRequest, trace: Trace): Promise<PlanResponse> {
  const ctx = newContext(req.from, req.to, req.time ? new Date(req.time) : new Date());

  // 1. OTP's itineraries, completed with our stop names and stations.
  const otp = await trace.step("otp", () => otpPlan({ from: req.from, to: req.to, time: new Date(ctx.queryMs), arriveBy: req.arriveBy }));
  ctx.itineraries = fromOtp(otp);
  await trace.optional("stop_info", () => addStopAndRouteInfo(ctx.itineraries), undefined);
  for (const it of ctx.itineraries) walkOverGraphGaps(it, ctx.queryMs);
  const sane = ctx.itineraries.filter((it) => !changesToSameLine(it));
  if (sane.length > 0) ctx.itineraries = sane;

  // 2. Cards, only those that earn their transfers.
  const otpCards = keepEarnedTransfers(groupIntoCards(ctx.itineraries), ctx.itineraries);

  // 3. Candidates OTP pruned: bundles, the headways of every line so far
  // (the cost needs them), then direct rides. A direct ride's own line gets
  // a headway only if it was already among them; otherwise the default.
  const firstNew = ctx.itineraries.length;
  const bundles = await trace.optional("bundles", () => addBundles(ctx, otpCards, trace), { cards: [], routeIds: [] });
  await trace.optional("headways", () => loadHeadways(ctx, ctx.itineraries, bundles.routeIds), undefined);
  const directs = await trace.optional("direct", () => addDirectRides(ctx, otpCards, bundles.cards), []);
  await trace.optional("stop_info_added", () => addStopAndRouteInfo(ctx.itineraries.slice(firstNew)), undefined);
  let cards = [...otpCards, ...bundles.cards, ...directs];

  // 4. Cost.
  for (const c of cards) c.gc = generalizedCost(c, ctx);

  // 5. Merge.
  cards = mergeLastRides(cards, ctx);
  oneCardPerFirstLine(cards, ctx);

  // 6. Remove.
  const ruled = applyRules(cards, ctx);
  cards = ruled.kept;
  oneBadgePerLabel(cards);

  // 7. Rank, one card per visible chain.
  cards = rank(oneCardPerChain(byCost(cards)), ctx).slice(0, MAX_CARDS + SPARE_CARDS);

  // 8. Parallel lines, then the final cut.
  await trace.optional("parallel_lines", () => addParallelLines(cards, ctx), undefined);
  removeRepeatedParallels(cards);
  cards = oneCardPerChain(cards).slice(0, MAX_CARDS);

  const counts = new Map<string, number>();
  for (const r of ruled.removed) counts.set(r.rule, (counts.get(r.rule) ?? 0) + 1);
  trace.set("otp_itineraries", otp.length);
  trace.set("otp_cards", otpCards.length);
  trace.set("bundle_cards", bundles.cards.length);
  trace.set("direct_cards", directs.length);
  trace.set("removed", [...counts].map(([rule, n]) => `${rule}:${n}`).join(","));
  trace.set("restored", ruled.restored);
  trace.set("cards", cards.length);

  // 9. Answer.
  return trace.step("response", () => buildResponse(cards, ctx, trace));
}
