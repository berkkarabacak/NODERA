import { describe, it, expect } from "vitest";
import { schedule, dayNumber } from "../../apps/web/lib/timeline";

describe("Roadmap", () => {
  it("counts nested leaves once and rolls up partial dates without shifting across time zones", () => {
    const root = {
      id: "root",
      parentId: null,
      startDate: null,
      dueDate: null,
      statusCategory: "todo",
    };
    const rows = schedule([
      root,
      { ...root, id: "group", parentId: "root" },
      {
        ...root,
        id: "task",
        parentId: "group",
        startDate: "2028-02-29",
        statusCategory: "done",
      },
      { ...root, id: "later", parentId: "group", dueDate: "2028-03-01" },
      { ...root, id: "draft", parentId: "root" },
    ]);
    expect(rows.get("root")).toEqual({
      start: dayNumber("2028-02-29"),
      end: dayNumber("2028-02-29") + 1,
      total: 3,
      done: 1,
    });
    expect(rows.get("group")?.total).toBe(2);
    expect(rows.get("draft")?.start).toBeNull();
  });
});
