import { Dialog as RDialog, Switch as RSwitch } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export function Button({ kind = "normal", className, ...p }: ComponentProps<"button"> & { kind?: "normal" | "primary" | "danger" | "ghost" }) {
  return (
    <button
      type="button"
      {...p}
      className={cx(
        "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control px-3 disabled:opacity-45",
        kind === "primary" && "bg-accent font-semibold text-ink enabled:hover:bg-accent-hover",
        kind === "normal" && "border border-control bg-fill enabled:hover:bg-fill-hover",
        kind === "danger" && "border border-control bg-fill text-danger enabled:hover:bg-fill-hover",
        kind === "ghost" && "text-quiet enabled:hover:bg-active enabled:hover:text-text",
        className,
      )}
    />
  );
}

export const field = "rounded-control border border-control bg-raised px-2.5 text-text placeholder:text-quiet focus:border-accent focus:outline-none";

export function Input({ className, ...p }: ComponentProps<"input">) {
  return <input {...p} className={cx(field, "h-7", className)} />;
}

export function Select({ className, ...p }: ComponentProps<"select">) {
  return <select {...p} className={cx(field, "h-7 min-w-0 truncate pr-1", className)} />;
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <RSwitch.Root checked={checked} onCheckedChange={onChange} aria-label={label} className="h-5 w-[34px] shrink-0 rounded-full bg-fill-hover p-[3px] data-[state=checked]:bg-accent">
      <RSwitch.Thumb className="block size-[14px] rounded-full bg-text transition-transform duration-100 data-[state=checked]:translate-x-[14px] data-[state=checked]:bg-ink" />
    </RSwitch.Root>
  );
}

export function Dialog({ title, children, actions, onClose, width = 420 }: { title: string; children: ReactNode; actions: ReactNode; onClose: () => void; width?: number }) {
  return (
    <RDialog.Root open onOpenChange={(o) => !o && onClose()}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-50 bg-[#000000a0]" />
        <RDialog.Content
          aria-describedby={undefined}
          style={{ width }}
          className="fixed left-1/2 top-[16vh] z-50 flex max-h-[70vh] max-w-[calc(100vw-32px)] -translate-x-1/2 flex-col rounded-float border border-control bg-raised outline-none"
        >
          <RDialog.Title className="px-5 pt-4 text-title font-semibold">{title}</RDialog.Title>
          <div className="min-h-0 overflow-y-auto px-5 pb-1 pt-2 text-quiet">{children}</div>
          <div className="flex justify-end gap-2 p-5 pt-4">{actions}</div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

export function Notice({ tone = "warn", children, action }: { tone?: "warn" | "danger"; children: ReactNode; action?: ReactNode }) {
  return (
    <div role="alert" className="flex items-center gap-3 border-b bg-raised px-4 py-2">
      <span className={cx("h-4 w-[3px] shrink-0 rounded-full", tone === "warn" ? "bg-warn" : "bg-danger")} />
      <p className="min-w-0 flex-1">{children}</p>
      {action}
    </div>
  );
}

export function Loading({ text, part }: { text: string; part?: number }) {
  return (
    <div role="status" className="flex h-full flex-col items-center justify-center gap-4 text-quiet">
      <span className="sheets" />
      <span>{text}</span>
      {part !== undefined && (
        <span className="h-[3px] w-40 overflow-hidden rounded-full bg-fill">
          <span className="block h-full bg-accent" style={{ width: `${Math.round(part * 100)}%` }} />
        </span>
      )}
    </div>
  );
}

const PATHS = {
  check: "M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8M5.4 8.2l1.8 1.8 3.4-3.8",
  alert: "M8 2 14.4 13.5H1.6zM8 6.5v3M8 11.6h.01",
  plus: "M8 3v10M3 8h10",
  gear: "M8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M12.4 3.6l-1.2 1.2M4.8 11.2l-1.2 1.2",
  right: "M6 3.5 10.5 8 6 12.5",
  left: "M10 3.5 5.5 8l4.5 4.5",
  layers: "M8 2 14 5.2 8 8.4 2 5.2zM2.4 8.4 8 11.4l5.6-3M2.4 11 8 14l5.6-3",
  fit: "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10",
  picture: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5",
  trash: "M3 4.5h10M6.5 4.5v-2h3v2M4.2 4.5l.6 9h6.4l.6-9",
  dots: "M3.5 8h.01M8 8h.01M12.5 8h.01",
} as const;

export function Icon({ name, className }: { name: keyof typeof PATHS; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cx("size-4 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth={name === "dots" ? 2 : 1.3} strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The app's logo. Keep it in step with src-tauri/icons/icon.svg. */
export function Mark({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 1024 1024" width={size} height={size} aria-hidden>
      <rect width="1024" height="1024" rx="224" fill="#f0588f" />
      <path d="M512 192 789 352 512 512 235 352z" fill="#fff" />
      <path d="M235 352 512 512V832L235 672z" fill="#fde6ee" />
      <path d="M789 352 512 512V832L789 672z" fill="#f8c6d8" />
    </svg>
  );
}
