// T7 checks the uploaded structure. Values (including binding names and
// descriptions) can contain words like "schedule" without scheduling work.
export function scheduleFields(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const field = key.replace(/[-_]/g, "");
    return /^(?:cron(?:s|triggers?|schedules?)?|triggers?|schedules?|scheduled)$/i.test(
      field,
    )
      ? [key]
      : scheduleFields(child);
  });
}
