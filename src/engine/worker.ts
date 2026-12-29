/// <reference lib="webworker" />
import rhino3dm from "rhino3dm";
import wasmUrl from "rhino3dm/rhino3dm.wasm?url";
import { read, ReadError, type Reading, type Rhino } from "./read";

export type Reply = { type: "progress"; part: number } | { type: "done"; reading: Reading } | { type: "failed"; message: string };

const post = (m: Reply, transfer: Transferable[] = []) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m, transfer);

/** Reads one file, then is thrown away. */
self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const rhino: Rhino = await (rhino3dm as any)({ locateFile: () => wasmUrl });
    // Opening the file is about half the work, and can't report how far it has got.
    const reading = read(rhino, new Uint8Array(data), (n, of) => post({ type: "progress", part: 0.5 + (of ? n / of : 1) * 0.5 }));
    const { floats, indices } = reading.scene;
    post({ type: "done", reading }, [floats.buffer as ArrayBuffer, indices.buffer as ArrayBuffer, ...reading.prints.map((p) => p.points.buffer as ArrayBuffer)]);
  } catch (e) {
    const memory = e instanceof RangeError || /memory|abort/i.test(String(e));
    post({
      type: "failed",
      message: e instanceof ReadError ? e.message : memory ? "This model is too large to show here. Its history and restore still work." : "Something in this file couldn't be read. Its history and restore still work.",
    });
  }
};
