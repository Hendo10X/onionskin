import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import { api, messageOf, type CopyStatus, type Project, type Trouble } from "./lib/api";
import { ago, baseName, when } from "./lib/format";
import { protection, type Protection } from "./lib/protection";
import { Button, cx, Dialog, Icon } from "./ui";

export function useCopyStatus() {
  const [copy, setCopy] = useState<CopyStatus | null>(null);
  const load = useCallback(() => void api.copyStatus().then(setCopy, () => {}), []);
  useEffect(() => {
    load();
    const stops = ["copy-changed", "history-changed", "projects-changed"].map((name) => listen(name, load));
    return () => {
      for (const s of stops) void s.then((stop) => stop());
    };
  }, [load]);
  return [copy, load] as const;
}

/** The user has seen the suggestion to add a second copy. */
const NO_COPY = "no-copy-seen";
const TONES: Record<Protection["tone"], string> = { good: "text-good", warn: "text-warn", danger: "text-danger" };

interface Props {
  projects: Project[];
  trouble: Trouble;
  copy: CopyStatus;
  onFind: (p: Project) => void;
  onSetUp: () => void;
}

/** In the title bar, for checking at any time. The words are in its tooltip and behind a click. */
export function StatusButton({ now, onOpen }: { now: Protection; onOpen: () => void }) {
  const words = `${now.recording} ${now.copy}`;
  return (
    <button type="button" aria-label={`Status: ${words}`} title={words} onClick={onOpen} className={cx("grid h-full w-10 place-items-center hover:bg-active", TONES[now.tone])}>
      <Icon name={now.tone === "good" ? "check" : "alert"} />
    </button>
  );
}

/** Speaks up when something changes: stays while the user is needed, and leaves by itself when all is well. */
export function StatusToast({ now, projects, trouble, copy, onFind, onSetUp, onOpen }: Props & { now: Protection; onOpen: () => void }) {
  const safe = now.tone === "good" && copy.finished !== null && copy.waitingSince === null;
  const key = now.tone === "good" ? null : `${now.stopped ? now.recording : now.copy}`;
  const [closed, setClosed] = useState<string[]>(() => (localStorage.getItem(NO_COPY) ? ["No second copy yet."] : []));
  const [worried, setWorried] = useState(false);
  useEffect(() => {
    if (key) setWorried(true);
    // Once all is well, the same problem coming back is news again.
    else if (safe) setClosed([]);
  }, [key, safe]);
  const relief = worried && safe;
  useEffect(() => {
    if (!relief) return;
    const t = setTimeout(() => setWorried(false), 6000);
    return () => clearTimeout(t);
  }, [relief]);

  const close = () => {
    if (!key) return setWorried(false);
    if (!copy.folder && !now.stopped) localStorage.setItem(NO_COPY, "1");
    setClosed([...closed, key]);
  };
  if (key ? closed.includes(key) : !relief) return null;
  const missing = projects.find((p) => !p.available);
  const text = !key
    ? "Every save is recorded, and the second copy is up to date."
    : now.stopped
      ? (trouble.lowDisk ?? now.recording)
      : copy.folder
        ? (copy.error ?? now.copy)
        : "If this PC breaks, the history goes with it. Keep a second copy on a USB drive or in OneDrive.";
  return (
    <div role={now.stopped ? "alert" : "status"} className="toast flex w-[320px] gap-3 rounded-float border border-control bg-raised p-4">
      <Icon name={key ? "alert" : "check"} className={cx("mt-px", TONES[now.tone])} />
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{now.title}</p>
        <p className="mt-1 break-words text-quiet">{text}</p>
        {key && (
          <div className="mt-3 flex justify-end gap-2">
            <Button onClick={close}>{now.stopped ? "Dismiss" : "Not now"}</Button>
            {now.stopped && missing && !trouble.lowDisk ? (
              <Button kind="primary" onClick={() => onFind(missing)}>Find the folder</Button>
            ) : !now.stopped && !copy.folder ? (
              <Button kind="primary" onClick={onSetUp}>Set it up</Button>
            ) : (
              <Button kind="primary" onClick={onOpen}>See details</Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function StatusDialog({ now, projects, trouble, copy, onFind, onSetUp, onClose }: Props & { now: Protection; onClose: () => void }) {
  const last = Math.max(0, ...projects.map((p) => p.lastSavedAt ?? 0));
  const missing = projects.filter((p) => !p.available);
  return (
    <Dialog
      title={now.title}
      width={460}
      onClose={() => onClose()}
      actions={
        <>
          {copy.folder && copy.progress === null && <Button onClick={() => void api.copyNow()}>Copy now</Button>}
          <Button onClick={() => { onClose(); onSetUp(); }}>{copy.folder ? "Change second copy" : "Set up a second copy"}</Button>
          <Button kind="primary" onClick={() => onClose()}>Close</Button>
        </>
      }
    >
      <h2 className="font-semibold text-text">Recording</h2>
      {trouble.lowDisk && <p className="mt-1">{trouble.lowDisk}</p>}
      {missing.map((p) => (
        <div key={p.id} className="mt-2 flex items-center gap-3">
          <p className="min-w-0 flex-1 break-words">{p.name} isn't at {p.path} any more. Show Onionskin where it is now, or reconnect its drive.</p>
          <Button onClick={() => { onClose(); onFind(p); }}>Find the folder</Button>
        </div>
      ))}
      {projects.filter((p) => trouble.locked[p.id]).map((p) => (
        <p key={p.id} className="mt-1 break-words">{trouble.locked[p.id]!.map(baseName).join(", ")} can't be read, because another app has locked it. Closing that app usually fixes it.</p>
      ))}
      {projects.filter((p) => trouble.failing[p.id]).map((p) => (
        <p key={p.id} className="mt-1 break-words">{p.name}: {trouble.failing[p.id]} We'll keep trying. If it continues, restart Onionskin.</p>
      ))}
      {!now.stopped && <p className="mt-1">Every project is being recorded.</p>}
      {last > 0 && <p className="mt-1">The last save was recorded {when(last)}.</p>}
      <h2 className="mt-4 font-semibold text-text">Second copy</h2>
      {copy.folder ? (
        <>
          <p className="mt-1 break-words">Kept in <span className="select-text break-all text-text">{copy.folder}</span>.</p>
          <p className="mt-1">{copy.finished ? `Last brought up to date ${ago(copy.finished)}.` : "The first copy isn't finished yet."}{copy.waitingSince ? ` Saves since ${when(copy.waitingSince)} aren't in it yet.` : ""}</p>
          {copy.error && <p className="mt-1 text-warn">{copy.error}</p>}
        </>
      ) : (
        <p className="mt-1">Your history is only on this PC. If its drive fails, the history goes too. A USB drive or a OneDrive folder can hold a second copy.</p>
      )}
    </Dialog>
  );
}

/** Everything that could be wrong, kept current as minutes pass. */
export function useProtection(projects: Project[] | null, trouble: Trouble | null, copy: CopyStatus | null) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  return projects?.length && trouble && !trouble.damaged && copy ? protection(projects, trouble, copy, Date.now()) : null;
}

/** Choose or change where the second copy goes, with a warning when the place is a poor one. */
export function useSecondCopy(onChanged: () => void, onError: (m: string) => void) {
  const [risky, setRisky] = useState<string | null>(null);
  const use = (path: string | null) => void api.setSecondCopy(path).then(() => { setRisky(null); onChanged(); }, (e) => { setRisky(null); onError(messageOf(e)); });
  const pick = async () => {
    try {
      const path = await api.pickFolder("Choose a USB drive or cloud folder for the second copy");
      if (!path) return;
      const found = await api.checkCopyFolder(path);
      if (found.sameDrive && !found.cloud) setRisky(found.folder);
      else use(found.folder);
    } catch (e) {
      onError(messageOf(e));
    }
  };
  const dialog = risky && (
    <Dialog title="That folder is on the same drive" onClose={() => setRisky(null)} actions={<><Button onClick={() => use(risky)}>Use it anyway</Button><Button kind="primary" onClick={() => { setRisky(null); void pick(); }}>Choose another</Button></>}>
      <p>If the drive fails, both copies go with it. A USB drive or a cloud folder such as OneDrive is much safer.</p>
      <p className="mt-2 break-all">{risky}</p>
    </Dialog>
  );
  return { pick: () => void pick(), turnOff: () => use(null), dialog };
}
