import type { Status } from "../engine/types";

export type PaletteName = "standard" | "colorblind";

export const PALETTES: Record<PaletteName, Record<Status, string>> = {
  standard: { added: "#3fb968", deleted: "#ef5552", changed: "#e8a534", replaced: "#a47cf3", unchanged: "#8b8b8b" },
  // Okabe and Ito's set, chosen to stay apart in every common form of color blindness.
  colorblind: { added: "#56b4e9", deleted: "#d55e00", changed: "#f0e442", replaced: "#cc79a7", unchanged: "#8b8b8b" },
};

export const WORDS: Record<Status, string> = { added: "Added", deleted: "Deleted", changed: "Changed", replaced: "Replaced", unchanged: "Unchanged" };
export const STATUSES: Status[] = ["added", "deleted", "changed", "replaced", "unchanged"];
