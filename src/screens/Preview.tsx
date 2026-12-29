import { useEffect, useMemo, useState } from "react";
import { isCancel, messageOf, openScene, type FileRef } from "../engine/client";
import type { Scene } from "../engine/types";
import { api, type Snapshot } from "../lib/api";
import { extension, isRhino, size, when } from "../lib/format";
import { saveThumb } from "../lib/thumbs";
import { Button, Icon, Loading } from "../ui";
import { Missing } from "../viewer/Missing";
import type { Viewer } from "../viewer/viewer";
import { ViewerPane } from "../viewer/ViewerPane";
import { titleOf } from "./Project";

const LARGE = 300_000_000;

export function LargeFile({ bytes, onOpen }: { bytes: number; onOpen: () => void }) {
  return (
    <div className="grid h-full place-items-center p-8">
      <div className="max-w-[340px]">
        <p className="text-title font-semibold">This is a large model</p>
        <p className="mb-4 mt-1 text-quiet">At {size(bytes)}, it may be slow to open here or run out of memory. History and restore work either way.</p>
        <Button onClick={onOpen}>Open it anyway</Button>
      </div>
    </div>
  );
}

export function Failed({ message }: { message: string }) {
  return <p role="alert" className="mx-auto grid h-full max-w-[380px] place-items-center p-8 text-center text-quiet">{message}</p>;
}

export function Preview({ file, snapshot }: { file: FileRef; snapshot: Snapshot }) {
  const [scene, setScene] = useState<Scene | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState({ text: "Opening the model", part: 0 });
  const [allowed, setAllowed] = useState(file.size <= LARGE);
  const rhino = isRhino(file.path);

  useEffect(() => {
    if (!rhino || !allowed) return;
    const stop = new AbortController();
    openScene(file, (text, part) => setProgress({ text, part }), stop.signal).then(
      (s) => {
        if (stop.signal.aborted) return;
        setScene(s);
        api.count("preview");
      },
      (e) => !isCancel(e) && setError(messageOf(e)),
    );
    return () => stop.abort();
  }, [file.hash, rhino, allowed]);

  if (!rhino)
    return (
      <div className="grid h-full place-items-center p-8">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5">
          <dt className="text-quiet">Size</dt><dd>{size(file.size)}</dd>
          <dt className="text-quiet">Saved</dt><dd>{when(snapshot.createdAt)}</dd>
          <dt className="text-quiet">Note</dt><dd className="max-w-[300px] break-words">{titleOf(snapshot)}</dd>
          <dd className="col-span-2 mt-3 max-w-[320px] text-quiet">3D preview isn't available for .{extension(file.path)} files yet. Every save is still recorded, and you can restore any of them.</dd>
        </dl>
      </div>
    );
  if (!allowed) return <LargeFile bytes={file.size} onOpen={() => setAllowed(true)} />;
  if (error) return <Failed message={error} />;
  if (!scene) return <Loading {...progress} />;
  return <SceneView scene={scene} hash={file.hash} />;
}

function SceneView({ scene, hash }: { scene: Scene; hash: string }) {
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [panel, setPanel] = useState(false);
  const [hidden, setHidden] = useState(() => new Set(scene.layers.flatMap((l, i) => (l.visible ? [] : [i]))));
  const [picked, setPicked] = useState<number | null>(null);
  const used = useMemo(() => {
    const counts = new Map<number, number>();
    for (const o of scene.objects) counts.set(o.layer, (counts.get(o.layer) ?? 0) + 1);
    return scene.layers.map((l, i) => ({ ...l, i, n: counts.get(i) ?? 0 })).filter((l) => l.n);
  }, [scene]);
  useEffect(() => viewer?.setHiddenLayers(hidden), [viewer, hidden]);
  const missing = scene.objects.filter((o) => o.missing && !hidden.has(o.layer));
  const object = picked === null ? null : scene.objects[picked];

  if (!scene.objects.length) return <Failed message="This model is empty." />;
  return (
    <ViewerPane
      setup={(v) => {
        v.show(scene);
        v.onPick = (p) => {
          v.select(p ? [p] : []);
          setPicked(p?.object ?? null);
        };
        setViewer(v);
        v.setHiddenLayers(hidden);
        void v.thumbnail().then((b) => b && saveThumb(hash, b));
      }}
      tools={
        <Button kind="ghost" className="h-6 px-2" aria-expanded={panel} onClick={() => setPanel(!panel)}>
          <Icon name="layers" /> Layers
        </Button>
      }
    >
      <div className="pointer-events-none absolute right-3 top-3 flex max-h-[calc(100%-24px)] w-[260px] flex-col gap-2 [&>*]:pointer-events-auto">
        {panel && (
          <ul className="min-h-0 overflow-y-auto rounded-float border bg-frame py-1.5">
            {used.map((l) => (
              <li key={l.i}>
                <label className="flex h-7 items-center gap-2.5 px-3 hover:bg-hover">
                  <input type="checkbox" className="size-3.5 accent-accent" checked={!hidden.has(l.i)} onChange={() => setHidden((h) => { const n = new Set(h); if (!n.delete(l.i)) n.add(l.i); return n; })} />
                  <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: `#${l.color.toString(16).padStart(6, "0")}` }} />
                  <span className="min-w-0 flex-1 truncate" title={l.path}>{l.path}</span>
                  <span className="tabular-nums text-quiet">{l.n.toLocaleString()}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {object && (
          <div className="rounded-float border bg-frame px-3 py-2">
            <p className="truncate">{object.name || object.type}</p>
            <p className="truncate text-quiet">{object.name ? `${object.type} on ` : "On "}{scene.layers[object.layer].path}</p>
          </div>
        )}
        {missing.length > 0 && <div className="rounded-float border bg-frame px-3 py-2.5"><Missing objects={missing} /></div>}
      </div>
    </ViewerPane>
  );
}
