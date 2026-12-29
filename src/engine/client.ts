import { api, messageOf } from "../lib/api";
import { compare } from "./compare";
import { decodeScene, encodeScene } from "./scenefile";
import { ENGINE_VERSION, type CompareResult, type Scene } from "./types";
import type { Reading } from "./read";
import type { Reply } from "./worker";

/** One saved state of one file. */
export interface FileRef {
  snapshot: string;
  path: string;
  hash: string;
  size: number;
}

export type Progress = (text: string, part: number) => void;

/** Above this, two files are read one after the other so they don't need memory at the same time. */
const TOGETHER = 250_000_000;

/** A fresh worker each time: a bad file can't hurt the app, and its memory is all given back. */
function readFile(bytes: ArrayBuffer, progress: (part: number) => void, signal: AbortSignal) {
  return new Promise<Reading>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const stop = () => {
      worker.terminate();
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      stop();
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel);
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (data.type === "progress") return progress(data.part);
      stop();
      if (data.type === "done") resolve(data.reading);
      else reject(new Error(data.message));
    };
    worker.onerror = () => {
      stop();
      reject(new Error("This model couldn't be opened here. Its history and restore still work."));
    };
    worker.postMessage(bytes, [bytes]);
  });
}

const cached = (f: FileRef) => api.getScene(f.hash, ENGINE_VERSION).then(decodeScene, () => null);
const keep = (f: FileRef, s: Scene) => void api.putScene(f.hash, ENGINE_VERSION, encodeScene(s)).catch(() => {});

export async function openScene(file: FileRef, progress: Progress, signal: AbortSignal): Promise<Scene> {
  const ready = await cached(file);
  signal.throwIfAborted();
  if (ready) return ready;
  progress("Getting the saved file", 0);
  const bytes = await api.readFile(file.snapshot, file.path);
  signal.throwIfAborted();
  progress("Reading the file", 0);
  const { scene } = await readFile(bytes, (part) => progress("Reading the file", part), signal);
  keep(file, scene);
  return scene;
}

export interface Comparison {
  old: Scene;
  new: Scene;
  result: CompareResult;
}

export async function openCompare(old: FileRef, next: FileRef, progress: Progress, signal: AbortSignal): Promise<Comparison> {
  const [result, a, b] = await Promise.all([api.getCompare(old.hash, next.hash, ENGINE_VERSION), cached(old), cached(next)]);
  signal.throwIfAborted();
  if (result && a && b) return { old: a, new: b, result: JSON.parse(result) };
  const parts = [0, 0];
  const text = "Reading both files";
  progress(text, 0);
  // If either file fails, stop reading the other one too.
  const both = new AbortController();
  const either = AbortSignal.any([signal, both.signal]);
  const open = async (f: FileRef, i: number) => {
    const bytes = await api.readFile(f.snapshot, f.path);
    return readFile(bytes, (part) => {
      parts[i] = part;
      progress(text, (parts[0] + parts[1]) / 2);
    }, either);
  };
  try {
    const first = open(old, 0);
    if (old.size + next.size > TOGETHER) await first;
    const [x, y] = await Promise.all([first, open(next, 1)]);
    const found = compare(x, y);
    void api.putCompare(old.hash, next.hash, ENGINE_VERSION, JSON.stringify(found)).catch(() => {});
    keep(old, x.scene);
    keep(next, y.scene);
    return { old: x.scene, new: y.scene, result: found };
  } finally {
    both.abort();
  }
}

export const isCancel = (e: unknown) => e instanceof DOMException && e.name === "AbortError";
export { messageOf };
