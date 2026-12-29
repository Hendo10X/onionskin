import { useEffect, useState } from "react";
import { api } from "./api";

/** Kept beside the cached scenes, under a number no compare engine will use. */
const KIND = -1;
const made = new Map<string, string>();
const waiting = new Set<() => void>();

function remember(hash: string, blob: Blob) {
  const old = made.get(hash);
  if (old) URL.revokeObjectURL(old);
  made.set(hash, URL.createObjectURL(blob));
  for (const tell of waiting) tell();
}

export async function saveThumb(hash: string, blob: Blob) {
  remember(hash, blob);
  await api.putScene(hash, KIND, new Uint8Array(await blob.arrayBuffer())).catch(() => {});
}

/** The small picture made the first time a model was opened here, or null if it hasn't been yet. */
export function useThumb(hash: string | undefined) {
  const [url, setUrl] = useState(hash ? made.get(hash) : undefined);
  useEffect(() => {
    if (!hash) return;
    const tell = () => setUrl(made.get(hash));
    waiting.add(tell);
    tell();
    if (!made.has(hash)) void api.getScene(hash, KIND).then((b) => b.byteLength && !made.has(hash) && remember(hash, new Blob([b], { type: "image/webp" })), () => {});
    return () => void waiting.delete(tell);
  }, [hash]);
  return url;
}
