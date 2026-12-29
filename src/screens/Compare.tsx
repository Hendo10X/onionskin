import { useEffect, useMemo, useRef, useState } from "react";
import { isCancel, messageOf, openCompare, type Comparison, type FileRef } from "../engine/client";
import type { ObjectChange, SceneObject, Status } from "../engine/types";
import { api, type Snapshot } from "../lib/api";
import { baseName, count, extension, isRhino, size, when } from "../lib/format";
import { Button, cx, Icon, Loading, Select, Switch } from "../ui";
import { Missing } from "../viewer/Missing";
import { PALETTES, STATUSES, wordColors, WORDS, type PaletteName } from "../viewer/palette";
import type { Mode, Picked, Viewer } from "../viewer/viewer";
import { ViewerPane } from "../viewer/ViewerPane";
import { Failed, LargeFile } from "./Preview";
import { titleOf } from "./Project";

interface Props {
  snapshots: Snapshot[];
  old: FileRef;
  next: FileRef;
  palette: PaletteName;
  onChange: (old: FileRef, next: FileRef) => void;
  onBack: () => void;
  onError: (message: string) => void;
}

const MODES: [Mode, string][] = [["overlay", "Overlay"], ["side", "Side by side"], ["slider", "Slider"]];

export function CompareScreen({ snapshots, old, next, palette, onChange, onBack, onError }: Props) {
  const states = useMemo(() => {
    // Only states where this file differs from the one before, plus whichever two are open.
    const out: { s: Snapshot; ref: FileRef }[] = [];
    let last = "";
    for (const s of [...snapshots].reverse()) {
      const f = s.files.find((f) => f.path === next.path);
      if (!f) continue;
      if (s.kind === "version" || f.hash !== last || s.id === old.snapshot || s.id === next.snapshot) out.push({ s, ref: { snapshot: s.id, path: f.path, hash: f.hash, size: f.size } });
      last = f.hash;
    }
    return out.reverse();
  }, [snapshots, old.snapshot, next.snapshot, next.path]);
  const name = (r: FileRef) => {
    const s = snapshots.find((s) => s.id === r.snapshot);
    return s ? `${titleOf(s)}, ${when(s.createdAt)}` : "Deleted state";
  };
  const picker = (label: string, value: FileRef, change: (r: FileRef) => void) => (
    <label className="flex min-w-0 items-center gap-2 text-quiet">
      {label}
      <Select className="w-[210px] shrink" value={value.snapshot} onChange={(e) => change(states.find((x) => x.s.id === e.target.value)!.ref)}>
        {states.map(({ s }) => <option key={s.id} value={s.id}>{`${titleOf(s)}, ${when(s.createdAt)}`}</option>)}
      </Select>
    </label>
  );
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b px-3 py-2">
        <Button kind="ghost" className="px-1.5" aria-label="Back to history" title="Back to history" onClick={onBack}><Icon name="left" /></Button>
        <h1 className="min-w-0 flex-1 truncate text-title font-semibold" title={next.path}>{baseName(next.path)}</h1>
        {picker("Before", old, (r) => onChange(r, next))}
        {picker("After", next, (r) => onChange(old, r))}
      </header>
      <div className="min-h-0 flex-1">
        <Body key={old.hash + next.hash} old={old} next={next} names={{ old: name(old), new: name(next), file: baseName(next.path) }} palette={palette} onError={onError} />
      </div>
    </div>
  );
}

type BodyProps = { old: FileRef; next: FileRef; names: { old: string; new: string; file: string }; palette: PaletteName; onError: (m: string) => void };

function Body(p: BodyProps) {
  const { old, next } = p;
  const [data, setData] = useState<Comparison | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState({ text: "Opening both files", part: 0 });
  const [allowed, setAllowed] = useState(Math.max(old.size, next.size) <= 300_000_000);
  const same = old.hash === next.hash;
  const rhino = isRhino(next.path);
  useEffect(() => {
    if (same || !rhino || !allowed) return;
    const stop = new AbortController();
    openCompare(old, next, (text, part) => setProgress({ text, part }), stop.signal).then(
      (d) => {
        if (stop.signal.aborted) return;
        setData(d);
        api.count("compare");
      },
      (e) => !isCancel(e) && setError(messageOf(e)),
    );
    return () => stop.abort();
  }, [allowed]);

  if (same) return <Failed message="These two states of the file are identical." />;
  if (!rhino)
    return (
      <div className="grid h-full place-items-center p-8">
        <div className="max-w-[460px]">
          <div className="grid grid-cols-2 gap-10">
            {([["Before", old, p.names.old], ["After", next, p.names.new]] as const).map(([label, f, name]) => (
              <div key={label}>
                <p className="label">{label}</p>
                <p className="mt-1 text-[20px] font-semibold tabular-nums">{size(f.size)}</p>
                <p className="mt-1 text-quiet">{name}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-quiet">Visual compare isn't available for .{extension(next.path)} files yet. You can restore either state and open both in your modeling app.</p>
        </div>
      </div>
    );
  if (!allowed) return <LargeFile bytes={Math.max(old.size, next.size)} onOpen={() => setAllowed(true)} />;
  if (error) return <Failed message={error} />;
  if (!data) return <Loading {...progress} />;
  return <Result data={data} {...p} />;
}

interface Item {
  key: number;
  change: ObjectChange;
  object: SceneObject;
  layer: string;
}

function Result({ data, names, palette, onError }: BodyProps & { data: Comparison }) {
  const { result } = data;
  const colors = PALETTES[palette];
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [mode, setMode] = useState<Mode>("overlay");
  const [split, setSplit] = useState(0.5);
  const [off, setOff] = useState<Set<Status>>(new Set());
  const [faded, setFaded] = useState(true);
  const [selected, setSelected] = useState<number | null>(null);
  const [plain, setPlain] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);

  const { items, lookup } = useMemo(() => {
    const lookup = new Map<string, number>();
    const items = result.changes.map((change, key): Item => {
      const scene = change.new !== undefined ? data.new : data.old;
      const object = scene.objects[(change.new ?? change.old)!];
      if (change.old !== undefined) lookup.set(`old ${change.old}`, key);
      if (change.new !== undefined) lookup.set(`new ${change.new}`, key);
      return { key, change, object, layer: scene.layers[object.layer].path };
    });
    return { items, lookup };
  }, [data]);
  const totals = useMemo(() => {
    const t = { added: 0, deleted: 0, changed: 0, replaced: 0, unchanged: result.unchanged.length };
    for (const c of result.changes) t[c.status]++;
    return t;
  }, [result]);
  const groups = useMemo(() => {
    const by = new Map<string, Item[]>();
    for (const i of items) if (!off.has(i.change.status)) by.set(i.layer, [...(by.get(i.layer) ?? []), i]);
    return [...by].sort(([a], [b]) => a.localeCompare(b));
  }, [items, off]);
  const missing = useMemo(() => {
    const shown = items.filter((i) => !off.has(i.change.status)).map((i) => i.object);
    const still = off.has("unchanged") ? [] : result.unchanged.map(([, j]) => data.new.objects[j]);
    return [...shown, ...still].filter((o) => o.missing);
  }, [items, off]);

  useEffect(() => viewer?.setMode(mode), [viewer, mode]);
  useEffect(() => viewer?.setSplit(split), [viewer, split]);
  useEffect(() => viewer?.setPalette(palette), [viewer, palette]);
  useEffect(() => viewer?.setShown(STATUSES.filter((s) => !off.has(s)), faded), [viewer, off, faded]);

  const pick = (key: number | null, zoom: boolean) => {
    setSelected(key);
    setPlain(null);
    const c = key === null ? null : result.changes[key];
    const both: Picked[] = [];
    if (c?.old !== undefined) both.push({ side: "old", object: c.old });
    if (c?.new !== undefined) both.push({ side: "new", object: c.new });
    viewer?.select(both, zoom);
  };
  const latest = useRef(pick);
  latest.current = pick;
  useEffect(() => {
    if (selected !== null) list.current?.querySelector(`[data-key="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const save = async () => {
    try {
      if (viewer && (await api.exportPng(await viewer.picture(names)))) api.count("export");
    } catch (e) {
      onError(messageOf(e));
    }
  };
  const drag = (e: React.PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.parentElement!.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.onpointermove = (m) => setSplit(Math.min(0.98, Math.max(0.02, (m.clientX - box.left) / box.width)));
    e.currentTarget.onpointerup = (m) => ((m.currentTarget as HTMLElement).onpointermove = null);
  };

  return (
    <div className="flex h-full">
      <div className="min-w-0 flex-1">
        <ViewerPane
          setup={(v) => {
            v.setPalette(palette);
            v.compare(data.old, data.new, result);
            v.onPick = (p) => {
              const key = p ? lookup.get(`${p.side} ${p.object}`) : undefined;
              latest.current(key ?? null, false);
              if (p && key === undefined) {
                v.select([p]);
                const s = p.side === "old" ? data.old : data.new;
                const o = s.objects[p.object];
                setPlain(`${o.name || o.type} on ${s.layers[o.layer].path}, unchanged`);
              }
            };
            setViewer(v);
          }}
          tools={<Button kind="ghost" className="h-6 px-2" onClick={() => void save()}><Icon name="picture" /> Save picture</Button>}
        >
          <div role="radiogroup" aria-label="View mode" className="absolute left-1/2 top-3 flex -translate-x-1/2 gap-0.5 rounded-control border bg-frame p-0.5">
            {MODES.map(([m, label]) => (
              <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)} className={cx("h-6 rounded-[4px] px-2.5", mode === m ? "bg-fill text-text" : "text-quiet hover:text-text")}>
                {label}
              </button>
            ))}
          </div>
          {mode !== "overlay" && (
            <>
              <span className="pointer-events-none absolute left-3 top-4 font-semibold">Before</span>
              <span className="pointer-events-none absolute right-3 top-4 font-semibold">After</span>
            </>
          )}
          {mode === "side" && <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-control" />}
          {mode === "slider" && (
            <div
              role="slider"
              tabIndex={0}
              aria-label="Before and after"
              aria-valuenow={Math.round(split * 100)}
              aria-valuemin={0}
              aria-valuemax={100}
              onPointerDown={drag}
              onKeyDown={(e) => {
                const step = e.key === "ArrowLeft" ? -0.02 : e.key === "ArrowRight" ? 0.02 : 0;
                if (step) setSplit((s) => Math.min(0.98, Math.max(0.02, s + step)));
              }}
              style={{ left: `${split * 100}%` }}
              className="absolute inset-y-0 -ml-2 w-4 cursor-ew-resize"
            >
              <div className="mx-auto h-full w-px bg-accent" />
              <div className="absolute left-1/2 top-1/2 h-9 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent" />
            </div>
          )}
          {plain && <p className="absolute right-3 top-12 rounded-float border bg-frame px-3 py-2">{plain}</p>}
        </ViewerPane>
      </div>

      <aside aria-label="Changes" className="flex w-[320px] shrink-0 flex-col border-l bg-frame">
        <ul className="border-b py-1.5">
          {STATUSES.map((s) => (
            <li key={s}>
              <label className={cx("flex h-7 items-center gap-2.5 px-4 hover:bg-hover", !totals[s] && "text-quiet")}>
                <input type="checkbox" className="size-3.5 accent-accent" checked={!off.has(s)} onChange={() => setOff((o) => { const n = new Set(o); if (!n.delete(s)) n.add(s); return n; })} />
                <span className="size-2.5 rounded-[3px]" style={{ background: colors[s] }} />
                <span className="flex-1">{WORDS[s]}</span>
                <span className="tabular-nums text-quiet">{totals[s].toLocaleString()}</span>
              </label>
            </li>
          ))}
          <li className="flex h-8 items-center gap-2.5 px-4 text-quiet">
            <span className="flex-1">Fade unchanged objects</span>
            <Switch label="Fade unchanged objects" checked={faded} onChange={setFaded} />
          </li>
        </ul>
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto pb-3">
          {result.notes.map((n) => <p key={n} className="border-b px-4 py-2.5">{n}</p>)}
          {!items.length && <p className="px-4 py-4 text-quiet">No objects changed between these two states.</p>}
          {groups.map(([layer, group]) => <Group key={layer} layer={layer} items={group} colors={wordColors(palette)} selected={selected} onPick={pick} />)}
        </div>
        {missing.length > 0 && <div className="max-h-[30%] overflow-y-auto border-t px-4 py-3"><Missing objects={missing} /></div>}
      </aside>
    </div>
  );
}

const PAGE = 200;

function Group({ layer, items, colors, selected, onPick }: { layer: string; items: Item[]; colors: Record<Status, string>; selected: number | null; onPick: (key: number, zoom: boolean) => void }) {
  const [limit, setLimit] = useState(PAGE);
  const at = items.findIndex((i) => i.key === selected);
  const shown = items.slice(0, Math.max(limit, at + 1));
  const kinds = new Set(items.map((i) => i.change.status));
  const word = kinds.size === 1 ? WORDS[[...kinds][0]].toLowerCase() : "changed";
  return (
    <section>
      <h2 className="sticky top-0 z-10 bg-frame px-4 pb-1.5 pt-3.5 text-quiet">{count(items.length, "object")} {word} on layer <span className="font-semibold text-text">{layer}</span></h2>
      {shown.map((i) => (
        <button
          key={i.key}
          type="button"
          data-key={i.key}
          aria-current={i.key === selected || undefined}
          onClick={() => onPick(i.key, true)}
          className={cx("block w-full px-4 py-1.5 text-left", i.key === selected ? "bg-active" : "hover:bg-hover")}
        >
          <span className="flex items-baseline gap-3">
            <span className="min-w-0 flex-1 truncate">{i.object.name || i.object.type}</span>
            <span style={{ color: colors[i.change.status] }}>{WORDS[i.change.status]}</span>
          </span>
          {i.change.details.map((d) => <span key={d} className="block text-small text-quiet">{d}</span>)}
        </button>
      ))}
      {shown.length < items.length && <Button kind="ghost" className="mx-2" onClick={() => setLimit(limit + PAGE * 5)}>Show more ({(items.length - shown.length).toLocaleString()} left)</Button>}
    </section>
  );
}
