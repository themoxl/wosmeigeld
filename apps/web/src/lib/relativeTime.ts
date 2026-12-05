// "vor 5 Minuten", "vor 2 Tagen" - fuer Zeitpunkte, bei denen die Naehe
// wichtiger ist als die Uhrzeit (zuletzt verbunden, Notiz erfasst). Ab einer
// Woche wird das Datum genannt; relative Angaben ueber Wochen hinweg sind
// schwerer zu lesen als ein Datum.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function formatRelativeTime(value: string | Date, now: Date = new Date()): string {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (Number.isNaN(time)) return typeof value === "string" ? value : "";
  const diff = now.getTime() - time;
  if (diff < 0) {
    return date.toLocaleDateString("de-DE");
  }
  if (diff < MINUTE) return "gerade eben";
  if (diff < HOUR) {
    const minutes = Math.floor(diff / MINUTE);
    return minutes === 1 ? "vor 1 Minute" : `vor ${minutes} Minuten`;
  }
  if (diff < DAY) {
    const hours = Math.floor(diff / HOUR);
    return hours === 1 ? "vor 1 Stunde" : `vor ${hours} Stunden`;
  }
  if (diff < 7 * DAY) {
    const days = Math.floor(diff / DAY);
    return days === 1 ? "gestern" : `vor ${days} Tagen`;
  }
  return date.toLocaleDateString("de-DE");
}
