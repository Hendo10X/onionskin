import { expect, test } from "vitest";
import type { FileChange, Snapshot } from "../src/lib/api";
import { fold, hasWork, latestEdit, mainFile } from "../src/lib/history";

const copy = "My project/House (restored 29 Dec 10.12).3dm";
const house = "My project/House.3dm";
const state = (id: string, kind: Snapshot["kind"], changes: FileChange[], paths = [house, "Steps/House 1.3dm"]): Snapshot => ({
  id, kind, note: null, createdAt: 0, comparedWith: null, changes, files: paths.map((path) => ({ path, hash: path, size: 1 })),
});
const edit: FileChange[] = [{ path: house, change: "changed" }];
const list = [
  state("copy", "autosave", [{ path: copy, change: "added" }], [copy, house, "Steps/House 1.3dm"]),
  state("roof", "autosave", edit),
  state("stair", "autosave", edit),
  state("same", "version", []),
  state("older", "autosave", edit),
  state("start", "version", [{ path: house, change: "added" }, { path: "Steps/House 1.3dm", change: "added" }]),
];
const shape = (l: Snapshot[]) => fold(l).map((r) => (r.type === "state" ? r.s.id : r.list.map((s) => s.id)));

test("the latest real change is never folded away", () => {
  expect(shape(list)).toEqual(["copy", "roof", ["stair"], "same", ["older"], "start"]);
  expect(shape(list.slice(1))).toEqual(["roof", ["stair"], "same", ["older"], "start"]);
  expect(shape(list.slice(3))).toEqual(["same", ["older"], "start"]);
  expect(shape([list[0], list[3]])).toEqual(["copy", "same"]);
  expect(shape([list[1], list[2]])).toEqual(["roof", ["stair"]]);
  expect(shape([])).toEqual([]);
});
test("restored copies are passed over", () => {
  expect(list.find(hasWork)?.id).toBe("roof");
  expect(mainFile(list[0])?.path).toBe(house);
  expect(mainFile(state("x", "autosave", [], [copy]))?.path).toBe(copy);
});
test("an unchanged file points to its latest edit, or to any edit", () => {
  expect(latestEdit(list, house)?.id).toBe("roof");
  expect(latestEdit(list, "Steps/House 1.3dm")?.id).toBe("roof");
  expect(latestEdit(list.slice(5), house)).toBeUndefined();
});
