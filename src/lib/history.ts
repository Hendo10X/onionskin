import type { SavedFile, Snapshot } from "./api";
import { isRhino } from "./format";

/** Copies Onionskin itself wrote. They land in the project, but aren't the user's work. */
export const isRestored = (path: string) => / \(restored .+\)/.test(path);

/** Did someone's own work change here, rather than only a restored copy appearing? */
export const hasWork = (s: Snapshot) => s.changes.some((c) => !isRestored(c.path));

export type Row = { type: "state"; s: Snapshot } | { type: "autosaves"; key: string; list: Snapshot[] };

/** Autosaves fold together between versions, except the newest: those stay in view down to the latest real change. */
export function fold(list: Snapshot[]): Row[] {
  const versionAt = list.findIndex((s) => s.kind === "version");
  const newest = versionAt < 0 ? list : list.slice(0, versionAt);
  const inView = Math.max(newest.findIndex(hasWork), 0) + 1;
  const rows: Row[] = [];
  list.forEach((s, i) => {
    const last = rows.at(-1);
    if (s.kind === "version" || i < Math.min(inView, newest.length)) rows.push({ type: "state", s });
    else if (last?.type === "autosaves") last.list.push(s);
    else rows.push({ type: "autosaves", key: s.id, list: [s] });
  });
  return rows;
}

/** The file someone most likely came for: their own, edited here, and possible to show in 3D. */
export function mainFile(s: Snapshot): SavedFile | undefined {
  const changes = new Map(s.changes.map((c) => [c.path, c.change]));
  const score = (f: SavedFile) => (isRestored(f.path) ? 0 : 8) + (changes.has(f.path) ? 4 : 0) + (isRhino(f.path) ? 2 : 0) + (changes.get(f.path) === "changed" ? 1 : 0);
  return s.files.reduce<SavedFile | undefined>((best, f) => (!best || score(f) > score(best) ? f : best), undefined);
}

/** The newest state where this file was edited, or failing that, where any file was. */
export function latestEdit(list: Snapshot[], path: string): Snapshot | undefined {
  const edited = (s: Snapshot, p?: string) => s.changes.some((c) => c.change === "changed" && (p ? c.path === p : !isRestored(c.path)));
  return list.find((s) => edited(s, path)) ?? list.find((s) => edited(s));
}
