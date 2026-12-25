/** "2026-10-31 14:05 UTC" from epoch ms. */
export const fmtTime = (ms: number | null | undefined): string =>
  ms == null
    ? "never"
    : `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** "1,284" integer grouping. */
export const fmtInt = (n: number): string =>
  Math.round(n).toLocaleString("en-US");

/** Split byte value + unit for KPI cards ("4.2", "GB" or "880", "MB"). */
export function fmtBytesParts(bytes: number): { value: string; unit: string } {
  const b = Math.max(0, bytes);
  if (b >= 1_000_000_000) {
    const v = b / 1_000_000_000;
    return {
      value:
        v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, ""),
      unit: "GB",
    };
  }
  if (b >= 1_000_000) {
    const v = b / 1_000_000;
    return {
      value: v >= 10 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, ""),
      unit: "MB",
    };
  }
  if (b >= 1_000) {
    return { value: String(Math.round(b / 1_000)), unit: "KB" };
  }
  return { value: String(Math.round(b)), unit: "B" };
}

/** "4.2 GB", "880 MB", "96 MB", "0 B". */
export function fmtBytes(bytes: number): string {
  const { value, unit } = fmtBytesParts(bytes);
  return `${value} ${unit}`;
}

/** Split relative age for KPI cards ("12", "min ago"; "2", "h ago"; "3", "d ago"). */
export function fmtRelParts(
  ms: number | null | undefined,
  now: number = Date.now(),
): { value: string; unit: string } | null {
  if (ms == null) return null;
  const d = Math.max(0, now - ms);
  if (d < 60_000) return { value: "Just now", unit: "" };
  if (d < 3_600_000)
    return { value: String(Math.round(d / 60_000)), unit: "min ago" };
  if (d < 86_400_000)
    return { value: String(Math.round(d / 3_600_000)), unit: "h ago" };
  return { value: String(Math.round(d / 86_400_000)), unit: "d ago" };
}

/** "12 min ago", "2 h ago", "3 d ago", "Just now". */
export function fmtRelShort(
  ms: number | null | undefined,
  now: number = Date.now(),
): string | null {
  const parts = fmtRelParts(ms, now);
  if (!parts) return null;
  return parts.unit ? `${parts.value} ${parts.unit}` : parts.value;
}

/** Split vector count ("18.4", "k vectors" or "420", "vectors"). */
export function fmtVectorsParts(n: number): { value: string; unit: string } {
  if (n >= 1_000) {
    return {
      value: (n / 1_000).toFixed(1).replace(/\.0$/, ""),
      unit: "k vectors",
    };
  }
  return { value: fmtInt(n), unit: "vectors" };
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "2 Mar 2027" (UTC). */
export function fmtDayYear(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "13:41" (UTC). */
export function fmtClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** "26 Dec 14:00" (UTC). */
export function fmtDayMonthClock(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${fmtClock(ms)}`;
}
