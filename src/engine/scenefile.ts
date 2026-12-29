import type { Scene } from "./types";

const MAGIC = 0x4e4b5331;

/** One block of bytes: a short JSON header, then the raw numbers. */
export function encodeScene(scene: Scene): Uint8Array {
  const { floats, indices, ...rest } = scene;
  const head = new TextEncoder().encode(JSON.stringify(rest));
  const start = 16 + Math.ceil(head.length / 4) * 4;
  const out = new Uint8Array(start + floats.byteLength + indices.byteLength);
  new Uint32Array(out.buffer, 0, 4).set([MAGIC, head.length, floats.length, indices.length]);
  out.set(head, 16);
  new Float32Array(out.buffer, start, floats.length).set(floats);
  new Uint32Array(out.buffer, start + floats.byteLength, indices.length).set(indices);
  return out;
}

/** Null if the bytes are empty, cut short or something else entirely. */
export function decodeScene(buffer: ArrayBuffer): Scene | null {
  if (buffer.byteLength < 16) return null;
  const [magic, headLength, nf, ni] = new Uint32Array(buffer, 0, 4);
  const start = 16 + Math.ceil(headLength / 4) * 4;
  if (magic !== MAGIC || buffer.byteLength !== start + (nf + ni) * 4) return null;
  try {
    const rest = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 16, headLength)));
    return { ...rest, floats: new Float32Array(buffer, start, nf), indices: new Uint32Array(buffer, start + nf * 4, ni) };
  } catch {
    return null;
  }
}
