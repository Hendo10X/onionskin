import type { Settings } from "./api";

export type Theme = Settings["theme"];

/** Colors are in styles.css. The window's first background is in src-tauri/src/main.rs. */
export const THEMES: [Theme, string][] = [["dark", "Dark"], ["light", "Light"], ["monokai", "Monokai"], ["solarized", "Solarized"]];

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
}

export const isLight = () => document.documentElement.dataset.theme === "light";

/** A theme color as the page has it now, for things drawn on a canvas. */
export const themeColor = (name: "frame" | "ground" | "text" | "quiet") => getComputedStyle(document.documentElement).getPropertyValue(`--color-${name}`).trim();
