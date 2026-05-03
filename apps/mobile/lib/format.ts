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
