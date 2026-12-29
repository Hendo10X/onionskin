import type { Bounds, Geom, Missing, Part, Scene, SceneLayer, SceneObject } from "./types";

// The package's types describe a namespace, so the loaded module is typed loosely here.
export type Rhino = any;

/** Everything needed to tell whether an object changed. Never leaves the worker. */
export interface Fingerprint {
  /** Defines the shape: anything here that isn't a coordinate (counts, degrees, weights). */
  form: string;
  /** Defining points in model space, in a fixed order. */
  points: Float64Array;
  layerId: string;
  layerPath: string;
  name: string;
  material: string;
  color: string;
  block?: { id: string; name: string; content: string };
}

export interface Reading {
  scene: Scene;
  prints: Fingerprint[];
}

export class ReadError extends Error {}

const FNV = 0x01000193;

class Hash {
  a = 0x811c9dc5;
  b = 0x9e3779b9;
  private f = new Float64Array(1);
  private u = new Uint32Array(this.f.buffer);
  int(n: number) {
    this.a = Math.imul(this.a ^ n, FNV);
    this.b = Math.imul(this.b ^ (n + 0x7ed55d16), 0x85ebca6b);
    this.b ^= this.b >>> 13;
  }
  num(n: number) {
    this.f[0] = n === 0 ? 0 : n; // -0 and 0 are the same place
    this.int(this.u[0]);
    this.int(this.u[1]);
  }
  text(s: string) {
    for (let i = 0; i < s.length; i++) this.int(s.charCodeAt(i));
    this.int(-1);
  }
  get value() {
    return (this.a >>> 0).toString(36) + (this.b >>> 0).toString(36);
  }
}

/** Nine digits is far finer than any edit, and hides rounding from a save. */
const steady = (n: number) => Number(n.toPrecision(9));

class Points {
  private data = new Float64Array(64);
  length = 0;
  push(x: number, y: number, z: number) {
    if (this.length + 3 > this.data.length) {
      const bigger = new Float64Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.length++] = x;
    this.data[this.length++] = y;
    this.data[this.length++] = z;
  }
  done() {
    return this.data.slice(0, this.length);
  }
}

class Buffers {
  floats = new Float32Array(1 << 16);
  indices = new Uint32Array(1 << 16);
  nf = 0;
  ni = 0;
  geoms: Geom[] = [];

  private grow<T extends Float32Array | Uint32Array>(a: T, need: number): T {
    if (need <= a.length) return a;
    const bigger = new (a.constructor as any)(Math.max(need, a.length * 2)) as T;
    bigger.set(a as any);
    return bigger;
  }
  add(kind: Geom["kind"], pos: ArrayLike<number>, index: ArrayLike<number>, normal: ArrayLike<number> | null, origin: number[]) {
    const n = pos.length;
    this.floats = this.grow(this.floats, this.nf + n + (normal ? n : 0));
    this.indices = this.grow(this.indices, this.ni + index.length);
    const geom: Geom = { kind, pos: this.nf, count: n / 3, normal: -1, index: this.ni, indexCount: index.length };
    for (let i = 0; i < n; i++) this.floats[this.nf + i] = pos[i] - origin[i % 3];
    this.nf += n;
    if (normal) {
      geom.normal = this.nf;
      this.floats.set(normal, this.nf);
      this.nf += n;
    }
    this.indices.set(index, this.ni);
    this.ni += index.length;
    return this.geoms.push(geom) - 1;
  }
}

const rgb = (c: { r: number; g: number; b: number } | null | undefined) => (c ? (c.r << 16) | (c.g << 8) | c.b : 0x808080);

const UNITS: Record<string, string> = {
  Millimeters: "mm", Centimeters: "cm", Meters: "m", Kilometers: "km", Inches: "in", Feet: "ft", Yards: "yd", Miles: "mi",
};

const TYPE_WORDS: Record<string, string> = {
  Brep: "Solid", Extrusion: "Solid", Surface: "Surface", Mesh: "Mesh", SubD: "SubD", Curve: "Curve", Point: "Point", PointSet: "Point cloud",
  InstanceReference: "Block", Annotation: "Text or dimension", TextDot: "Text dot", Light: "Light", Hatch: "Hatch", ClipPlane: "Clipping plane", Detail: "Layout detail",
};

export function boundsOf(points: ArrayLike<number>, into?: Bounds): Bounds | null {
  const b = into ?? { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i < points.length; i++) {
    const k = i % 3;
    if (points[i] < b.min[k]) b.min[k] = points[i];
    if (points[i] > b.max[k]) b.max[k] = points[i];
  }
  return b.min[0] <= b.max[0] ? b : null;
}


function toMatrix(t: any): number[] {
  return [t.M00, t.M10, t.M20, t.M30, t.M01, t.M11, t.M21, t.M31, t.M02, t.M12, t.M22, t.M32, t.M03, t.M13, t.M23, t.M33];
}

function multiply(a: number[], b: number[]): number[] {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

export function apply(m: number[], x: number, y: number, z: number): [number, number, number] {
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
}

/** The library's objects live in its own memory, which only `delete` gives back. */
function free(...things: any[]) {
  for (const t of things) {
    try {
      if (t && typeof t.delete === "function" && !(t.isDeleted?.() ?? false)) t.delete();
    } catch {
      /* already gone */
    }
  }
}

interface Shape {
  form: string;
  points: Float64Array;
  parts: Part[];
  bounds: Bounds | null;
  missing?: Missing;
}

interface Definition {
  name: string;
  content: string;
  members: Shape[];
}

export function read(rhino: Rhino, bytes: Uint8Array, progress: (done: number, total: number) => void = () => {}): Reading {
  let doc: any;
  try {
    doc = rhino.File3dm.fromByteArray(bytes);
  } catch {
    doc = null;
  }
  if (!doc) throw new ReadError("This file couldn't be read as a Rhino model. It may be damaged or from a newer version of Rhino.");
  try {
    return readDocument(rhino, doc, progress);
  } finally {
    free(doc);
  }
}

function readDocument(rhino: Rhino, doc: any, progress: (done: number, total: number) => void): Reading {
  const OT = rhino.ObjectType;
  const typeNames = new Map<any, string>(Object.keys(OT).filter((k) => k !== "values" && k !== "argCount").map((k) => [OT[k], k]));
  const unitName = Object.keys(rhino.UnitSystem).find((k) => rhino.UnitSystem[k] === doc.settings.modelUnitSystem) ?? "None";
  const tolerance = doc.settings.modelAbsoluteTolerance > 0 ? doc.settings.modelAbsoluteTolerance : 0.001;

  const layers: SceneLayer[] = [];
  for (let i = 0; i < doc.layers.count; i++) {
    const l = doc.layers.get(i);
    layers.push({ id: String(l.id), path: String(l.fullPath || l.name || "Default").replaceAll("::", " / "), color: rgb(l.color), visible: l.isVisible !== false });
    free(l);
  }
  if (!layers.length) layers.push({ id: "default", path: "Default", color: 0x808080, visible: true });

  const materials: { key: string; color: number }[] = [];
  for (let i = 0; i < doc.materials.count; i++) {
    const m = doc.materials.get(i);
    materials.push({ key: `${m.name || "Unnamed"}|${rgb(m.diffuseColor)}|${steady(m.transparency ?? 0)}`, color: rgb(m.diffuseColor) });
    free(m);
  }

  const buffers = new Buffers();
  const total = doc.objects.count;
  // Any point of the model will do. Whole numbers keep offsets between two files exact.
  const world = doc.objects.count ? doc.objects.getBoundingBox() : null;
  const middle = (k: "X" | "Y" | "Z") => {
    const m = world ? (world.Min[k] + world.Max[k]) / 2 : 0;
    return Number.isFinite(m) && Math.abs(m) > 1000 ? Math.round(m / 1000) * 1000 : 0;
  };
  const origin: [number, number, number] = [middle("X"), middle("Y"), middle("Z")];
  const zero = [0, 0, 0];

  // ---- Shapes ----

  /** Control points arrive multiplied by their weight. Undo that, or a moved arc looks reshaped. */
  const place3 = (pts: Points, p: { X: number; Y: number; Z: number; Weight: number }) => {
    const w = p.Weight || 1;
    pts.push(p.X / w, p.Y / w, p.Z / w);
  };

  const nurbsCurve = (curve: any, h: Hash, pts: Points) => {
    const n = curve.toNurbsCurve();
    if (!n) return false;
    const list = n.points;
    h.int(n.order);
    h.int(list.count);
    for (let i = 0; i < list.count; i++) {
      const p = list.get(i);
      place3(pts, p);
      h.num(steady(p.Weight));
    }
    free(list, n);
    return true;
  };

  const nurbsSurface = (surface: any, h: Hash, pts: Points) => {
    const n = surface.toNurbsSurface();
    if (!n) return false;
    const list = n.points;
    h.int(n.orderU);
    h.int(n.orderV);
    h.int(list.countU);
    h.int(list.countV);
    for (let u = 0; u < list.countU; u++)
      for (let v = 0; v < list.countV; v++) {
        const p = list.getControlPoint(u, v);
        place3(pts, p);
        h.num(steady(p.Weight));
      }
    free(list, n);
    return true;
  };

  /** Last resort for kinds without readable geometry: the library's own checksum. */
  const checksum = (g: any, h: Hash) => {
    try {
      h.int(g.dataCRC(0));
    } catch {
      h.text("unreadable");
    }
  };

  const drawMesh = (mesh: any, base: number[]): number => {
    const b = mesh.toThreejsBuffers(false);
    if (!b?.position?.length || !b.index?.length) return -1;
    return buffers.add("mesh", b.position, b.index, b.normal ?? null, base);
  };

  /** Fingerprints a mesh and draws it, from one bulk read. Asking for vertices and faces separately is far slower. */
  const meshShape = (mesh: any, h: Hash, pts: Points, base: number[]): number => {
    const f = mesh.faces;
    // Quads always arrive split the same way, so only their number is missing from the triangles.
    h.int(f.count);
    h.int(f.quadCount);
    free(f);
    const b = mesh.toThreejsBuffers(false);
    if (!b?.position?.length || !b.index?.length) {
      checksum(mesh, h);
      return -1;
    }
    const { position, index } = b;
    for (let i = 0; i < position.length; i += 3) pts.push(position[i], position[i + 1], position[i + 2]);
    for (let i = 0; i < index.length; i++) h.int(index[i]);
    return buffers.add("mesh", position, index, b.normal ?? null, base);
  };

  const drawCurve = (curve: any, base: number[]): number => {
    const out: number[] = [];
    if (curve.constructor.name === "PolylineCurve") {
      for (let i = 0; i < curve.pointCount; i++) {
        const p = curve.point(i);
        out.push(p.X, p.Y, p.Z);
      }
    } else if (curve.constructor.name === "LineCurve") {
      for (const p of [curve.pointAtStart, curve.pointAtEnd]) out.push(p.X, p.Y, p.Z);
    } else {
      const n = curve.toNurbsCurve();
      const spans = n ? Math.max(1, n.points.count - 1) : 8;
      const steps = Math.min(2000, n && n.order === 2 ? spans * 4 : Math.max(24, spans * 8));
      free(n);
      const d = curve.domain;
      const [t0, t1] = [d.T0 ?? d[0] ?? d.Min, d.T1 ?? d[1] ?? d.Max];
      for (let i = 0; i <= steps; i++) {
        const p = curve.pointAt(t0 + ((t1 - t0) * i) / steps);
        out.push(p.X, p.Y, p.Z);
      }
    }
    if (out.length < 6) return -1;
    const index: number[] = [];
    for (let i = 0; i + 1 < out.length / 3; i++) index.push(i, i + 1);
    return buffers.add("line", out, index, null, base);
  };

  const brepShape = (brep: any, h: Hash, pts: Points, base: number[] | null): { parts: Part[]; missing?: Missing } => {
    const parts: Part[] = [];
    let without = 0;
    const faces = brep.faces;
    h.int(faces.count);
    for (let i = 0; i < faces.count; i++) {
      const face = faces.get(i);
      h.int(face.orientationIsReversed ? 1 : 0);
      const s = face.underlyingSurface();
      if (!s || !nurbsSurface(s, h, pts)) checksum(brep, h);
      free(s);
      if (base) {
        const mesh = face.getMesh(rhino.MeshType.Any);
        const g = mesh ? drawMesh(mesh, base) : -1;
        if (g >= 0) parts.push({ geom: g });
        else without++;
        free(mesh);
      }
      free(face);
    }
    // Trimmed edges matter too: cutting a hole leaves the surface itself untouched.
    const edges = brep.edges;
    h.int(edges.count);
    for (let i = 0; i < edges.count; i++) {
      const e = edges.get(i);
      if (!nurbsCurve(e, h, pts)) h.text("edge");
      free(e);
    }
    const missing = without ? (parts.length ? "part-mesh" : "no-mesh") : undefined;
    free(faces, edges);
    return { parts, missing };
  };

  const shapeOf = (g: any, kind: string, base: number[]): Shape => {
    const h = new Hash();
    const pts = new Points();
    const parts: Part[] = [];
    let missing: Missing | undefined;
    const draw = (geom: number) => (geom >= 0 ? parts.push({ geom }) : 0);
    h.text(kind);
    if (kind === "Mesh") {
      draw(meshShape(g, h, pts, base));
      if (!parts.length) missing = "no-mesh";
    } else if (kind === "Brep") {
      ({ missing } = collect(brepShape(g, h, pts, base)));
    } else if (kind === "Extrusion") {
      const brep = g.toBrep();
      if (brep) brepShape(brep, h, pts, null);
      else checksum(g, h);
      free(brep);
      const mesh = g.getMesh(rhino.MeshType.Any);
      if (mesh) draw(drawMesh(mesh, base));
      free(mesh);
      if (!parts.length) missing = "no-mesh";
    } else if (kind === "Surface") {
      const brep = g.toBrep?.();
      if (brep) ({ missing } = collect(brepShape(brep, h, pts, base)));
      else {
        if (!nurbsSurface(g, h, pts)) checksum(g, h);
        missing = "no-mesh";
      }
      free(brep);
    } else if (kind === "SubD") {
      const mesh = rhino.Mesh.createFromSubDControlNet(g);
      if (mesh) draw(meshShape(mesh, h, pts, base));
      else checksum(g, h);
      free(mesh);
      if (!parts.length) missing = "no-mesh";
    } else if (kind === "Curve") {
      if (!nurbsCurve(g, h, pts)) checksum(g, h);
      draw(drawCurve(g, base));
      if (!parts.length) missing = "not-drawn";
    } else if (kind === "Point") {
      const p = g.location;
      pts.push(p.X, p.Y, p.Z);
      draw(buffers.add("points", [p.X, p.Y, p.Z], [0], null, base));
    } else if (kind === "PointSet") {
      const b = g.toThreejsBuffers(false);
      const xyz = b.position;
      for (let i = 0; i + 2 < xyz.length; i += 3) pts.push(xyz[i], xyz[i + 1], xyz[i + 2]);
      draw(buffers.add("points", xyz, Uint32Array.from({ length: xyz.length / 3 }, (_, i) => i), null, base));
    } else {
      // Text, dimensions, lights and hatches: compared, but shown as a box.
      if (typeof g.plainText === "string") h.text(g.plainText);
      else if (typeof g.text === "string") h.text(g.text);
      else if (kind !== "TextDot") checksum(g, h);
      missing = "not-drawn";
    }

    function collect(r: { parts: Part[]; missing?: Missing }) {
      parts.push(...r.parts);
      return r;
    }

    let bounds: Bounds | null = null;
    try {
      const b = g.getBoundingBox(true);
      const flat = [b.Min.X, b.Min.Y, b.Min.Z, b.Max.X, b.Max.Y, b.Max.Z];
      if (flat.every(Number.isFinite) && b.Min.X <= b.Max.X) bounds = { min: [flat[0], flat[1], flat[2]], max: [flat[3], flat[4], flat[5]] };
    } catch {
      /* some kinds have none */
    }
    if (!pts.length && bounds) {
      pts.push(...bounds.min);
      pts.push(...bounds.max);
    }
    return { form: h.value, points: pts.done(), parts, bounds, missing };
  };

  // ---- Blocks ----

  const definitions = new Map<string, Definition>();
  const defining = new Set<string>();

  const definition = (id: string): Definition | null => {
    const done = definitions.get(id);
    if (done) return done;
    if (defining.has(id)) return null; // a block can't contain itself
    const d = doc.instanceDefinitions.findId(id);
    if (!d) return null;
    defining.add(id);
    const h = new Hash();
    const members: Shape[] = [];
    for (const raw of d.getObjectIds()) {
      const o = doc.objects.findId(String(raw));
      if (!o) continue;
      const g = o.geometry;
      const shape = kindOf(g) === "InstanceReference" ? place(g).shape : shapeOf(g, kindOf(g), zero);
      const a = o.attributes;
      h.text(shape.form);
      for (const n of shape.points) h.num(steady(n));
      h.text(layers[a.layerIndex]?.id ?? "");
      members.push(shape);
      free(a, g, o);
    }
    const out = { name: String(d.name ?? "Block"), content: h.value, members };
    free(d);
    defining.delete(id);
    definitions.set(id, out);
    return out;
  };

  /** A placed block: its members' shapes, moved into place without copying them. */
  const place = (g: any): { shape: Shape; block: NonNullable<Fingerprint["block"]> } => {
    const id = String(g.parentIdefId);
    const m = toMatrix(g.xform);
    const def = definition(id);
    const h = new Hash();
    h.text("InstanceReference");
    // By name, not ID: importing a block again gives it a new ID.
    h.text(def?.name ?? "");
    h.text(def?.content ?? "");
    const pts = new Points();
    // Four corners of the block's own axes pin down any move, turn or scale.
    for (const p of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]]) pts.push(...apply(m, p[0], p[1], p[2]));
    const parts: Part[] = [];
    let bounds: Bounds | null = null;
    let missing: Missing | undefined = def ? undefined : "not-drawn";
    for (const s of def?.members ?? []) {
      for (const p of s.parts) parts.push({ geom: p.geom, matrix: p.matrix ? multiply(m, p.matrix) : m });
      if (s.missing === "no-mesh" || s.missing === "part-mesh") missing = "part-mesh";
      if (s.bounds) {
        const { min, max } = s.bounds;
        const corners: number[] = [];
        for (let i = 0; i < 8; i++) corners.push(...apply(m, i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]));
        bounds = boundsOf(corners, bounds ?? undefined);
      }
    }
    if (!parts.length) missing = missing === "part-mesh" ? "no-mesh" : "not-drawn";
    return { shape: { form: h.value, points: pts.done(), parts, bounds, missing }, block: { id, name: def?.name ?? "Block", content: def?.content ?? "" } };
  };

  const kindOf = (g: any): string => {
    const t = typeNames.get(g.objectType) ?? "Unknown";
    // A trimmed or plain surface that isn't stored as a solid.
    return t === "Surface" && typeof g.getMesh === "function" ? "Extrusion" : t;
  };

  // ---- Objects ----

  const objects: SceneObject[] = [];
  const prints: Fingerprint[] = [];
  let all: Bounds | null = null;
  const { ObjectColorSource: CS, ObjectMaterialSource: MS } = rhino;
  let seen = 0;
  for (const o of doc.objects) {
    if (seen++ % 200 === 0) progress(seen, total);
    const a = o.attributes;
    if (a.isInstanceDefinitionObject) {
      free(a, o);
      continue;
    }
    const g = o.geometry;
    const kind = kindOf(g);
    let shape: Shape;
    let block: Fingerprint["block"];
    if (kind === "InstanceReference") {
      const placed = place(g);
      shape = placed.shape;
      block = placed.block;
      // Block parts keep block coordinates, so the model's offset goes into the matrix.
      for (const p of shape.parts) {
        const m = p.matrix!.slice();
        for (let k = 0; k < 3; k++) m[12 + k] -= origin[k];
        p.matrix = m;
      }
    } else shape = shapeOf(g, kind, origin);

    const layer = layers[a.layerIndex] ? a.layerIndex : 0;
    const own = a.colorSource === CS?.ColorFromObject;
    const fromMaterial = a.materialSource === MS?.MaterialFromObject ? materials[a.materialIndex] : undefined;
    const bounds = shape.bounds && { min: shape.bounds.min.map((v, k) => v - origin[k]) as Bounds["min"], max: shape.bounds.max.map((v, k) => v - origin[k]) as Bounds["max"] };
    if (bounds) all = boundsOf([...bounds.min, ...bounds.max], all ?? undefined);
    objects.push({
      id: String(a.objectId),
      type: TYPE_WORDS[kind] ?? "Object",
      name: String(a.name ?? ""),
      layer,
      color: own ? rgb(a.objectColor) : layers[layer].color,
      hidden: a.visible === false,
      bounds,
      parts: shape.parts,
      ...(shape.missing ? { missing: shape.missing } : {}),
    });
    prints.push({
      form: shape.form,
      points: shape.points,
      layerId: layers[layer].id,
      layerPath: layers[layer].path,
      name: String(a.name ?? ""),
      material: a.materialSource === MS?.MaterialFromObject ? (fromMaterial?.key ?? "none") : "layer",
      color: own ? `own ${rgb(a.objectColor)}` : a.colorSource === CS?.ColorFromLayer ? "layer" : "other",
      block,
    });
    free(a, g, o);
  }
  progress(total, total);

  return {
    prints,
    scene: {
      units: UNITS[unitName] ?? (unitName === "None" || unitName === "Unset" ? "" : unitName.toLowerCase()),
      tolerance,
      origin,
      bounds: all,
      layers,
      objects,
      geoms: buffers.geoms,
      floats: buffers.floats.slice(0, buffers.nf),
      indices: buffers.indices.slice(0, buffers.ni),
    },
  };
}

