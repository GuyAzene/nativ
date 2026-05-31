// Asia/Jerusalem-aware time formatters used by the trip planner.

export function formatDuration(seconds: number): string {
  if (seconds < 60) return '<1 min';
  const totalMinutes = Math.round(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

const TIME_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatTime(iso: string): string {
  return TIME_FORMATTER.format(new Date(iso));
}

export function formatTimeRange(startIso: string, endIso: string): string {
  return `${formatTime(startIso)} → ${formatTime(endIso)}`;
}

// Compact label for a user-picked depart time. "Today HH:MM",
// "Tomorrow HH:MM", or "Mon 14 May, HH:MM" otherwise.
const DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function formatPickedDateTime(d: Date): string {
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const time = TIME_FORMATTER.format(d);
  if (isSameDay(d, now)) return `Today ${time}`;
  if (isSameDay(d, tomorrow)) return `Tomorrow ${time}`;
  return `${DATE_FORMATTER.format(d)}, ${time}`;
}

// Realtime delay (live time minus scheduled), in minutes. Positive =
// late, negative = early, 0 = on time. Null if either side is missing.
export function delayMinutes(
  scheduledIso?: string,
  liveIso?: string,
): number | null {
  if (!scheduledIso || !liveIso) return null;
  const d = Math.round(
    (new Date(liveIso).getTime() - new Date(scheduledIso).getTime()) / 60000,
  );
  return Number.isFinite(d) ? d : null;
}

// Short rider-facing label for a delay. "On time", "5 min late",
// "2 min early". Returns null when there's nothing to say, OR when the
// delta is implausibly large (> 180 min): that's almost always a stale
// RT / schedule-reference artifact, not a real 3h+ delay, so callers
// fall back to a plain "Live" indicator instead of a nonsense number.
export function formatDelay(minutes: number | null): string | null {
  if (minutes == null || Math.abs(minutes) > 180) return null;
  if (minutes === 0) return 'On time';
  if (minutes > 0) return `${minutes} min late`;
  return `${-minutes} min early`;
}
