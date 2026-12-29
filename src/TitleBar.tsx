import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState, type ReactNode } from "react";
import { cx, Mark } from "./ui";

const app = getCurrentWindow();
const line = { fill: "none", stroke: "currentColor", strokeWidth: 1 };

export function TitleBar({ title, children }: { title: string; children?: ReactNode }) {
  const [max, setMax] = useState(false);
  useEffect(() => {
    // Snapping and keyboard shortcuts change this too, so ask the window each time.
    const check = () => void app.isMaximized().then(setMax);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);
  useEffect(() => void app.setTitle(title === "Onionskin" ? title : `${title} - Onionskin`), [title]);
  const button = "grid h-full w-[46px] place-items-center text-quiet hover:bg-active hover:text-text";
  return (
    <header data-tauri-drag-region className="flex h-9 shrink-0 items-center border-b bg-frame">
      <div data-tauri-drag-region className="flex h-full min-w-0 flex-1 items-center gap-2.5 pl-3.5">
        <span className="pointer-events-none flex items-center gap-2.5 font-semibold">
          <Mark /> Onionskin
        </span>
      </div>
      {children}
      <button type="button" aria-label="Minimize" className={button} onClick={() => void app.minimize()}>
        <svg width="10" height="10" {...line}><path d="M0 5.5h10" /></svg>
      </button>
      <button type="button" aria-label={max ? "Restore window" : "Maximize"} className={button} onClick={() => void app.toggleMaximize()}>
        <svg width="10" height="10" {...line}>{max ? <path d="M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" /> : <path d="M.5.5h9v9h-9z" />}</svg>
      </button>
      <button type="button" aria-label="Close" className={cx(button, "hover:!bg-[#c42b1c] hover:!text-white")} onClick={() => void app.close()}>
        <svg width="10" height="10" {...line}><path d="M.5.5l9 9M9.5.5l-9 9" /></svg>
      </button>
    </header>
  );
}
