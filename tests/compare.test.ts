import { describe, expect, it } from "vitest";
import { compare } from "../src/engine/compare";
import { read } from "../src/engine/read";
import { build, edit, house, id, rhino, type Spec } from "./models";

const open = (s: Spec) => read(rhino, build(s));
const base = open(house);

/** Changes as "status id kinds", in a fixed order. */
function diff(next: Spec, from = base) {
  const b = open(next);
  const r = compare(from, b);
  const n = (i?: string) => (i ? Number(i.slice(-12)) : undefined);
  return {
    list: r.changes.map((c) => ({
      status: c.status,
      old: n(c.old === undefined ? undefined : from.scene.objects[c.old].id),
      new: n(c.new === undefined ? undefined : b.scene.objects[c.new].id),
      kinds: c.kinds,
      details: c.details,
    })),
    unchanged: r.unchanged.length,
    notes: r.notes,
  };
}

describe("reading", () => {
  it("lists every top-level object and draws what it can", () => {
    expect(base.scene.objects.map((o) => o.id)).toEqual(house.items.map((i) => id(i.id)));
    expect(base.scene.objects.map((o) => o.type)).toEqual(["Solid", "Solid", "Solid", "Mesh", "Curve", "Curve", "Block", "Block", "Text dot", "Point"]);
    expect(base.scene.objects.filter((o) => o.missing).map((o) => o.type)).toEqual(["Text dot"]);
    expect(base.scene.units).toBe("mm");
    expect(base.scene.layers.map((l) => l.visible)).toEqual([true, true, false]);
  });
  it("shares one block's geometry between its copies", () => {
    const [a, b] = base.scene.objects.filter((o) => o.type === "Block");
    expect(a.parts[0].geom).toBe(b.parts[0].geom);
    expect(a.parts[0].matrix).not.toEqual(b.parts[0].matrix);
  });
  it("says so when solids have no display mesh", () => {
    const s = open({ items: [{ id: 1, kind: "bare" }, { id: 2, kind: "solid" }, { id: 3, kind: "block" }], bareBlock: true }).scene;
    expect(s.objects.map((o) => o.missing)).toEqual(["no-mesh", undefined, "no-mesh"]);
    const b = s.objects[0].bounds!;
    expect(b.min.map((v, k) => v + s.origin[k])).toEqual([0, 0, 0]);
    expect(b.max.map((v, k) => v + s.origin[k])).toEqual([1000, 200, 3000]);
  });
  it("rejects a file that isn't a model", () => {
    expect(() => read(rhino, new Uint8Array(5000).fill(7))).toThrow(/couldn't be read/);
  });
});

describe("comparing", () => {
  it("finds nothing when nothing changed", () => {
    expect(diff(house)).toEqual({ list: [], unchanged: 10, notes: [] });
  });
  it("finds nothing when a file is opened and saved again", () => {
    const doc = rhino.File3dm.fromByteArray(build(house));
    const again = read(rhino, doc.toByteArray());
    expect(compare(base, again).changes).toEqual([]);
  });
  it("one moved object", () => {
    for (const n of [1, 3, 4, 5, 6, 7, 8, 10]) {
      const at = [...(house.items[n - 1].at ?? [0, 0, 0])] as [number, number, number];
      at[0] += 1200;
      const d = diff(edit({ [n]: { at } }));
      expect(d.list, `object ${n}`).toEqual([{ status: "changed", old: n, new: n, kinds: ["position"], details: ["Moved 1,200 mm"] }]);
    }
  });
  it("a moved or resized ball", () => {
    const ball = (x: number, r: number): Spec => ({ items: [{ id: 1, kind: "ball", at: [x, 0, 0], size: [r, r, r] }] });
    const from = open(ball(0, 500));
    expect(diff(ball(750, 500), from).list).toMatchObject([{ kinds: ["position"], details: ["Moved 750 mm"] }]);
    expect(diff(ball(0, 600), from).list).toMatchObject([{ kinds: ["shape"] }]);
  });
  it("one rotated object", () => {
    for (const n of [1, 4, 7]) expect(diff(edit({ [n]: { turn: 0.3 } })).list).toMatchObject([{ status: "changed", new: n, kinds: ["position"], details: ["Rotated or mirrored"] }]);
  });
  it("one deleted and one added object", () => {
    const d = diff(edit({ 2: null }, [{ id: 50, kind: "solid", at: [-9000, 0, 0] }]));
    expect(d.list).toMatchObject([{ status: "deleted", old: 2 }, { status: "added", new: 50 }]);
    expect(d.unchanged).toBe(9);
  });
  it("one redrawn object is replaced, not deleted and added", () => {
    const d = diff(edit({ 2: null }, [{ id: 51, kind: "solid", at: [5005, 0, 0] }]));
    expect(d.list).toMatchObject([{ status: "replaced", old: 2, new: 51 }]);
  });
  it("one layer change is not a shape change", () => {
    expect(diff(edit({ 1: { layer: 1 } })).list).toEqual([{ status: "changed", old: 1, new: 1, kinds: ["layer"], details: ["Layer changed from Walls to Stairs"] }]);
  });
  it("one shape change", () => {
    expect(diff(edit({ 1: { size: [1000, 200, 3500] } })).list).toEqual([
      { status: "changed", old: 1, new: 1, kinds: ["shape"], details: ["Shape changed: 3,500 mm tall, was 3,000 mm"] },
    ]);
    expect(diff(edit({ 4: { size: [1000, 250, 3000] } })).list[0].kinds).toEqual(["shape"]);
  });
  it("name, material and color changes", () => {
    expect(diff(edit({ 1: { name: "South wall" } })).list[0]).toMatchObject({ kinds: ["name"], details: ["Renamed from North wall to South wall"] });
    expect(diff(edit({ 1: { material: 0 } })).list[0]).toMatchObject({ kinds: ["material"], details: ["Material changed from the layer's material to Brick"] });
    expect(diff(edit({ 1: { color: 0xff0000 } })).list[0]).toMatchObject({ kinds: ["color"] });
  });
  it("several changes to one object at once", () => {
    expect(diff(edit({ 4: { layer: 0, name: "Main stair", at: [2000, 2500, 0] } })).list[0].kinds).toEqual(["position", "layer", "name"]);
  });
  it("one block edit marks each copy", () => {
    const d = diff(edit({}, [], { blockHeight: 2400 }));
    expect(d.list).toMatchObject([7, 8].map((n) => ({ status: "changed", new: n, kinds: ["block"], details: ["Block Door was edited"] })));
  });
  it("text edits", () => {
    expect(diff(edit({ 9: { name: "Checked" } })).list[0].new).toBe(9);
  });
  it("a renamed layer is a note, not a change to everything on it", () => {
    const d = diff({ ...house, layers: [{ name: "Outer walls" }, { name: "Stairs" }, { name: "Site", visible: false }] });
    expect(d.list).toEqual([]);
    expect(d.notes).toEqual(["Layer Walls was renamed to Outer walls"]);
  });
  it("a file with no display meshes still compares", () => {
    const bare = (h: number): Spec => ({ items: [{ id: 1, kind: "bare", size: [1000, 200, h] }, { id: 2, kind: "bare", at: [4000, 0, 0] }] });
    const d = diff(bare(3200), open(bare(3000)));
    expect(d.list).toMatchObject([{ status: "changed", new: 1, kinds: ["shape"] }]);
    expect(d.unchanged).toBe(1);
  });
  it("works far from the origin", () => {
    const far = (x: number): Spec => ({ items: [{ id: 1, kind: "solid", at: [5_000_000 + x, 3_000_000, 0] }, { id: 2, kind: "solid", at: [5_009_000, 3_000_000, 0] }] });
    const a = open(far(0));
    expect(Math.max(...a.scene.floats.map(Math.abs))).toBeLessThan(20_000);
    expect(diff(far(5), a).list).toMatchObject([{ new: 1, kinds: ["position"], details: ["Moved 5 mm"] }]);
  });
});
