import type { WorkItemDto } from "@nodera/contracts";

const DAY = 86400000;
export function dayNumber(value: string) {
  return Date.parse(value + "T00:00:00Z") / DAY;
}
export function dateLabel(value: number, year = false) {
  return new Date(value * DAY).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: year ? "2-digit" : undefined,
  });
}
interface Entry {
  start: number | null;
  end: number | null;
  total: number;
  done: number;
}
export function schedule(
  rows: Pick<
    WorkItemDto,
    "id" | "parentId" | "startDate" | "dueDate" | "statusCategory"
  >[],
) {
  const map = new Map<string, Entry>();
  for (const row of rows) {
    const start = row.startDate ?? row.dueDate;
    const end = row.dueDate ?? row.startDate;
    map.set(row.id, {
      start: start ? dayNumber(start) : null,
      end: end ? dayNumber(end) : null,
      total: 0,
      done: 0,
    });
  }
  // Children precede their parents in reversed tree order. Only leaves contribute to completion.
  for (const row of [...rows].reverse()) {
    const item = map.get(row.id)!;
    if (!item.total) {
      item.total = 1;
      item.done = Number(row.statusCategory === "done");
    }
    const parent = row.parentId && map.get(row.parentId);
    if (!parent) continue;
    parent.total += item.total;
    parent.done += item.done;
    if (item.start !== null)
      parent.start = Math.min(parent.start ?? Infinity, item.start);
    if (item.end !== null)
      parent.end = Math.max(parent.end ?? -Infinity, item.end);
  }
  return map;
}
