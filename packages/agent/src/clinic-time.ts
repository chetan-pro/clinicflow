const whenFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });

/** A start time in words, as the clinic says it. */
export function clinicWhen(start: string): { date: string; time: string } {
  const at = new Date(start);
  return {
    date: whenFormat.format(at).replace(",", ""),
    time: timeFormat.format(at).replace(/\s/g, " "), // some versions put a special space before AM
  };
}

/** The date at the clinic, which can be a day ahead of the server's. */
export function clinicDate(now: Date, daysLater = 0): string {
  const CLINIC_OFFSET_MINUTES = 330; // +05:30, with no summer time
  return new Date(now.getTime() + CLINIC_OFFSET_MINUTES * 60_000 + daysLater * 86_400_000).toISOString().slice(0, 10);
}
