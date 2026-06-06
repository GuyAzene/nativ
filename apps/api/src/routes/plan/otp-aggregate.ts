// Purpose-built aggregator for the OTP path. The MOTIS aggregator
// (aggregate.ts) groups by a parent-station sequence that ignores the line,
// so it OVER-merges genuinely different trips (90->347 and 90->39 folded into
// one card) — wrong for what we want. A single stop-vs-parent granularity
// can't fix it either: boarding wants STATION-level union (24/25/125 from the
// same origin area are one choice), while alighting wants STOP-level split
// (347 and 39 are different trips because they end at different stops; 34/39
// union because they end at the SAME stop).
//
// So the card key is ASYMMETRIC, per transit leg:
//   board key  = parent_station   (union parallel lines / co-located poles)
//   alight key = stop_id          (keep distinct destinations as distinct cards)
//
// Within a card, each leg-slot unions the route_short_names of the itineraries
// that share that key (the parallel lines). Cards are ordered by OTP's own
// generalized-cost rank (the earliest index OTP returned for the group), so we
// respect the engine's tuned ranking instead of re-sorting.

import type { EnrichedItinerary, EnrichedLeg } from "./aggregate";

const isWalk = (m: string) => m.toUpperCase() === "WALK";

export type OtpLineInfo = {
  route_short_name: string;
  route_id?: string;
  route_type?: number;
  agency_id?: string;
  headsign?: string;
  // "enriched" = added by the Postgres parallel-line pass (a line OTP's Pareto
  // search pruned on this segment), not returned by OTP itself.
  source?: "enriched";
};

export type OtpCardSlot = {
  mode: string;
  from_stop_id?: string;
  to_stop_id?: string;
  // parent_station of the slot's board / alight stop (COALESCE'd to stop_id
  // upstream). Needed for Postgres parallel-line enrichment (findEnrichmentLines
  // keys on the boarding/alighting parent of the segment).
  from_parent?: string;
  to_parent?: string;
  from_name: string;
  to_name: string;
  lines: OtpLineInfo[];
};

export type OtpCard = {
  group_key: string;
  mode_pattern: string;
  transfers: number;
  duration_seconds: number;
  start_time: string;
  end_time: string;
  representative_idx: number;
  transit_slots: OtpCardSlot[];
  variant_idxs: number[];
  // Generalized cost used for ranking (set by aggregateOtp; bundle cards set
  // their own). Lower = better.
  gc?: number;
  // Corridor-bundle cards (recovered from Postgres, not from an OTP itinerary):
  // a frequent parallel-line bundle the engine Pareto-pruned. They have no
  // representative itinerary (representative_idx = -1).
  is_bundle?: boolean;
  transfer_stop?: string;
  combined_headway_sec?: number;
};

export const OTP_MAX_CARDS = 6;

const transitLegs = (it: EnrichedItinerary): EnrichedLeg[] =>
  it.legs.filter((l) => !isWalk(l.mode));

// Per-leg key: board by parent_station, alight by stop_id (the asymmetric rule).
function legKey(l: EnrichedLeg): string {
  const board = l.from.parent_station ?? l.from.stop_id ?? `${l.from.lat},${l.from.lon}`;
  const alight = l.to.stop_id ?? l.to.parent_station ?? `${l.to.lat},${l.to.lon}`;
  return `${l.mode.toUpperCase()}:${board}>${alight}`;
}

function cardKey(it: EnrichedItinerary): string | null {
  const legs = transitLegs(it);
  if (legs.length === 0) return null; // walk-only
  return legs.map(legKey).join("|");
}

function lineOf(l: EnrichedLeg): OtpLineInfo {
  return {
    route_short_name: l.route_short_name ?? "",
    route_id: l.route_id,
    route_type: l.route_type,
    agency_id: l.agency_id,
    headsign: l.headsign,
  };
}

export function aggregateOtp(itineraries: EnrichedItinerary[]): OtpCard[] {
  // Group itinerary indexes by card key (preserving OTP's returned order).
  const groups = new Map<string, number[]>();
  const walk: number[] = [];
  itineraries.forEach((it, idx) => {
    const k = cardKey(it);
    if (k == null) {
      walk.push(idx);
      return;
    }
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(idx);
  });

  const cards: OtpCard[] = [];
  for (const [key, idxs] of groups) {
    // Representative = SOONEST-departing in the group (a bus leaving in 16 min
    // beats one in 44 min even if marginally slower), tie-broken by duration.
    // Picking min-duration before made the card advertise a much later trip.
    const rep = idxs.reduce((a, b) => {
      const sa = new Date(itineraries[a].start_time).getTime();
      const sb = new Date(itineraries[b].start_time).getTime();
      if (sb !== sa) return sb < sa ? b : a;
      return itineraries[b].duration_seconds < itineraries[a].duration_seconds
        ? b
        : a;
    });
    const repIt = itineraries[rep];
    const repLegs = transitLegs(repIt);

    // One slot per transit leg of the representative; union lines across the
    // group's itineraries at the matching leg (same board/alight => parallel).
    const slots: OtpCardSlot[] = repLegs.map((legRep, i) => {
      const seen = new Map<string, OtpLineInfo>();
      for (const idx of idxs) {
        const l = transitLegs(itineraries[idx])[i];
        if (!l) continue;
        const li = lineOf(l);
        const dedupe = `${li.route_short_name}|${li.route_id ?? ""}`;
        if (!seen.has(dedupe)) seen.set(dedupe, li);
      }
      return {
        mode: legRep.mode.toUpperCase(),
        from_stop_id: legRep.from.stop_id,
        to_stop_id: legRep.to.stop_id,
        from_parent: legRep.from.parent_station ?? legRep.from.stop_id,
        to_parent: legRep.to.parent_station ?? legRep.to.stop_id,
        from_name: legRep.from.name,
        to_name: legRep.to.name,
        lines: [...seen.values()],
      };
    });

    cards.push({
      group_key: key,
      mode_pattern: repLegs.map((l) => l.mode.toUpperCase()).join("-"),
      transfers: Math.max(0, repLegs.length - 1),
      duration_seconds: repIt.duration_seconds,
      start_time: repIt.start_time,
      end_time: repIt.end_time,
      representative_idx: rep,
      transit_slots: slots,
      variant_idxs: idxs,
    });
  }

  // Walk-only itineraries → their own cards (one per itinerary).
  for (const idx of walk) {
    const it = itineraries[idx];
    cards.push({
      group_key: `WALK:${idx}`,
      mode_pattern: "WALK",
      transfers: 0,
      duration_seconds: it.duration_seconds,
      start_time: it.start_time,
      end_time: it.end_time,
      representative_idx: idx,
      transit_slots: [],
      variant_idxs: [idx],
    });
  }

  // ── Rank, prune dominated, cap (research-backed) ──────────────────────
  // Rank by a generalized-cost blend where fewer-transfers is a FIRST-CLASS
  // objective (Citymapper SIMPLE / route-choice lit), walk weighted 1.75x
  // (Wardman 2026), wait 1.0x; drop cards another beats on every axis (Pareto
  // dominance); cap to a Moovit-sized handful (TNT diversity filter ~5-7).
  const W_WALK = 1.75, W_WAIT = 1.0, TRANSFER_PENALTY = 300;
  const metric = (c: OtpCard) => {
    const it = itineraries[c.representative_idx];
    let inVeh = 0, walk = 0;
    for (const l of it.legs) {
      if (isWalk(l.mode)) walk += l.duration_seconds;
      else inVeh += l.duration_seconds;
    }
    const total =
      (new Date(it.end_time).getTime() - new Date(it.start_time).getTime()) / 1000;
    const wait = Math.max(0, total - inVeh - walk);
    return {
      gc: inVeh + W_WALK * walk + W_WAIT * wait + TRANSFER_PENALTY * c.transfers,
      arrival: new Date(it.end_time).getTime(),
      transfers: c.transfers,
      walk,
    };
  };
  const m = new Map(cards.map((c) => [c, metric(c)] as const));

  // Transfer-tier gate. Distinct boardings to the destination are genuinely
  // different rider choices (Spiess-Florian) and must NOT dominance-drop each
  // other just for arriving a bit later — that killed 24/25/125/126->347 and
  // 608->347. But fewer transfers IS first-class, so we keep every card at the
  // minimum transfer count and only spill into the next tier when there aren't
  // enough options. This drops multi-transfer junk (90->501->33) when clean
  // 1-transfer options exist, while keeping all the 1-transfer boardings.
  const transit = cards.filter((c) => c.mode_pattern !== "WALK");
  const walkCards = cards.filter((c) => c.mode_pattern === "WALK");
  let pool: OtpCard[];
  if (transit.length === 0) {
    pool = walkCards;
  } else {
    const minX = Math.min(...transit.map((c) => c.transfers));
    // Keep the WHOLE minimum-transfer tier (Spiess-Florian boarding diversity:
    // 24/25/125/126 boardings are distinct rider choices, not dominated by each
    // other for arriving a bit later). Then admit a DEEPER-transfer card only if it
    // EARNS its extra transfer by arriving meaningfully earlier than every simpler
    // option already kept (>= EARN_MS sooner). This is what surfaces an intercity
    // TRAIN (bus->rail->bus, 2-3 transfers, but ~25+ min faster than any 1-transfer
    // bus) WITHOUT flooding the list with slow multi-transfer junk that arrives no
    // earlier than the simple options. The old gate cut every deeper tier whenever
    // the min tier had >=3 cards, so fast trains were dropped purely because a few
    // slow 1-transfer buses existed.
    const EARN_MS = 5 * 60 * 1000; // a deeper card must beat the best simpler arrival by >=5 min
    pool = transit.filter((c) => c.transfers === minX);
    for (const c of transit
      .filter((c) => c.transfers > minX)
      .sort((a, b) => a.transfers - b.transfers)) {
      const simpler = pool.filter((p) => p.transfers < c.transfers);
      const bestSimpler = simpler.length
        ? Math.min(...simpler.map((p) => m.get(p)!.arrival))
        : Infinity;
      const bestSimplerGc = simpler.length
        ? Math.min(...simpler.map((p) => m.get(p)!.gc))
        : Infinity;
      // Admit a deeper-transfer card when it EITHER arrives meaningfully earlier
      // (>=5 min) OR is no worse by generalized cost than the best simpler option.
      // The gc test is what surfaces a comfortable multi-transfer TRAIN that arrives
      // a bit later than a 1-transfer express bus but walks far less (TLV->Jerusalem
      // 56->rail->25 arrives 13 min after 3->480 but has a 7-min walk vs the bus's
      // 25-min walk — clearly better by gc). Arrival-only dropped it; multi-transfer
      // JUNK still can't get in because the escalating-ish transfer term keeps its gc
      // above the simple option.
      if (
        m.get(c)!.arrival <= bestSimpler - EARN_MS ||
        m.get(c)!.gc <= bestSimplerGc
      )
        pool.push(c);
    }
    if (pool.length < 3) {
      const have = new Set(pool);
      pool = pool.concat(
        transit.filter((c) => !have.has(c) && c.transfers === minX + 1),
      );
    }
    pool = pool.concat(walkCards); // walk fallback ranks by gc below
  }
  for (const c of pool) c.gc = m.get(c)!.gc;
  pool.sort((a, b) => a.gc! - b.gc!);
  // NOTE: no cap here — the caller merges corridor-bundle cards, then caps to
  // OTP_MAX_CARDS over the unified set.
  return pool;
}
