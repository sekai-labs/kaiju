import { describe, expect, it } from "vitest";
import { applyJsonPatch } from "../src/json-patch.js";

describe("applyJsonPatch", () => {
  it("adds, replaces and removes nested values", () => {
    const document = { name: "plan", groups: [{ id: "a", vus: 1 }], tags: ["x"] };
    const patched = applyJsonPatch(document, [
      { op: "replace", path: "/groups/0/vus", value: 25 },
      { op: "add", path: "/groups/0/name", value: "Browse" },
      { op: "add", path: "/tags/1", value: "y" },
      { op: "remove", path: "/name" },
    ]);
    expect(patched).toEqual({ groups: [{ id: "a", vus: 25, name: "Browse" }], tags: ["x", "y"] });
    expect(document.groups[0].vus).toBe(1);
  });

  it("appends with the '-' pointer and escapes ~ and /", () => {
    const patched = applyJsonPatch(
      { "a/b": { "~key": 1 }, items: [1] },
      [
        { op: "add", path: "/items/-", value: 2 },
        { op: "replace", path: "/a~1b/~0key", value: 9 },
      ],
    );
    expect(patched).toEqual({ "a/b": { "~key": 9 }, items: [1, 2] });
  });

  it("fails a test operation without mutating the document", () => {
    const document = { status: "queued" };
    expect(() => applyJsonPatch(document, [{ op: "test", path: "/status", value: "running" }])).toThrow(/test/i);
    expect(document.status).toBe("queued");
  });

  it("rejects pointers that traverse missing paths or out-of-range indexes", () => {
    expect(() => applyJsonPatch({ a: [] }, [{ op: "replace", path: "/a/3", value: 1 }])).toThrow();
    expect(() => applyJsonPatch({}, [{ op: "remove", path: "/missing" }])).toThrow();
    expect(() => applyJsonPatch({}, [{ op: "add", path: "no-slash", value: 1 }])).toThrow();
  });
});
