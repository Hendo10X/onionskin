import rhino3dm from "rhino3dm";
import type { Rhino } from "../src/engine/read";

export const rhino: Rhino = await (rhino3dm as any)();

/** Stable IDs, so the same object can appear in two files. */
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export type Item = {
  id: number;
  layer?: number;
  name?: string;
  hidden?: boolean;
  color?: number;
  material?: number;
  at?: [number, number, number];
  size?: [number, number, number];
  turn?: number;
  kind: "box" | "solid" | "bare" | "curve" | "polyline" | "text" | "point" | "extrusion" | "block" | "ball";
};

export interface Spec {
  items: Item[];
  layers?: { name: string; visible?: boolean; id?: number }[];
  /** Height of the box inside the block. */
  blockHeight?: number;
  /** Leave out display meshes inside the block. */
  bareBlock?: boolean;
}

const v = (x: number, y: number, z: number) => ({ X: x, Y: y, Z: z });

function boxMesh([x, y, z]: number[], [w, d, h]: number[]) {
  const m = new rhino.Mesh();
  const corners = [[0, 0, 0], [w, 0, 0], [w, d, 0], [0, d, 0], [0, 0, h], [w, 0, h], [w, d, h], [0, d, h]];
  for (const c of corners) m.vertices.add(x + c[0], y + c[1], z + c[2]);
  for (const f of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) m.faces.addFace(f[0], f[1], f[2], f[3]);
  m.normals.computeNormals();
  return m;
}

function solid(at: number[], size: number[], meshed: boolean) {
  const brep = rhino.Brep.createFromBox({ Min: v(at[0], at[1], at[2]), Max: v(at[0] + size[0], at[1] + size[1], at[2] + size[2]) });
  if (meshed) {
    for (let i = 0; i < brep.faces.count; i++) {
      const f = brep.faces.get(i);
      const n = f.underlyingSurface().toNurbsSurface().points;
      const m = new rhino.Mesh();
      for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
        const p = n.getControlPoint(a, b);
        m.vertices.add(p.X, p.Y, p.Z);
      }
      m.faces.addFace(0, 1, 2, 3);
      m.normals.computeNormals();
      f.setMesh(rhino.MeshType.Render, m);
    }
  }
  return brep;
}

const transform = ([x, y, z]: number[], turn = 0) => {
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  return { M00: c, M01: -s, M02: 0, M03: x, M10: s, M11: c, M12: 0, M13: y, M20: 0, M21: 0, M22: 1, M23: z, M30: 0, M31: 0, M32: 0, M33: 1 };
};

export function build(spec: Spec): Uint8Array {
  const doc = new rhino.File3dm();
  doc.settings.modelUnitSystem = rhino.UnitSystem.Millimeters;
  const layers = spec.layers ?? [{ name: "Walls" }, { name: "Stairs" }, { name: "Site", visible: false }];
  layers.forEach((l, i) => {
    const layer = new rhino.Layer();
    layer.name = l.name;
    layer.id = id(9000 + (l.id ?? i));
    layer.color = { r: 200, g: 120 + i * 20, b: 80, a: 255 };
    layer.isVisible = l.visible !== false;
    doc.layers.add(layer);
  });
  for (const name of ["Brick", "Glass"]) {
    const m = new rhino.Material();
    m.name = name;
    doc.materials.add(m);
  }
  let block = -1;
  if (spec.items.some((i) => i.kind === "block")) {
    const size = [900, 50, spec.blockHeight ?? 2100];
    const g = spec.bareBlock ? solid([0, 0, 0], size, false) : boxMesh([0, 0, 0], size);
    block = doc.instanceDefinitions.add("Door", "", v(0, 0, 0), [g], [new rhino.ObjectAttributes()]);
  }
  for (const it of spec.items) {
    const at = it.at ?? [0, 0, 0];
    const size = it.size ?? [1000, 200, 3000];
    const a = new rhino.ObjectAttributes();
    a.objectId = id(it.id);
    a.layerIndex = it.layer ?? 0;
    if (it.name) a.name = it.name;
    if (it.hidden) a.visible = false;
    if (it.color !== undefined) {
      a.colorSource = rhino.ObjectColorSource.ColorFromObject;
      a.objectColor = { r: it.color >> 16, g: (it.color >> 8) & 255, b: it.color & 255, a: 255 };
    }
    if (it.material !== undefined) {
      a.materialSource = rhino.ObjectMaterialSource.MaterialFromObject;
      a.materialIndex = it.material;
    }
    let g: any;
    if (it.kind === "box") {
      g = boxMesh([0, 0, 0], size);
      g.transform(transform(at, it.turn));
    } else if (it.kind === "solid" || it.kind === "bare") {
      g = solid(at, size, it.kind === "solid");
      if (it.turn) g.transform(transform([0, 0, 0], it.turn));
    } else if (it.kind === "curve") g = new rhino.Circle(v(at[0], at[1], at[2]), size[0]);
    else if (it.kind === "polyline") g = new rhino.PolylineCurve([v(at[0], at[1], at[2]), v(at[0] + size[0], at[1], at[2]), v(at[0] + size[0], at[1] + size[1], at[2])]);
    else if (it.kind === "extrusion") {
      const p = new rhino.PolylineCurve([v(at[0], at[1], 0), v(at[0] + size[0], at[1], 0), v(at[0] + size[0], at[1] + size[1], 0), v(at[0], at[1] + size[1], 0), v(at[0], at[1], 0)]);
      g = rhino.Extrusion.create(p, size[2], true);
      g.setMesh(boxMesh(at, size), rhino.MeshType.Render);
    }
    if (it.kind === "ball") doc.objects.addSphere(new rhino.Sphere(v(at[0], at[1], at[2]), size[0]), a);
    else if (it.kind === "curve") doc.objects.addCircle(g, a);
    else if (it.kind === "polyline") doc.objects.addCurve(g, a);
    else if (it.kind === "text") doc.objects.addTextDot(it.name ?? "Note", v(at[0], at[1], at[2]), a);
    else if (it.kind === "point") doc.objects.addPoint(v(at[0], at[1], at[2]), a);
    else if (it.kind === "block") doc.objects.addInstanceObject(block, transform(at, it.turn), a);
    else if (it.kind === "extrusion") doc.objects.addExtrusion(g, a);
    else if (it.kind === "box") doc.objects.addMesh(g, a);
    else doc.objects.addBrep(g, a);
  }
  return doc.toByteArray();
}

export const house: Spec = {
  items: [
    { id: 1, kind: "solid", name: "North wall" },
    { id: 2, kind: "solid", at: [5000, 0, 0] },
    { id: 3, kind: "extrusion", at: [0, 5000, 0], name: "Slab", size: [6000, 4000, 300] },
    { id: 4, kind: "box", layer: 1, at: [2000, 2000, 0], name: "Stair" },
    { id: 5, kind: "curve", layer: 1, at: [3000, 3000, 0], size: [500, 0, 0] },
    { id: 6, kind: "polyline", at: [0, -2000, 0], size: [4000, 1000, 0] },
    { id: 7, kind: "block", at: [1000, 0, 0] },
    { id: 8, kind: "block", at: [7000, 0, 0], turn: 1 },
    { id: 9, kind: "text", at: [0, 0, 4000], name: "Check height" },
    { id: 10, kind: "point", layer: 2, at: [9000, 9000, 0] },
  ],
};

/** The house with some objects altered, dropped or added. */
export function edit(change: Record<number, Partial<Item> | null>, add: Item[] = [], more: Partial<Spec> = {}): Spec {
  const items = house.items.filter((i) => change[i.id] !== null).map((i) => ({ ...i, ...change[i.id] }));
  return { ...house, ...more, items: [...items, ...add] };
}
