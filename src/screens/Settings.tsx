import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, messageOf, type CopyStatus, type Project, type Settings, type StorageUse } from "../lib/api";
import { ago, size } from "../lib/format";
import { THEMES } from "../lib/theme";
import { useSecondCopy } from "../Status";
import { Button, cx, Dialog, field, Select, Switch } from "../ui";

function Row({ title, hint, children }: { title: string; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-6 border-b py-2.5">
      <div className="min-w-0 flex-1">
        <p>{title}</p>
        {hint && <p className="mt-0.5 text-quiet">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

const NAMES: Record<string, string> = { Control: "Ctrl", Meta: "Super", " ": "Space" };

function Shortcut({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [listening, setListening] = useState(false);
  const key = (e: KeyboardEvent) => {
    if (!listening || e.key === "Tab") return;
    e.preventDefault();
    if (e.key === "Escape") return setListening(false);
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean);
    if (!mods.length) return;
    // The physical key, so Ctrl+Alt combinations that type a symbol still register.
    const main = /^(Key|Digit)/.test(e.code) ? e.code.replace(/^(Key|Digit)/, "") : (NAMES[e.key] ?? e.code);
    setListening(false);
    onChange([...mods, main].join("+"));
  };
  return (
    <button type="button" onClick={() => setListening(true)} onBlur={() => setListening(false)} onKeyDown={key} className={cx(field, "h-7 min-w-[130px] text-center", listening && "border-accent text-quiet")}>
      {listening ? "Press the keys" : value || "Off"}
    </button>
  );
}

function Themes({ value, onChange }: { value: Settings["theme"]; onChange: (t: Settings["theme"]) => void }) {
  return (
    <fieldset className="border-b py-3">
      <legend className="float-left mb-2.5 w-full">Color mode</legend>
      <div className="clear-both grid grid-cols-4 gap-3">
        {THEMES.map(([theme, name]) => (
          <label key={theme} className="block">
            <input type="radio" name="theme" className="peer sr-only" checked={value === theme} onChange={() => onChange(theme)} />
            <span data-theme={theme} aria-hidden className={cx("flex h-[68px] overflow-hidden rounded-control border border-control bg-ground", value === theme && "outline-2 outline-offset-2 outline-accent")}>
              <span className="w-1/4 border-r bg-frame" />
              <span className="flex flex-1 flex-col gap-1.5 p-2.5">
                <span className="h-1 w-4/5 rounded-full bg-text" />
                <span className="h-1 w-3/5 rounded-full bg-quiet" />
                <span className="mt-auto h-3.5 w-9 rounded-[3px] bg-accent" />
              </span>
            </span>
            <span className={cx("mt-2 block peer-focus-visible:underline", value === theme ? "font-semibold" : "text-quiet")}>{name}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

interface Props {
  settings: Settings;
  projects: Project[];
  copy: CopyStatus | null;
  onCopyChanged: () => void;
  onRecover: () => void;
  onSettings: (s: Settings) => void;
  onRemoved: () => void;
  onEditFiles: (p: Project) => void;
  onError: (m: string) => void;
}

export function SettingsScreen({ settings, projects, copy, onCopyChanged, onRecover, onSettings, onRemoved, onEditFiles, onError }: Props) {
  const [storage, setStorage] = useState<StorageUse | null>(null);
  const second = useSecondCopy(onCopyChanged, onError);
  const [removing, setRemoving] = useState<Project | null>(null);
  useEffect(() => void api.storage().then(setStorage, () => {}), [projects]);
  const set = (change: Partial<Settings>) => void api.setSettings({ ...settings, ...change }).then(onSettings, (e) => onError(messageOf(e)));
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[620px] px-8 pb-12 pt-8">
        <h1 className="mb-4 text-[20px] font-semibold tracking-[-0.01em]">Settings</h1>
        <Themes value={settings.theme} onChange={(theme) => set({ theme })} />
        <Row title="Start with Windows" hint="Runs quietly in the tray, so no save is missed.">
          <Switch label="Start with Windows" checked={settings.autostart} onChange={(autostart) => set({ autostart, autostartAsked: true })} />
        </Row>
        <Row title="Shortcut to save a version" hint={settings.shortcutError ? <span className="text-danger">{settings.shortcutError}</span> : "Opens a small note window over whatever you're working in."}>
          {settings.shortcut && <Button kind="ghost" onClick={() => set({ shortcut: "" })}>Turn off</Button>}
          <Shortcut value={settings.shortcut} onChange={(shortcut) => set({ shortcut })} />
        </Row>
        <Row title="Keep every autosave for" hint={`Then one a day for ${settings.dailyDays} days. Versions are never cleaned up.`}>
          <Select aria-label="Keep every autosave for" value={settings.keepDays} onChange={(e) => set({ keepDays: Number(e.target.value) })}>
            {[...new Set([3, 7, 14, 30, 90, settings.keepDays])].sort((a, b) => a - b).map((d) => <option key={d} value={d}>{d} days</option>)}
          </Select>
        </Row>
        <Row
          title="Keep a second copy"
          hint={
            copy?.folder ? (
              <>
                In <span className="select-text break-all">{copy.folder}</span>.{" "}
                {copy.error ? <span className="text-warn">{copy.error}</span> : copy.progress !== null ? `${Math.floor(copy.progress * 100)}% done.` : copy.finished ? `Last brought up to date ${ago(copy.finished)}.` : "Making the first copy."}
              </>
            ) : (
              "Saves your whole history to a USB drive or a cloud folder such as OneDrive, so a broken PC can't take it. It isn't password-protected, so anyone with the drive can open it."
            )
          }
        >
          {copy?.folder && <Button kind="ghost" onClick={second.turnOff}>Turn off</Button>}
          <Button onClick={second.pick} disabled={!copy}>{copy?.folder ? "Change" : "Choose a folder"}</Button>
        </Row>
        <Row title="Recover from a second copy" hint="Brings back projects from another PC, or from this one before something went wrong.">
          <Button onClick={onRecover}>Recover</Button>
        </Row>
        <Row title="Compare colors" hint="The second set stays distinct with color blindness.">
          <Select aria-label="Compare colors" value={settings.palette} onChange={(e) => set({ palette: e.target.value as Settings["palette"] })}>
            <option value="standard">Green, red, amber, purple</option>
            <option value="colorblind">Colorblind-safe</option>
          </Select>
        </Row>
        <Row
          title="Storage used"
          hint={
            <>
              {storage && storage.asCopies > storage.stored * 1.05 && <>Full copies of every state would take {size(storage.asCopies)}. </>}
              Kept in <span className="select-text break-all">{settings.dataFolder}</span>.{!copy?.folder && " There's no second copy, so if this drive fails, the history goes with it."}
            </>
          }
        >
          <span className="tabular-nums">{storage ? size(storage.stored) : "…"}</span>
        </Row>
        <Row title="Usage summary" hint="Counts of saves and compares by day, with no names or files. Nothing is sent. You choose whether to share it.">
          <Button onClick={() => void api.exportUsage().catch((e) => onError(messageOf(e)))}>Export</Button>
        </Row>

        {projects.length > 0 && <h2 className="mb-1 mt-9 text-title font-semibold">Projects</h2>}
        {projects.map((p) => (
          <Row key={p.id} title={p.name} hint={<span className="break-all">{p.path}</span>}>
            <Button onClick={() => onEditFiles(p)} disabled={!p.available}>Choose files</Button>
            <Button kind="danger" onClick={() => setRemoving(p)}>Remove</Button>
          </Row>
        ))}
      </div>
      {second.dialog}
      {removing && <RemoveDialog project={removing} onClose={() => setRemoving(null)} onDone={() => { setRemoving(null); onRemoved(); }} />}
    </div>
  );
}

function RemoveDialog({ project, onClose, onDone }: { project: Project; onClose: () => void; onDone: () => void }) {
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = () => void api.removeProject(project.id, remove).then(onDone, (e) => setError(messageOf(e)));
  const option = (value: boolean, title: string, hint: string) => (
    <label className="flex gap-3 rounded-control px-2 py-2 hover:bg-hover">
      <input type="radio" name="history" className="mt-0.5 size-3.5 accent-accent" checked={remove === value} onChange={() => setRemove(value)} />
      <span><span className="block text-text">{title}</span>{hint}</span>
    </label>
  );
  return (
    <Dialog title={`Remove ${project.name}?`} onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button kind="danger" onClick={go}>{remove ? "Remove and delete history" : "Remove project"}</Button></>}>
      <p className="mb-2">Onionskin stops watching this folder. Your model files stay where they are.</p>
      <div className="-mx-2">
        {option(false, "Keep its history", "Add the folder again to pick up where you left off.")}
        {option(true, "Delete its history", "Every version and autosave goes, and can't be brought back.")}
      </div>
      {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    </Dialog>
  );
}
