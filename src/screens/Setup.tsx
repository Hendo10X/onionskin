import { useEffect, useRef, useState } from "react";
import { api, messageOf, type Found, type Project } from "../lib/api";
import { count, size } from "../lib/format";
import { Button, Input, Mark } from "../ui";

export function Welcome({ onChoose, onRecover, dropping, error }: { onChoose: () => void; onRecover: () => void; dropping: boolean; error: string | null }) {
  return (
    <div className="grid h-full place-items-center p-8">
      <div className="flex max-w-[400px] flex-col items-start">
        <Mark size={44} />
        <h1 className="mt-6 text-[24px] font-semibold leading-tight tracking-[-0.02em]">Keep every version of your model</h1>
        <p className="mt-3 text-[13.5px] text-quiet">Choose the folder you work in. Onionskin records each save, and shows you what changed between any two.</p>
        <Button kind="primary" className="mt-6 h-8 px-4" onClick={onChoose} autoFocus>
          Choose a folder
        </Button>
        <p className="mt-3 text-quiet">{dropping ? "Drop it to add this folder." : "Or drop a folder here."}</p>
        <p className="mt-8 text-quiet">New PC, or lost your files?</p>
        <Button className="mt-2" onClick={onRecover}>Recover from a second copy</Button>
        {error && <p role="alert" className="mt-3 text-danger">{error}</p>}
      </div>
    </div>
  );
}

/** What was found in a folder, before anything is recorded. Also edits an existing project's choices. */
export function FileChooser({ found: first, project, onDone, onCancel }: { found: Found; project?: Project; onDone: (p: Project) => void; onCancel: () => void }) {
  const [found, setFound] = useState(first);
  const [off, setOff] = useState(() => new Set(project?.excluded));
  const [extra, setExtra] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => head.current?.focus(), []);

  const on = found.files.filter((f) => !off.has(f.path));
  const total = on.reduce((n, f) => n + f.size, 0);

  const rescan = async (extensions: string[]) => {
    try {
      setFound(await api.scanFolder(found.path, extensions));
      setError(null);
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    }
  };
  const add = async () => {
    const next = extra.split(/[\s,]+/).filter(Boolean);
    if (next.length && (await rescan([...found.extensions, ...next]))) setExtra("");
  };
  const done = async () => {
    setBusy(true);
    setError(null);
    try {
      const excluded = [...off];
      onDone(project ? await api.setProjectOptions(project.id, found.extensions, excluded) : await api.addProject(found.path, found.extensions, excluded));
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-[640px] flex-col px-8 pb-6 pt-10">
      <h1 ref={head} tabIndex={-1} className="text-[20px] font-semibold tracking-[-0.01em] outline-none">{found.name}</h1>
      <p className="mt-1 text-quiet">
        {found.files.length ? `Found ${count(found.files.length, "model file")}. Untick any you don't want to keep versions of.` : "No model files here yet. You can add the folder now, and new ones will be recorded as you save them."}
      </p>
      {found.files.length > 0 && (
        <ul className="mt-5 min-h-0 flex-1 overflow-y-auto rounded-float border">
          {found.files.map((f) => (
            <li key={f.path} className="border-b last:border-0">
              <label className="flex h-9 items-center gap-3 px-3.5 hover:bg-hover">
                <input
                  type="checkbox"
                  className="size-3.5 accent-accent"
                  checked={!off.has(f.path)}
                  onChange={(e) => {
                    const next = new Set(off);
                    if (e.target.checked) next.delete(f.path);
                    else next.add(f.path);
                    setOff(next);
                  }}
                />
                <span className="min-w-0 flex-1 truncate" title={f.path}>{f.path}</span>
                <span className="tabular-nums text-quiet">{size(f.size)}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-4 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <span className="min-w-0 flex-1 text-quiet">File types: {found.extensions.map((e) => `.${e}`).join(", ")}</span>
        <Input aria-label="Add another file type" placeholder=".step" className="w-20" value={extra} onChange={(e) => setExtra(e.target.value)} />
        <Button type="submit" disabled={!extra.trim()}>Add type</Button>
      </form>
      {error && <p role="alert" className="mt-3 text-danger">{error}</p>}
      <div className="mt-5 flex items-end gap-6 border-t pt-4">
        <p className="flex-1 text-quiet">
          {project
            ? "Files you untick stop being recorded. Their earlier versions stay."
            : "History is stored on this computer. To be safe if its drive fails, keep a second copy on a USB drive or in OneDrive. You can set that up in Settings."}
        </p>
        <Button onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button kind="primary" onClick={() => void done()} disabled={busy}>
          {busy ? "Recording…" : project ? "Save" : on.length ? `Start with ${count(on.length, "file")}, ${size(total)}` : "Add folder"}
        </Button>
      </div>
    </div>
  );
}
