import { expect, test } from "vitest";
import type { CopyStatus, Project, Trouble } from "../src/lib/api";
import { protection, STALE } from "../src/lib/protection";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const house: Project = { id: "a", name: "House", path: "C:\\House", createdAt: 0, extensions: [], excluded: [], available: true, lastSavedAt: NOW - 2 * MIN };
const fine: Trouble = { damaged: null, lowDisk: null, locked: {}, failing: {} };
const copied: CopyStatus = { folder: "E:\\", finished: NOW - MIN, waitingSince: null, progress: null, error: null, errorCode: null };
const look = (p: Partial<Project> = {}, t: Partial<Trouble> = {}, c: Partial<CopyStatus> = {}) => protection([{ ...house, ...p }], { ...fine, ...t }, { ...copied, ...c }, NOW);

test("green only when recorded and copied", () => {
  expect(look()).toMatchObject({ tone: "good", recording: "Last save recorded 2 min ago.", copy: "Second copy up to date." });
});
test("amber without a copy, or with an old one", () => {
  expect(look({}, {}, { folder: null, finished: null })).toMatchObject({ tone: "warn", copy: "No second copy yet." });
  expect(look({}, {}, { waitingSince: NOW - STALE - 1, finished: NOW - 4 * 86_400_000 }).tone).toBe("warn");
  expect(look({}, {}, { errorCode: "copy_full", error: "full" }).tone).toBe("warn");
});
test("an unplugged drive is fine for three days", () => {
  const gone = { errorCode: "copy_missing", error: "gone" };
  expect(look({}, {}, { ...gone, waitingSince: NOW - MIN })).toMatchObject({ tone: "good", title: "Recorded here, still to be copied" });
  expect(look().title).toBe("Your work is protected");
  expect(look({}, {}, { ...gone, waitingSince: NOW - STALE - 1 }).tone).toBe("warn");
});
test("red whenever something isn't recorded, whatever the copy says", () => {
  for (const [p, t] of [[{ available: false }, {}], [{}, { lowDisk: "x" }], [{}, { locked: { a: ["f"] } }], [{}, { failing: { a: "x" } }]] as const) expect(look(p, t as Partial<Trouble>)).toMatchObject({ tone: "danger", stopped: true });
});
