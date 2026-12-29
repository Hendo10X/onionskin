import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Icon } from "../ui";
import { Viewer } from "./viewer";

/** Owns one viewer for as long as it is on screen. */
export function ViewerPane({ setup, children, tools }: { setup: (v: Viewer) => void; children?: ReactNode; tools?: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let v: Viewer;
    try {
      v = new Viewer(host.current!);
    } catch {
      setError(true);
      return;
    }
    (window as { onionskinViewer?: Viewer }).onionskinViewer = v;
    setViewer(v);
    return () => v.dispose();
  }, []);
  const latest = useRef(setup);
  latest.current = setup;
  useEffect(() => {
    if (viewer) latest.current(viewer);
  }, [viewer]);
  if (error) return <p className="grid h-full place-items-center p-8 text-center text-quiet">3D view needs graphics support that isn't available right now. History and restore still work.</p>;
  return (
    <div className="relative h-full min-h-0 overflow-hidden">
      <div ref={host} className="absolute inset-0" />
      {children}
      {viewer && (
        <div className="absolute bottom-3 left-3 flex items-center gap-0.5 rounded-control border bg-frame p-0.5">
          <Button kind="ghost" className="h-6 px-1.5" title="Show everything" aria-label="Show everything" onClick={() => viewer.fit()}><Icon name="fit" /></Button>
          {(["perspective", "top", "front", "right"] as const).map((k) => (
            <Button key={k} kind="ghost" className="h-6 px-2" onClick={() => viewer.look(k)}>{k[0].toUpperCase() + k.slice(1)}</Button>
          ))}
          {tools}
        </div>
      )}
    </div>
  );
}
