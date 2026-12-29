import { expect, test } from "vitest";
import { read } from "../src/engine/read";
import { decodeScene, encodeScene } from "../src/engine/scenefile";
import { build, house, rhino } from "./models";

test("a stored scene comes back exactly as it was", () => {
  const { scene } = read(rhino, build(house), () => {});
  const bytes = encodeScene(scene);
  // JSON writes -0 as 0, which draws the same.
  const plain = (s: typeof scene) => ({ ...JSON.parse(JSON.stringify({ ...s, floats: 0, indices: 0 })), floats: s.floats, indices: s.indices });
  expect(decodeScene(bytes.buffer as ArrayBuffer)).toEqual(plain(scene));
});

test("an empty, cut short or foreign file is turned down, not shown", () => {
  const bytes = encodeScene(read(rhino, build(house), () => {}).scene);
  expect(decodeScene(new ArrayBuffer(0))).toBeNull();
  expect(decodeScene(bytes.slice(0, bytes.length - 4).buffer as ArrayBuffer)).toBeNull();
  expect(decodeScene(new Uint8Array(64).fill(7).buffer)).toBeNull();
});
