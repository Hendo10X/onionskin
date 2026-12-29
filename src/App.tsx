import { listen, TauriEvent } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FileRef } from "./engine/client";
import { api, messageOf, type Found, type Project, type Settings, type Snapshot, type Trouble } from "./lib/api";
import { baseName, when } from "./lib/format";
import { applyTheme } from "./lib/theme";
import { CompareScreen } from "./screens/Compare";
import { ProjectScreen } from "./screens/Project";
import { RecoverScreen } from "./screens/Recover";
import { SettingsScreen } from "./screens/Settings";
import { FileChooser, Welcome } from "./screens/Setup";
import { StatusButton, StatusDialog, StatusToast, useCopyStatus, useProtection } from "./Status";
import { TitleBar } from "./TitleBar";
import { Button, cx, Icon, Notice } from "./ui";

type View = { at: "project" } | { at: "recover" } | { at: "settings" } | { at: "setup"; found: Found; project?: Project } | { at: "compare"; old: FileRef; next: FileRef };

export function App() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [history, setHistory] = useState<{ project: string; list: Snapshot[] } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>({ at: "project" });
  const [error, setError] = useState<string | null>(null);
  const [restored, setRestored] = useState<{ path: string; folder: boolean } | null>(null);
  const [dropping, setDropping] = useState(false);
  const [copy, loadCopy] = useCopyStatus();
  const [details, setDetails] = useState(false);
  const now = useProtection(projects, trouble, copy);

  const project = projects?.find((p) => p.id === current) ?? projects?.[0];
  const id = project?.id;

  const loadProjects = useCallback(() => api.projects().then(setProjects, () => setProjects([])), []);
  const loadHistory = useCallback(async () => {
    if (!id) return setHistory(null);
    try {
      setHistory({ project: id, list: await api.snapshots(id) });
    } catch (e) {
      setError(messageOf(e));
    }
  }, [id]);

  const choose = useCallback(async (path?: string | null) => {
    setError(null);
    try {
      const folder = path ?? (await api.pickFolder());
      if (folder) setView({ at: "setup", found: await api.scanFolder(folder) });
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  useEffect(() => {
    void loadProjects();
    void api.settings().then(setSettings);
    const status = () => void api.status().then(setTrouble);
    status();
    const stops = [
      listen("projects-changed", loadProjects),
      listen("status-changed", status),
      listen("settings-changed", () => void api.settings().then(setSettings)),
      listen(TauriEvent.DRAG_ENTER, () => setDropping(true)),
      listen(TauriEvent.DRAG_LEAVE, () => setDropping(false)),
      listen<{ paths: string[] }>(TauriEvent.DRAG_DROP, ({ payload }) => {
        setDropping(false);
        if (payload.paths[0]) void choose(payload.paths[0]);
      }),
    ];
    // A folder may have come back, such as a drive that was plugged in again.
    window.addEventListener("focus", loadProjects);
    return () => {
      window.removeEventListener("focus", loadProjects);
      for (const s of stops) void s.then((stop) => stop());
    };
  }, []);
  useEffect(() => {
    void loadHistory();
    const stop = listen<string>("history-changed", ({ payload }) => {
      if (payload === id) void loadHistory();
      void loadProjects();
    });
    return () => void stop.then((s) => s());
  }, [id, loadHistory]);

  useEffect(() => void (settings && applyTheme(settings.theme)), [settings?.theme]);

  const open = (p: Project) => {
    setCurrent(p.id);
    setSelected(null);
    setView({ at: "project" });
  };
  const relocate = async (p: Project) => {
    try {
      const folder = await api.pickFolder();
      if (!folder) return;
      await api.relocate(p.id, folder);
      setError(null);
      await loadProjects();
    } catch (e) {
      setError(messageOf(e));
    }
  };

  // Wait for everything the first screen depends on, so the wrong one never flashes by.
  if (!projects || !settings || !trouble) return <div className="h-full bg-ground" />;
  const list = history && history.project === id ? history.list : null;
  const title = view.at === "recover" ? "Recover" : view.at === "settings" ? "Settings" : view.at === "setup" ? view.found.name : (project?.name ?? "Onionskin");

  let main;
  if (view.at === "recover")
    main = (
      <RecoverScreen
        existing={projects.length > 0 || !!trouble.damaged}
        onCancel={() => setView({ at: projects.length ? "settings" : "project" })}
        onDone={() => {
          setCurrent(null);
          setSelected(null);
          setView({ at: "project" });
        }}
      />
    );
  else if (trouble.damaged)
    main = (
      <div className="grid h-full place-items-center p-8">
        <div className="max-w-[440px]">
          <h1 className="text-[20px] font-semibold tracking-[-0.01em]">The history can't be opened</h1>
          <p className="mt-2 text-quiet">{trouble.damaged} Your model files aren't affected, and nothing has been deleted.</p>
          <p className="mt-3 text-quiet">
            Recording is paused. To keep a chance of recovering it, copy this folder somewhere safe before doing anything else: <span className="select-text break-all text-text">{settings.dataFolder}</span>
          </p>
          <p className="mt-5 text-quiet">If you kept a second copy, you can go back to it. This history will be set aside, not deleted.</p>
          <Button kind="primary" className="mt-3" onClick={() => setView({ at: "recover" })}>Recover from a second copy</Button>
        </div>
      </div>
    );
  else if (view.at === "setup")
    main = (
      <FileChooser
        key={view.found.path}
        found={view.found}
        project={view.project}
        onCancel={() => setView({ at: view.project ? "settings" : "project" })}
        onDone={(p) => void loadProjects().then(() => (view.project ? setView({ at: "settings" }) : open(p)))}
      />
    );
  else if (view.at === "settings")
    main = (
      <SettingsScreen
        settings={settings}
        projects={projects}
        copy={copy}
        onCopyChanged={() => {
          setError(null);
          loadCopy();
        }}
        onRecover={() => setView({ at: "recover" })}
        onSettings={setSettings}
        onRemoved={() => void loadProjects()}
        onEditFiles={(p) => void api.scanFolder(p.path, p.extensions).then((found) => setView({ at: "setup", found, project: p }), (e) => setError(messageOf(e)))}
        onError={setError}
      />
    );
  else if (!project) main = <Welcome onChoose={() => void choose()} onRecover={() => setView({ at: "recover" })} dropping={dropping} error={error} />;
  else if (!list) main = null;
  else if (view.at === "compare")
    main = <CompareScreen snapshots={list} old={view.old} next={view.next} palette={settings.palette} onChange={(old, next) => setView({ at: "compare", old, next })} onBack={() => setView({ at: "project" })} onError={setError} />;
  else
    main = (
      <ProjectScreen
        key={project.id}
        project={project}
        snapshots={list}
        selected={selected}
        onSelect={setSelected}
        onCompare={(old, next) => setView({ at: "compare", old, next })}
        onRestored={(path, folder) => setRestored({ path, folder })}
        onChanged={() => void loadHistory()}
        onError={setError}
      />
    );

  const side = projects.length > 0 && !trouble.damaged && view.at !== "compare" && view.at !== "recover";
  const status = now && copy && view.at !== "recover" && {
    now,
    projects,
    trouble,
    copy,
    onFind: (p: Project) => void relocate(p),
    onSetUp: () => setView({ at: "settings" }),
  };
  return (
    <div className="flex h-full flex-col">
      <TitleBar title={title}>{status && <StatusButton now={status.now} onOpen={() => setDetails(true)} />}</TitleBar>
      {status && details && <StatusDialog {...status} onClose={() => setDetails(false)} />}
      {error && projects.length > 0 && <Notice tone="danger" action={<Button onClick={() => setError(null)}>Dismiss</Button>}>{error}</Notice>}
      {project && !settings.autostartAsked && view.at === "project" && (
        <div className="flex items-center gap-3 border-b bg-raised px-4 py-2">
          <p className="min-w-0 flex-1">Start Onionskin with Windows? It sits in the tray, so no save is missed.</p>
          {[true, false].map((autostart) => (
            <Button key={String(autostart)} kind={autostart ? "primary" : "normal"} onClick={() => void api.setSettings({ ...settings, autostart, autostartAsked: true }).then(setSettings, (e) => setError(messageOf(e)))}>
              {autostart ? "Start with Windows" : "Not now"}
            </Button>
          ))}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {side && (
          <nav aria-label="Projects" className="flex w-[196px] shrink-0 flex-col border-r bg-frame p-2">
            <ul className="min-h-0 flex-1 overflow-y-auto">
              {projects.map((p) => (
                <li key={p.id}>
                  <button type="button" aria-current={p.id === id && view.at === "project" ? "page" : undefined} onClick={() => open(p)} className={cx("block w-full rounded-control px-2.5 py-1.5 text-left", p.id === id && view.at === "project" ? "bg-active" : "hover:bg-hover")}>
                    <span className="block truncate">{p.name}</span>
                    <span className={cx("block truncate text-small", p.available ? "text-quiet" : "text-warn")}>{p.available ? (p.lastSavedAt ? when(p.lastSavedAt) : "Nothing saved yet") : "Folder not found"}</span>
                  </button>
                </li>
              ))}
            </ul>
            <Button kind="ghost" className="justify-start px-2.5" onClick={() => void choose()}><Icon name="plus" /> Add project</Button>
            <Button kind="ghost" aria-current={view.at === "settings" ? "page" : undefined} className={cx("justify-start px-2.5", view.at === "settings" && "bg-active !text-text")} onClick={() => setView({ at: "settings" })}><Icon name="gear" /> Settings</Button>
          </nav>
        )}
        <main className={cx("relative min-w-0 flex-1", dropping && projects.length > 0 && "outline-2 -outline-offset-2 outline-accent")}>
          {main}
          <div className="pointer-events-none absolute bottom-[60px] right-3 z-30 flex flex-col gap-2 [&>*]:pointer-events-auto">
            {status && view.at !== "setup" && <StatusToast {...status} onOpen={() => setDetails(true)} />}
            {restored && <Restored {...restored} onClose={() => setRestored(null)} onError={setError} />}
          </div>
        </main>
      </div>
    </div>
  );
}

function Restored({ path, folder, onClose, onError }: { path: string; folder: boolean; onClose: () => void; onError: (m: string) => void }) {
  const focus = useRef<HTMLButtonElement>(null);
  useEffect(() => focus.current?.focus(), [path]);
  const go = (reveal: boolean) => void api.openRestored(path, reveal).then(onClose, (e) => onError(messageOf(e)));
  return (
    <div role="status" className="toast w-[320px] rounded-float border border-control bg-raised p-4">
      <p className="font-semibold">{folder ? "Version restored" : "Copy restored"}</p>
      <p className="mt-1 break-words text-quiet">{baseName(path)} matches the saved original exactly. Your current {folder ? "files weren't" : "file wasn't"} touched.</p>
      <div className="mt-3 flex justify-end gap-2">
        <Button onClick={onClose}>Close</Button>
        {!folder && <Button onClick={() => go(true)}>Show in folder</Button>}
        <Button ref={focus} kind="primary" onClick={() => go(false)}>{folder ? "Open folder" : "Open copy"}</Button>
      </div>
    </div>
  );
}
