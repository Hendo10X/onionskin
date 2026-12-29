import { useEffect, useMemo, useState } from "react";
import type { FileRef } from "../engine/client";
import { api, messageOf, type FileChange, type Project, type SavedFile, type Snapshot } from "../lib/api";
import { baseName, count, isRhino, size, when } from "../lib/format";
import { fold, hasWork, latestEdit, mainFile } from "../lib/history";
import { useThumb } from "../lib/thumbs";
import { Button, cx, Dialog, field, Icon, Input, Select } from "../ui";
import { Preview } from "./Preview";

export const titleOf = (s: Snapshot) => s.note || (s.kind === "version" ? "Version without a note" : "Autosave");

const CHANGE_WORDS = { added: "Added", changed: "Changed", removed: "Removed" } as const;

export function changesText(changes: FileChange[]) {
  if (!changes.length) return "No files changed";
  if (changes.length === 1) return `${baseName(changes[0].path)} ${changes[0].change}`;
  const n = (k: FileChange["change"]) => changes.filter((c) => c.change === k).length;
  return (["changed", "added", "removed"] as const).filter(n).map((k, i) => (i ? `${n(k)} ${k}` : `${count(n(k), "file")} ${k}`)).join(", ");
}

interface Props {
  project: Project;
  snapshots: Snapshot[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCompare: (old: FileRef, next: FileRef) => void;
  onRestored: (path: string, folder: boolean) => void;
  onChanged: () => void;
  onError: (message: string) => void;
}

export function ProjectScreen(p: Props) {
  const { project, snapshots } = p;
  const [file, setFile] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  const paths = useMemo(() => [...new Set(snapshots.flatMap((s) => s.files.map((f) => f.path)))].sort(), [snapshots]);
  const shown = useMemo(() => {
    const words = search.trim().toLowerCase();
    return snapshots.filter((s) => (!file || s.changes.some((c) => c.path === file)) && (!words || (s.note ?? "").toLowerCase().includes(words)));
  }, [snapshots, file, search]);
  const rows = useMemo(() => fold(shown), [shown]);
  const current = shown.find((s) => s.id === p.selected) ?? shown.find(hasWork) ?? shown[0];
  /** Go to a state wherever it is, past any search or filter, and unfold the group it's in. */
  const jump = (id: string) => {
    setSearch("");
    setFile("");
    const group = fold(snapshots).find((r) => r.type === "autosaves" && r.list.some((s) => s.id === id));
    if (group?.type === "autosaves") setOpen((o) => new Set(o).add(group.key));
    p.onSelect(id);
  };

  return (
    <div className="flex h-full min-w-0">
      <section aria-label="History" className="flex w-[clamp(260px,36%,340px)] shrink-0 flex-col border-r">
        <div className="flex items-center gap-2 px-4 pb-3 pt-4">
          <h1 className="min-w-0 flex-1 truncate text-[16px] font-semibold tracking-[-0.01em]" title={project.path}>{project.name}</h1>
          <Button kind="primary" onClick={() => setSaving(true)} disabled={!project.available}>Save version</Button>
        </div>
        <div className="flex gap-2 border-b px-4 pb-3">
          <Input aria-label="Search notes" placeholder="Search notes" className="min-w-0 flex-1" value={search} onChange={(e) => setSearch(e.target.value)} />
          {paths.length > 1 && (
            <Select aria-label="Show changes to one file" className="w-[128px]" value={file} onChange={(e) => setFile(e.target.value)}>
              <option value="">All files</option>
              {paths.map((x) => <option key={x} value={x}>{baseName(x)}</option>)}
            </Select>
          )}
        </div>
        <ol className="min-h-0 flex-1 overflow-y-auto py-1.5">
          {rows.map((r) =>
            r.type === "state" ? (
              <HistoryRow key={r.s.id} s={r.s} active={r.s === current} onSelect={p.onSelect} />
            ) : (
              <li key={r.key}>
                <button
                  type="button"
                  aria-expanded={open.has(r.key) || !!search}
                  className="flex h-7 w-full items-center gap-2 px-4 text-left text-quiet hover:bg-hover hover:text-text"
                  onClick={() => setOpen((o) => { const n = new Set(o); if (!n.delete(r.key)) n.add(r.key); return n; })}
                >
                  <Icon name="right" className={cx("!size-3 transition-transform duration-100", (open.has(r.key) || !!search) && "rotate-90")} />
                  {count(r.list.length, "autosave")}
                </button>
                {(open.has(r.key) || !!search) && <ol>{r.list.map((s) => <HistoryRow key={s.id} s={s} nested active={s === current} onSelect={p.onSelect} />)}</ol>}
              </li>
            ),
          )}
          {!rows.length && <li className="px-4 py-6 text-quiet">{search ? "No notes match that." : "This file hasn't changed yet."}</li>}
        </ol>
        {snapshots.length === 1 && !search && <p className="border-t px-4 py-3 text-quiet">Keep working. We'll record each save, even with this window closed.</p>}
      </section>
      {current ? <Detail key={current.id} {...p} snapshot={current} focusFile={file} onJump={jump} /> : <div className="flex-1" />}
      {saving && <SaveDialog project={project} onClose={() => setSaving(false)} onSaved={(id) => { setSaving(false); p.onChanged(); p.onSelect(id); }} />}
    </div>
  );
}

function Thumb({ hash }: { hash: string }) {
  const url = useThumb(hash);
  return <span className="block h-9 w-12 shrink-0 overflow-hidden rounded-[4px] border bg-raised">{url && <img src={url} alt="" className="size-full object-cover" />}</span>;
}

function HistoryRow({ s, active, nested, onSelect }: { s: Snapshot; active: boolean; nested?: boolean; onSelect: (id: string) => void }) {
  const main = nested ? undefined : mainFile(s);
  const model = main && isRhino(main.path) ? main : undefined;
  return (
    <li>
      <button type="button" aria-current={active || undefined} onClick={() => onSelect(s.id)} className={cx("flex w-full items-center gap-3 py-2 pr-4 text-left", nested ? "pl-9" : "pl-4", active ? "bg-active" : "hover:bg-hover")}>
        {model && <Thumb hash={model.hash} />}
        <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-3">
          <span className={cx("min-w-0 flex-1 truncate", s.kind === "version" && "font-semibold", !s.note && "text-quiet")}>{nested && !s.note ? changesText(s.changes) : titleOf(s)}</span>
          <span className="shrink-0 text-small tabular-nums text-quiet">{when(s.createdAt)}</span>
        </span>
        {!nested && <span className="mt-0.5 block truncate text-small text-quiet">{changesText(s.changes)}</span>}
        </span>
      </button>
    </li>
  );
}

const refOf = (s: Snapshot, f: SavedFile): FileRef => ({ snapshot: s.id, path: f.path, hash: f.hash, size: f.size });

function Detail({ snapshot: s, snapshots, focusFile, onJump, ...p }: Props & { snapshot: Snapshot; focusFile: string; onJump: (id: string) => void }) {
  const changed = new Map(s.changes.map((c) => [c.path, c.change]));
  const first = s.files.find((f) => f.path === focusFile) ?? mainFile(s);
  const [path, setPath] = useState(first?.path);
  const [dialog, setDialog] = useState<"delete" | "note" | null>(null);
  const [busy, setBusy] = useState(false);
  const file = s.files.find((f) => f.path === path);
  const base = snapshots.find((x) => x.id === s.comparedWith);
  const before = base?.files.find((f) => f.path === path);
  const same = !!file && before?.hash === file.hash;
  const edited = same ? latestEdit(snapshots, file.path) : undefined;
  const removed = s.changes.filter((c) => c.change === "removed");

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      p.onError(messageOf(e));
    }
    setBusy(false);
  };

  return (
    <section aria-label="Selected version" className="flex min-w-0 flex-1 flex-col">
      <header className="flex flex-wrap items-start gap-x-3 gap-y-2 px-5 pb-3 pt-4">
        <div className="min-w-0 flex-1 basis-[160px]">
          <h2 className={cx("select-text break-words text-[16px] font-semibold leading-snug tracking-[-0.01em]", !s.note && "text-quiet")}>{titleOf(s)}</h2>
          <p className="mt-0.5 text-quiet">
            {when(s.createdAt)}
            {s.kind === "autosave" && s.note && ", autosave"}
          </p>
        </div>
        <Button onClick={() => setDialog("note")}>{s.kind === "autosave" ? "Keep as version" : s.note ? "Edit note" : "Add note"}</Button>
        <Button onClick={() => void act(async () => p.onRestored(await api.restoreVersion(s.id), true))} disabled={busy} title="Writes every file to a new folder beside the project">Restore all</Button>
        <Button kind="ghost" className="px-1.5" aria-label="Delete" title="Delete" onClick={() => setDialog("delete")}><Icon name="trash" /></Button>
      </header>

      <div className="max-h-[30%] shrink-0 overflow-y-auto border-y">
        {s.files.map((f) => (
          <button key={f.path} type="button" aria-current={f.path === path || undefined} onClick={() => setPath(f.path)} className={cx("flex h-8 w-full items-center gap-4 px-5 text-left", f.path === path ? "bg-active" : "hover:bg-hover")}>
            <span className="min-w-0 flex-1 truncate" title={f.path}>{f.path}</span>
            <span className="text-quiet">{changed.has(f.path) ? CHANGE_WORDS[changed.get(f.path)!] : ""}</span>
            <span className="w-16 text-right tabular-nums text-quiet">{size(f.size)}</span>
          </button>
        ))}
        {removed.map((c) => (
          <p key={c.path} className="flex h-8 items-center gap-4 px-5 text-quiet">
            <span className="min-w-0 flex-1 truncate line-through">{c.path}</span>Removed<span className="w-16" />
          </p>
        ))}
        {!s.files.length && !removed.length && <p className="px-5 py-3 text-quiet">There were no model files yet.</p>}
      </div>

      {file && (
        <>
          <div className="flex flex-wrap items-center gap-2 px-5 py-2.5">
            {edited ? (
              <Button kind="primary" title={when(edited.createdAt)} onClick={() => onJump(edited.id)}>See latest change</Button>
            ) : (
              <Button kind="primary" disabled={!before || same} onClick={() => before && base && p.onCompare(refOf(base, before), refOf(s, file))}>Compare</Button>
            )}
            <span className="min-w-0 flex-1 basis-[150px] truncate text-quiet">
              {same && base ? `No changes since ${titleOf(base)}` : before && base ? `with ${titleOf(base)}, ${when(base.createdAt)}` : base ? "This file was new here, so there's nothing earlier to compare" : "This is the first saved state"}
            </span>
            <Button onClick={() => void act(async () => p.onRestored(await api.restoreFile(s.id, file.path), false))} disabled={busy || !p.project.available}>Restore a copy</Button>
          </div>
          <div className="min-h-0 flex-1 border-t">
            <Preview key={file.hash} file={refOf(s, file)} snapshot={s} />
          </div>
        </>
      )}
      {dialog === "note" && <NoteDialog snapshot={s} onClose={() => setDialog(null)} onDone={() => { setDialog(null); p.onChanged(); }} />}
      {dialog === "delete" && <DeleteDialog snapshot={s} onClose={() => setDialog(null)} onDone={() => { setDialog(null); p.onChanged(); }} />}
    </section>
  );
}

function NoteField({ value, onChange, onSubmit }: { value: string; onChange: (v: string) => void; onSubmit: () => void }) {
  return (
    <textarea
      aria-label="Note"
      autoFocus
      rows={3}
      maxLength={2000}
      placeholder="Moved stair to north wall"
      className={cx(field, "mt-1 block w-full resize-none py-2 text-[13px]")}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          onSubmit();
        }
      }}
    />
  );
}

function NoteDialog({ snapshot: s, onClose, onDone }: { snapshot: Snapshot; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState(s.note ?? "");
  const [error, setError] = useState<string | null>(null);
  const auto = s.kind === "autosave";
  const save = () => void (auto ? api.promote(s.id, note) : api.editNote(s.id, note)).then(onDone, (e) => setError(messageOf(e)));
  return (
    <Dialog title={auto ? "Keep as version" : "Edit note"} onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" onClick={save}>{auto ? "Keep version" : "Save note"}</Button></>}>
      <p className="mb-2">{auto ? "Versions are never cleaned up automatically." : "What changed, in your own words."}</p>
      <NoteField value={note} onChange={setNote} onSubmit={save} />
      {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    </Dialog>
  );
}

function DeleteDialog({ snapshot: s, onClose, onDone }: { snapshot: Snapshot; onClose: () => void; onDone: () => void }) {
  const [freed, setFreed] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => void api.freedBy(s.id).then(setFreed, (e) => setError(messageOf(e))), [s.id]);
  const word = s.kind === "version" ? "version" : "autosave";
  const remove = () => void api.deleteSnapshot(s.id).then(onDone, (e) => setError(messageOf(e)));
  return (
    <Dialog title={`Delete this ${word}?`} onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button kind="danger" onClick={remove}>Delete {word}</Button></>}>
      <p>
        <span className="text-text">{titleOf(s)}</span>, {when(s.createdAt)}, can't be brought back afterwards. Your model files aren't touched.
      </p>
      <p className="mt-2">{freed === null ? "Checking how much space this frees…" : freed ? `This frees ${size(freed)}.` : "This frees no space, because other saved states share its files."}</p>
      {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    </Dialog>
  );
}

/** Shared by the dialog here and the small window opened by the shortcut. */
export function useSave(project: Project | undefined, onSaved: (id: string) => void) {
  const [note, setNote] = useState("");
  const [changes, setChanges] = useState<FileChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = project?.id;
  useEffect(() => {
    if (!id) return;
    setChanges(null);
    setError(null);
    void api.pending(id).then(setChanges, (e) => setError(messageOf(e)));
  }, [id]);
  const save = async () => {
    if (!id || busy) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.saveVersion(id, note));
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  const body = (
    <>
      <NoteField value={note} onChange={setNote} onSubmit={() => void save()} />
      <div className="mt-3 min-h-0 overflow-y-auto">
        {changes === null && !error && <p className="text-quiet">Checking what changed…</p>}
        {changes?.length === 0 && <p className="text-quiet">No files have changed since the last version. You can still save one.</p>}
        {!!changes?.length && <p className="label mb-1">{count(changes.length, "file")} changed since the last version</p>}
        <ul>
          {changes?.map((c) => (
            <li key={c.path} className="flex justify-between gap-4 py-0.5 text-text">
              <span className="min-w-0 truncate" title={c.path}>{c.path}</span>
              <span className="text-quiet">{CHANGE_WORDS[c.change]}</span>
            </li>
          ))}
        </ul>
        {error && <p role="alert" className="mt-1 text-danger">{error}</p>}
      </div>
    </>
  );
  return { body, busy, save: () => void save() };
}

function SaveDialog({ project, onClose, onSaved }: { project: Project; onClose: () => void; onSaved: (id: string) => void }) {
  const { body, busy, save } = useSave(project, onSaved);
  return (
    <Dialog title="Save version" onClose={onClose} actions={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save version"}</Button></>}>
      {body}
    </Dialog>
  );
}
