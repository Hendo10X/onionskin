import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { api, messageOf, type FoundCopy, type Recovered } from "../lib/api";
import { count, when } from "../lib/format";
import { Button, Loading, Select } from "../ui";

/** Get a history back from a second copy: find it, choose where the files go, and show what came back. */
export function RecoverScreen({ existing, onCancel, onDone }: { existing: boolean; onCancel: () => void; onDone: () => void }) {
  const [copies, setCopies] = useState<FoundCopy[] | null>(null);
  const [pick, setPick] = useState("0/0");
  const [into, setInto] = useState<string | null>(null);
  const [keep, setKeep] = useState(true);
  const [looking, setLooking] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<Recovered | null>(null);
  const [error, setError] = useState<string | null>(null);
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => head.current?.focus(), [result]);
  useEffect(() => {
    const stop = listen<number>("recover-progress", ({ payload }) => setProgress(payload));
    return () => void stop.then((s) => s());
  }, []);

  const find = async () => {
    setError(null);
    try {
      const path = await api.pickFolder("Choose the drive or folder with the second copy");
      if (!path) return;
      setLooking(true);
      const found = await api.findCopies(path);
      setPick("0/0");
      setCopies(found.length ? found : null);
      if (!found.length) setError("There's no Onionskin second copy in that folder. Choose the USB drive or cloud folder you picked on the old PC. If it's a cloud folder, wait until it has finished downloading.");
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setLooking(false);
    }
  };
  const chooseInto = async () => {
    const path = await api.pickFolder("Choose where to put your files");
    if (path) setInto(path);
  };

  const [c, s] = pick.split("/").map(Number) as [number, number];
  const copy = copies?.[c];
  const state = copy?.states[s];
  const go = async () => {
    if (!copy || !state || !into) return;
    setError(null);
    setProgress(0);
    try {
      setResult(await api.recover(copy.path, state.file, into, keep));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setProgress(null);
    }
  };

  if (progress !== null) return <Loading text={progress < 1 ? "Checking and copying your history…" : "Putting your files back…"} part={progress} />;
  const title = (text: string) => <h1 ref={head} tabIndex={-1} className="text-[20px] font-semibold tracking-[-0.01em] outline-none">{text}</h1>;

  if (result) {
    const whole = !result.losses.length && result.projects.every((p) => !p.error);
    return (
      <div className="mx-auto flex h-full w-full max-w-[640px] flex-col px-8 pb-6 pt-10">
        {title(whole ? "Everything is back" : "Most of it is back")}
        <p className="mt-1 text-quiet">Your history is on this PC, and new saves in these folders are being recorded.</p>
        <ul className="mt-5 min-h-0 overflow-y-auto rounded-float border">
          {result.projects.map((p, i) => (
            <li key={i} className="border-b px-3.5 py-2.5 last:border-0">
              <p>{p.name}</p>
              <p className="select-text break-all text-quiet">{p.folder}</p>
              {p.kept && <p className="text-quiet">This folder was already here, so its files weren't changed.</p>}
              {p.error && <p className="text-danger">Its files couldn't be put back: {p.error} Its history is safe. Open the project and restore a version.</p>}
            </li>
          ))}
        </ul>
        {result.losses.length > 0 && (
          <div className="mt-4 min-h-0 overflow-y-auto">
            <p className="font-semibold text-warn">Part of the second copy was damaged</p>
            <ul className="mt-1 text-quiet">
              {result.losses.map((l, i) => <li key={i} className="break-words">{l.project}: {l.path} {l.older ? "came back as an earlier save." : "couldn't be recovered."}</li>)}
            </ul>
          </div>
        )}
        <div className="mt-5 flex justify-end border-t pt-4"><Button kind="primary" onClick={onDone}>Open Onionskin</Button></div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full w-full max-w-[640px] flex-col px-8 pb-6 pt-10">
      {title("Recover from a second copy")}
      {!copy || !state ? (
        <p className="mt-1 text-quiet">Connect the USB drive, or sign in to the cloud folder, that holds the second copy. Then choose it here.</p>
      ) : (
        <>
          <p className="mt-1 text-quiet">From {copy.computer}. {state.projects.length ? "These projects will come back with every version, and their latest files under their own names." : "This copy has no projects in it."}</p>
          {(copies!.length > 1 || copy.states.length > 1) && (
            <label className="mt-4 flex items-center gap-3">
              <span className="text-quiet">Recover</span>
              <Select value={pick} onChange={(e) => setPick(e.target.value)} className="flex-1">
                {copies!.flatMap((x, i) => x.states.map((y, j) => <option key={`${i}/${j}`} value={`${i}/${j}`}>{x.computer}, up to {when(y.at)}{y.beforeDeleting ? ", before something was deleted" : ""}</option>))}
              </Select>
            </label>
          )}
          <ul className="mt-4 min-h-0 overflow-y-auto rounded-float border">
            {state.projects.map((p, i) => (
              <li key={i} className="flex items-center gap-3 border-b px-3.5 py-2 last:border-0">
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="text-quiet">{p.lastSavedAt ? `Last saved ${when(p.lastSavedAt)}, ${count(p.states, "save")} kept` : "Nothing saved yet"}</span>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p>Put the files in</p>
              <p className="break-all text-quiet">{into ?? "Each project gets its own folder there. Nothing already there is replaced."}</p>
            </div>
            <Button onClick={() => void chooseInto()}>{into ? "Change" : "Choose a folder"}</Button>
          </div>
          <label className="mt-3 flex items-start gap-3">
            <input type="checkbox" className="mt-0.5 size-3.5 accent-accent" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
            <span>Keep the second copy there up to date from this PC<span className="block text-quiet">If {copy.computer} is a different PC, it will stop copying there.</span></span>
          </label>
          {existing && <p className="mt-3 text-quiet">This PC already has a history. It will be set aside, not deleted, and the recovered one used instead.</p>}
        </>
      )}
      {error && <p role="alert" className="mt-3 text-danger">{error}</p>}
      <div className="mt-5 flex justify-end gap-2 border-t pt-4">
        <Button onClick={onCancel}>Cancel</Button>
        <Button kind={copy ? "normal" : "primary"} disabled={looking} onClick={() => void find()}>{looking ? "Looking…" : copy ? "Choose another copy" : "Choose the copy"}</Button>
        {copy && <Button kind="primary" disabled={!into || !state?.projects.length} onClick={() => void go()}>Recover</Button>}
      </div>
    </div>
  );
}
