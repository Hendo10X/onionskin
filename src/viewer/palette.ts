import type { Status } from "../engine/types";
import { isLight } from "../lib/theme";

export type PaletteName = "standard" | "colorblind";

type Colors = Record<Status, string>;
export const PALETTES: Record<PaletteName, Colors> = {
  standard: { added: "#3fb968", deleted: "#ef5552", changed: "#e8a534", replaced: "#a47cf3", unchanged: "#8b8b8b" },
  // Okabe and Ito's set, chosen to stay apart in every common form of color blindness.
  colorblind: { added: "#56b4e9", deleted: "#d55e00", changed: "#f0e442", replaced: "#cc79a7", unchanged: "#8b8b8b" },
};
/** The same hues, dark enough to read as words on white. Too muddy for shapes. */
const WORDS_ON_LIGHT: Record<PaletteName, Colors> = {
  standard: { added: "#1a7f3c", deleted: "#c62f2c", changed: "#9a6200", replaced: "#7443cf", unchanged: "#6b6b6b" },
  colorblind: { added: "#0072b2", deleted: "#b34700", changed: "#7d7400", replaced: "#a3467a", unchanged: "#6b6b6b" },
};
export const wordColors = (name: PaletteName) => (isLight() ? WORDS_ON_LIGHT : PALETTES)[name];

export const WORDS: Record<Status, string> = { added: "Added", deleted: "Deleted", changed: "Changed", replaced: "Replaced", unchanged: "Unchanged" };
export const STATUSES: Status[] = ["added", "deleted", "changed", "replaced", "unchanged"];
