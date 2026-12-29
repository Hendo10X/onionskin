import type { Fingerprint, Reading } from "./read";
import type { Bounds, ChangeKind, CompareResult, ObjectChange, SceneObject } from "./types";

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });

export function length(n: number, units: string) {
  const rounded = n >= 100 ? Math.round(n * 10) / 10 : n;
  return units ? `${number.format(rounded)} ${units}` : `${number.format(rounded)} units`;
}

/** How far apart two saves of the same coordinate may be. Mesh points are stored in single precision. */
function slack(points: Float64Array, tolerance: number) {
  let largest = 0;
  for (const p of points) largest = Math.max(largest, Math.abs(p));
  return Math.max(tolerance * 1e-3, largest * 4e-7);
}

type Motion = { kind: "same" } | { kind: "moved"; by: [number, number, number] } | { kind: "turned" } | { kind: "different" };

/** Is `b` the same shape as `a`, perhaps in another place? */
export function motion(a: Fingerprint, b: Fingerprint, tolerance: number): Motion {
  if (a.form !== b.form || a.points.length !== b.points.length) return { kind: "different" };
  const [p, q] = [a.points, b.points];
  if (!p.length) return { kind: "same" };
  const eps = Math.max(slack(p, tolerance), slack(q, tolerance));
  const by: [number, number, number] = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  let same = true;
  let moved = true;
  for (let i = 0; i < p.length && (same || moved); i++) {
    const d = q[i] - p[i];
    if (Math.abs(d) > eps) same = false;
    if (Math.abs(d - by[i % 3]) > eps * 2) moved = false;
  }
  if (same) return { kind: "same" };
  if (moved) return { kind: "moved", by };
  // Turned or mirrored: every point keeps its distance to four well-spread others.
  const n = p.length / 3;
  const anchors = [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1];
  const reach = (s: Float64Array, i: number, j: number) => Math.hypot(s[i * 3] - s[j * 3], s[i * 3 + 1] - s[j * 3 + 1], s[i * 3 + 2] - s[j * 3 + 2]);
  for (let i = 0; i < n; i++) for (const j of anchors) if (Math.abs(reach(p, i, j) - reach(q, i, j)) > eps * 4) return { kind: "different" };
  // A block's points are the ends of its axes, so all must agree. Otherwise nearby points could hide a change.
  for (let i = 1; i < n; i++) if (Math.abs(reach(p, i, i - 1) - reach(q, i, i - 1)) > eps * 4) return { kind: "different" };
  return { kind: "turned" };
}

const materialName = (key: string) => (key === "layer" ? "the layer's material" : key === "none" ? "no material" : key.split("|")[0]);

function difference(a: Fingerprint, b: Fingerprint, oa: SceneObject, ob: SceneObject, units: string, tolerance: number) {
  const kinds: ChangeKind[] = [];
  const details: string[] = [];
  const add = (k: ChangeKind, text: string) => {
    kinds.push(k);
    details.push(text);
  };

  let [from, to] = [a, b];
  if (a.block && b.block) {
    if (a.block.id !== b.block.id && a.block.name !== b.block.name) add("block", `Now uses block ${b.block.name} instead of ${a.block.name}`);
    else if (a.block.content !== b.block.content) add("block", `Block ${b.block.name} was edited`);
    // The block's content is reported above. What remains is where it sits.
    [from, to] = [{ ...a, form: "" }, { ...b, form: "" }];
  }
  const m = motion(from, to, tolerance);
  if (m.kind === "moved") add("position", `Moved ${length(Math.hypot(...m.by), units)}`);
  else if (m.kind === "turned") add("position", "Rotated or mirrored");
  else if (m.kind === "different") {
    if (a.block) add("position", "Scaled or stretched");
    else add("shape", sizeChange(oa.bounds, ob.bounds, units) ?? "Shape changed");
  }
  // Compared by ID, so renaming a layer doesn't flag everything on it.
  if (a.layerId !== b.layerId && a.layerPath !== b.layerPath) add("layer", `Layer changed from ${a.layerPath} to ${b.layerPath}`);
  if (a.name !== b.name) add("name", !a.name ? `Named ${b.name}` : !b.name ? `Name ${a.name} removed` : `Renamed from ${a.name} to ${b.name}`);
  if (a.material !== b.material) add("material", `Material changed from ${materialName(a.material)} to ${materialName(b.material)}`);
  if (a.color !== b.color) add("color", "Display color changed");
  return { kinds, details };
}

function sizeChange(a: Bounds | null, b: Bounds | null, units: string) {
  if (!a || !b) return null;
  const parts: string[] = [];
  (["wide", "deep", "tall"] as const).forEach((word, k) => {
    const [was, now] = [a.max[k] - a.min[k], b.max[k] - b.min[k]];
    if (Math.abs(was - now) > Math.max(was, now) * 1e-4) parts.push(`${length(now, units)} ${word}, was ${length(was, units)}`);
  });
  return parts.length ? `Shape changed: ${parts.join("; ")}` : null;
}

/** Pair objects found in only one file when they are the same kind and fill nearly the same box. */
function pairLeftovers(old: Reading, next: Reading, left: number[], right: number[], shift: number[]) {
  const tolerance = Math.max(old.scene.tolerance, next.scene.tolerance);
  type Item = { i: number; b: Bounds; diag: number };
  const items = (r: Reading, ids: number[], off: number[]) => {
    const byType = new Map<string, Item[]>();
    for (const i of ids) {
      const o = r.scene.objects[i];
      if (!o.bounds) continue;
      const b: Bounds = { min: o.bounds.min.map((v, k) => v + off[k]) as Bounds["min"], max: o.bounds.max.map((v, k) => v + off[k]) as Bounds["max"] };
      const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
      let list = byType.get(o.type);
      if (!list) byType.set(o.type, (list = []));
      list.push({ i, b, diag });
    }
    return byType;
  };
  const [olds, news] = [items(old, left, [0, 0, 0]), items(next, right, shift)];
  const pairs: [number, number][] = [];
  for (const [type, as] of olds) {
    const bs = news.get(type)?.sort((x, y) => x.b.min[0] - y.b.min[0]);
    if (!bs) continue;
    const found: { a: number; b: number; gap: number }[] = [];
    for (const a of as) {
      const allow = Math.max(tolerance * 10, a.diag * 0.02);
      let lo = 0;
      let hi = bs.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (bs[mid].b.min[0] < a.b.min[0] - allow) lo = mid + 1;
        else hi = mid;
      }
      for (let j = lo; j < bs.length && bs[j].b.min[0] <= a.b.min[0] + allow; j++) {
        let gap = 0;
        for (let k = 0; k < 3; k++) gap = Math.max(gap, Math.abs(a.b.min[k] - bs[j].b.min[k]), Math.abs(a.b.max[k] - bs[j].b.max[k]));
        if (gap <= allow) found.push({ a: a.i, b: bs[j].i, gap });
      }
    }
    // Closest first, each object used once.
    found.sort((x, y) => x.gap - y.gap || x.a - y.a || x.b - y.b);
    const [usedA, usedB] = [new Set<number>(), new Set<number>()];
    for (const f of found) {
      if (usedA.has(f.a) || usedB.has(f.b)) continue;
      usedA.add(f.a);
      usedB.add(f.b);
      pairs.push([f.a, f.b]);
    }
  }
  return pairs;
}

export function compare(old: Reading, next: Reading): CompareResult {
  const { scene: a } = old;
  const { scene: b } = next;
  const tolerance = Math.max(a.tolerance, b.tolerance);
  const changes: ObjectChange[] = [];
  const unchanged: [number, number][] = [];
  const notes: string[] = [];
  const shift = b.origin.map((v, k) => v - a.origin[k]);

  const byId = new Map(b.objects.map((o, i) => [o.id, i]));
  const left: number[] = [];
  const matched = new Set<number>();
  a.objects.forEach((o, i) => {
    const j = byId.get(o.id);
    if (j === undefined || matched.has(j)) return void left.push(i);
    matched.add(j);
    if (b.objects[j].type !== o.type) {
      changes.push({ status: "changed", old: i, new: j, kinds: ["shape"], details: [`Changed from a ${o.type.toLowerCase()} to a ${b.objects[j].type.toLowerCase()}`] });
      return;
    }
    const d = difference(old.prints[i], next.prints[j], o, b.objects[j], b.units, tolerance);
    if (d.kinds.length) changes.push({ status: "changed", old: i, new: j, ...d });
    else unchanged.push([i, j]);
  });
  const right = b.objects.map((_, j) => j).filter((j) => !matched.has(j));

  const pairedA = new Set<number>();
  const pairedB = new Set<number>();
  for (const [i, j] of pairLeftovers(old, next, left, right, shift)) {
    pairedA.add(i);
    pairedB.add(j);
    const d = difference(old.prints[i], next.prints[j], a.objects[i], b.objects[j], b.units, tolerance);
    changes.push({ status: "replaced", old: i, new: j, kinds: d.kinds, details: ["Redrawn in the same place", ...d.details] });
  }
  for (const i of left) if (!pairedA.has(i)) changes.push({ status: "deleted", old: i, kinds: [], details: [] });
  for (const j of right) if (!pairedB.has(j)) changes.push({ status: "added", new: j, kinds: [], details: [] });

  const layersBefore = new Map(a.layers.map((l) => [l.id, l.path]));
  for (const l of b.layers) {
    const was = layersBefore.get(l.id);
    if (was !== undefined && was !== l.path) notes.push(`Layer ${was} was renamed to ${l.path}`);
  }
  if (a.units !== b.units) notes.push(`Model units changed from ${a.units || "none"} to ${b.units || "none"}`);
  return { changes, unchanged, notes };
}
