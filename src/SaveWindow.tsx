import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { api, messageOf, type Project } from "./lib/api";
import { useSave } from "./screens/Project";
import { Button, Select } from "./ui";

/** Opened by the global shortcut, over whatever app is in use. */
export function SaveWindow() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [id, setId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const close = () => void getCurrentWindow().close();
  useEffect(() => {
    api.projects().then((all) => {
      // Most recently saved first: almost always the one being worked on.
      const here = all.filter((p) => p.available).sort((a, b) => (b.lastSavedAt ?? 0) - (a.lastSavedAt ?? 0));
      setProjects(here);
      setId(here[0]?.id ?? "");
    }, (e) => setError(messageOf(e)));
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const { body, busy, save } = useSave(projects?.find((p) => p.id === id), close);
  return (
    <div className="flex h-full flex-col border border-control bg-raised p-5">
      <div data-tauri-drag-region className="mb-3 flex items-center gap-3">
        <h1 className="pointer-events-none flex-1 text-title font-semibold">Save version</h1>
        {!!projects && projects.length > 1 && (
          <Select aria-label="Project" className="max-w-[200px]" value={id} onChange={(e) => setId(e.target.value)}>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        )}
        {projects?.length === 1 && <span className="pointer-events-none truncate text-quiet">{projects[0].name}</span>}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">{id ? body : <p className="text-quiet">{error ?? (projects ? "Add a project folder in Onionskin first." : "")}</p>}</div>
      <div className="flex justify-end gap-2 pt-4">
        <Button onClick={close}>Cancel</Button>
        <Button kind="primary" onClick={save} disabled={!id || busy}>{busy ? "Saving…" : "Save version"}</Button>
      </div>
    </div>
  );
}
