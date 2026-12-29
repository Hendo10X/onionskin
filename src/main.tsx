import "@fontsource/instrument-sans/latin-400.css";
import "@fontsource/instrument-sans/latin-600.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { SaveWindow } from "./SaveWindow";
import "./styles.css";

// No browser menu in a desktop app, except where text can be edited.
window.addEventListener("contextmenu", (e) => !(e.target as HTMLElement).closest("input, textarea") && e.preventDefault());

// Reloading would interrupt whatever is loading and leave the page on a slower connection to the app.
window.addEventListener("keydown", (e) => {
  if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) e.preventDefault();
});

createRoot(document.getElementById("root")!).render(<StrictMode>{location.hash === "#save" ? <SaveWindow /> : <App />}</StrictMode>);
