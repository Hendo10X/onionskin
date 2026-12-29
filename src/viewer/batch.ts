import * as THREE from "three";
import type { Geom, Part, Scene } from "../engine/types";

/** Edges of a box, as pairs of corner numbers (bit 0 = x, 1 = y, 2 = z). */
const EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];

interface Range {
  object: number;
  start: number;
  count: number;
}

interface SolidRange extends Range {
  vertex: number;
  vertices: number;
}

/** Past this many vertices, repeated blocks are drawn from one shared copy to save memory. */
const MERGE_LIMIT = 4_000_000;

/**
 * Many objects drawn in a handful of calls. Each keeps its own color and can be hidden or
 * picked, which is what lets a model of 5,000 objects turn smoothly.
 */
export class Batch {
  readonly group = new THREE.Group();
  private merged?: THREE.Mesh;
  private mergedRanges: SolidRange[] = [];
  private mergedIndex = new Uint32Array(0);
  private hidden: (object: number) => boolean = () => false;
  private solid?: THREE.BatchedMesh;
  private lines?: THREE.LineSegments;
  private dots?: THREE.Points;
  private owner: number[] = [];
  private instances = new Map<number, number[]>();
  private lineRanges: Range[] = [];
  private dotRanges: Range[] = [];
  private lineIndex = new Uint32Array(0);
  private dotIndex = new Uint32Array(0);
  private materials: THREE.Material[] = [];

  constructor(private scene: Scene, objects: number[], private colorOf: (object: number) => THREE.Color, offset?: THREE.Vector3) {
    if (offset) this.group.position.copy(offset);
    let vertices = 0;
    for (const o of objects) for (const p of scene.objects[o].parts) if (scene.geoms[p.geom].kind === "mesh") vertices += scene.geoms[p.geom].count;
    const share = vertices > MERGE_LIMIT;
    this.buildMerged(scene, objects, share);
    if (share) this.buildShared(scene, objects);
    this.buildFlat(scene, objects, "line");
    this.buildFlat(scene, objects, "points");
  }

  /** One draw for everything. Graphics drivers are slow at thousands of small ones. */
  private buildMerged(scene: Scene, objects: number[], share: boolean) {
    const mine = (p: Part) => scene.geoms[p.geom].kind === "mesh" && !(share && p.matrix);
    let [vertices, indices] = [0, 0];
    for (const o of objects)
      for (const p of scene.objects[o].parts)
        if (mine(p)) {
          vertices += scene.geoms[p.geom].count;
          indices += scene.geoms[p.geom].indexCount;
        }
    if (!indices) return;
    const position = new Float32Array(vertices * 3);
    const normal = new Int16Array(vertices * 4);
    const index = new Uint32Array(indices);
    const m = new THREE.Matrix4();
    const nm = new THREE.Matrix3();
    const v = new THREE.Vector3();
    let [nv, ni] = [0, 0];
    for (const o of objects) {
      const range: SolidRange = { object: o, start: ni, count: 0, vertex: nv, vertices: 0 };
      for (const p of scene.objects[o].parts) {
        if (!mine(p)) continue;
        const g = scene.geoms[p.geom];
        const from = scene.floats.subarray(g.pos, g.pos + g.count * 3);
        const normals = g.normal >= 0 ? scene.floats.subarray(g.normal, g.normal + g.count * 3) : normalsOf(scene, g);
        if (p.matrix) {
          nm.getNormalMatrix(m.fromArray(p.matrix));
          for (let i = 0; i < g.count; i++) {
            v.fromArray(from, i * 3).applyMatrix4(m).toArray(position, (nv + i) * 3);
            v.fromArray(normals, i * 3).applyMatrix3(nm).normalize();
            const at = (nv + i) * 4;
            normal[at] = v.x * 32767;
            normal[at + 1] = v.y * 32767;
            normal[at + 2] = v.z * 32767;
          }
        } else {
          // Stored normals already have length one, so nearly every mesh is a plain copy.
          position.set(from, nv * 3);
          for (let i = 0, at = nv * 4; i < g.count * 3; i += 3, at += 4) {
            normal[at] = normals[i] * 32767;
            normal[at + 1] = normals[i + 1] * 32767;
            normal[at + 2] = normals[i + 2] * 32767;
          }
        }
        // A mirrored block turns its faces inside out. Turn them back.
        const [b, c] = p.matrix && m.determinant() < 0 ? [2, 1] : [1, 2];
        for (let i = 0; i < g.indexCount; i += 3) {
          index[ni + i] = nv + scene.indices[g.index + i];
          index[ni + i + 1] = nv + scene.indices[g.index + i + b];
          index[ni + i + 2] = nv + scene.indices[g.index + i + c];
        }
        nv += g.count;
        ni += g.indexCount;
      }
      range.count = ni - range.start;
      range.vertices = nv - range.vertex;
      if (range.count) this.mergedRanges.push(range);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normal, 4, true));
    geometry.setAttribute("color", new THREE.BufferAttribute(new Uint8Array(vertices * 4).fill(255), 4, true));
    this.mergedIndex = index;
    geometry.setIndex(new THREE.BufferAttribute(index.slice(), 1));
    const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.merged = new THREE.Mesh(geometry, material);
    this.merged.frustumCulled = false;
    this.materials.push(material);
    this.group.add(this.merged);
    for (const r of this.mergedRanges) this.paintMerged(r.object, this.colorOf(r.object));
  }

  private paintMerged(object: number, color: THREE.Color) {
    const r = find(this.mergedRanges, object);
    if (!r || !this.merged) return;
    const attribute = this.merged.geometry.getAttribute("color") as THREE.BufferAttribute;
    const array = attribute.array as Uint8Array;
    const [red, green, blue] = [color.r, color.g, color.b].map((n) => Math.round(Math.min(1, Math.max(0, n)) * 255));
    // Four color bytes at a time.
    new Uint32Array(array.buffer).fill(((255 << 24) | (blue << 16) | (green << 8) | red) >>> 0, r.vertex, r.vertex + r.vertices);
    attribute.needsUpdate = true;
  }

  private buildShared(scene: Scene, objects: number[]) {
    const used = new Map<number, number>();
    let [instances, vertices, indices] = [0, 0, 0];
    for (const o of objects)
      for (const p of scene.objects[o].parts) {
        const g = scene.geoms[p.geom];
        if (g.kind !== "mesh" || !p.matrix) continue;
        instances++;
        if (!used.has(p.geom)) {
          used.set(p.geom, -1);
          vertices += g.count;
          indices += g.indexCount;
        }
      }
    if (!instances) return;
    const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const mesh = new THREE.BatchedMesh(instances, vertices, indices, material);
    mesh.sortObjects = false;
    const matrix = new THREE.Matrix4();
    for (const o of objects)
      for (const p of scene.objects[o].parts) {
        const g = scene.geoms[p.geom];
        if (g.kind !== "mesh" || !p.matrix) continue;
        let id = used.get(p.geom)!;
        if (id < 0) {
          const b = new THREE.BufferGeometry();
          b.setAttribute("position", new THREE.BufferAttribute(scene.floats.subarray(g.pos, g.pos + g.count * 3), 3));
          b.setIndex(new THREE.BufferAttribute(scene.indices.subarray(g.index, g.index + g.indexCount), 1));
          if (g.normal >= 0) b.setAttribute("normal", new THREE.BufferAttribute(scene.floats.subarray(g.normal, g.normal + g.count * 3), 3));
          else b.computeVertexNormals();
          id = mesh.addGeometry(b);
          used.set(p.geom, id);
          b.dispose();
        }
        const i = mesh.addInstance(id);
        mesh.setMatrixAt(i, matrix.fromArray(p.matrix));
        mesh.setColorAt(i, this.colorOf(o));
        this.owner[i] = o;
        const list = this.instances.get(o);
        if (list) list.push(i);
        else this.instances.set(o, [i]);
      }
    this.materials.push(material);
    this.solid = mesh;
    this.group.add(mesh);
  }

  /** Curves, points and the boxes that stand in for whatever can't be drawn. */
  private buildFlat(scene: Scene, objects: number[], kind: "line" | "points") {
    const positions: number[] = [];
    const index: number[] = [];
    const ranges: Range[] = [];
    const v = new THREE.Vector3();
    const m = new THREE.Matrix4();
    for (const o of objects) {
      const object = scene.objects[o];
      const start = index.length;
      for (const p of object.parts) {
        const g = scene.geoms[p.geom];
        if (g.kind !== kind) continue;
        const base = positions.length / 3;
        if (p.matrix) m.fromArray(p.matrix);
        for (let i = 0; i < g.count; i++) {
          v.fromArray(scene.floats, g.pos + i * 3);
          if (p.matrix) v.applyMatrix4(m);
          positions.push(v.x, v.y, v.z);
        }
        for (let i = 0; i < g.indexCount; i++) index.push(base + scene.indices[g.index + i]);
      }
      if (kind === "line" && object.missing && object.bounds) {
        const { min, max } = object.bounds;
        const base = positions.length / 3;
        for (let c = 0; c < 8; c++) positions.push(c & 1 ? max[0] : min[0], c & 2 ? max[1] : min[1], c & 4 ? max[2] : min[2]);
        for (const e of EDGES) index.push(base + e);
      }
      if (index.length > start) ranges.push({ object: o, start, count: index.length - start });
    }
    if (!ranges.length) return;
    const b = new THREE.BufferGeometry();
    b.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    b.setAttribute("color", new THREE.BufferAttribute(new Float32Array(positions.length), 3));
    const all = Uint32Array.from(index);
    b.setIndex(new THREE.BufferAttribute(all.slice(), 1));
    if (kind === "line") {
      const material = new THREE.LineBasicMaterial({ vertexColors: true });
      this.lines = new THREE.LineSegments(b, material);
      [this.lineRanges, this.lineIndex] = [ranges, all];
      this.materials.push(material);
      this.group.add(this.lines);
    } else {
      const material = new THREE.PointsMaterial({ vertexColors: true, size: 5, sizeAttenuation: false });
      this.dots = new THREE.Points(b, material);
      [this.dotRanges, this.dotIndex] = [ranges, all];
      this.materials.push(material);
      this.group.add(this.dots);
    }
    for (const r of ranges) this.paintFlat(r.object, this.colorOf(r.object));
  }

  private paintFlat(object: number, color: THREE.Color) {
    for (const [target, ranges, index] of [[this.lines, this.lineRanges, this.lineIndex], [this.dots, this.dotRanges, this.dotIndex]] as const) {
      const r = target && find(ranges, object);
      if (!r) continue;
      const attribute = target.geometry.getAttribute("color") as THREE.BufferAttribute;
      for (let i = r.start; i < r.start + r.count; i++) attribute.setXYZ(index[i], color.r, color.g, color.b);
      attribute.needsUpdate = true;
    }
  }

  paint(object: number, color: THREE.Color) {
    for (const i of this.instances.get(object) ?? []) this.solid!.setColorAt(i, color);
    this.paintMerged(object, color);
    this.paintFlat(object, color);
  }

  repaint(colorOf: (object: number) => THREE.Color) {
    this.colorOf = colorOf;
    const objects = new Set([...this.instances.keys(), ...this.mergedRanges.map((r) => r.object), ...this.lineRanges.map((r) => r.object), ...this.dotRanges.map((r) => r.object)]);
    for (const o of objects) this.paint(o, colorOf(o));
  }

  reset(object: number) {
    this.paint(object, this.colorOf(object));
  }

  setHidden(hidden: (object: number) => boolean) {
    this.hidden = hidden;
    for (const [o, list] of this.instances) for (const i of list) this.solid!.setVisibleAt(i, !hidden(o));
    for (const [target, ranges, index] of [[this.merged, this.mergedRanges, this.mergedIndex], [this.lines, this.lineRanges, this.lineIndex], [this.dots, this.dotRanges, this.dotIndex]] as const) {
      if (!target) continue;
      const attribute = target.geometry.index!;
      let n = 0;
      for (const r of ranges) {
        if (hidden(r.object)) continue;
        (attribute.array as Uint32Array).set(index.subarray(r.start, r.start + r.count), n);
        n += r.count;
      }
      attribute.needsUpdate = true;
      target.geometry.setDrawRange(0, n);
    }
  }

  setOpacity(opacity: number) {
    const clear = opacity < 1;
    for (const m of this.materials) {
      if (m.transparent !== clear) m.needsUpdate = true;
      m.transparent = clear;
      m.opacity = opacity;
      m.depthWrite = !clear;
    }
    this.group.renderOrder = clear ? 1 : 0;
    for (const c of this.group.children) c.renderOrder = clear ? 1 : 0;
  }

  pick(ray: THREE.Raycaster): { object: number; distance: number } | null {
    let best: { object: number; distance: number } | null = null;
    const offer = (object: number | undefined, distance: number) => {
      if (object !== undefined && (!best || distance < best.distance)) best = { object, distance };
    };
    for (const h of this.solid ? ray.intersectObject(this.solid, false) : []) offer(this.owner[h.batchId!], h.distance);
    this.pickMerged(ray, offer);
    // Lines and points have no thickness, so clicking near them counts and beats what's just behind.
    for (const [target, ranges] of [[this.lines, this.lineRanges], [this.dots, this.dotRanges]] as const) {
      if (!target) continue;
      for (const h of ray.intersectObject(target, false)) offer(this.ownerOf(target, ranges, h.index!), h.distance * 0.999);
    }
    return best;
  }

  /** Boxes first, triangles only for the few objects the pointer is over. */
  private pickMerged(ray: THREE.Raycaster, offer: (object: number, distance: number) => void) {
    if (!this.merged) return;
    const local = ray.ray.clone().applyMatrix4(this.group.matrixWorld.clone().invert());
    const position = this.merged.geometry.getAttribute("position") as THREE.BufferAttribute;
    const box = new THREE.Box3();
    const [a, b, c, hit] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    for (const r of this.mergedRanges) {
      const bounds = this.scene.objects[r.object].bounds;
      if (this.hidden(r.object)) continue;
      if (bounds) {
        box.min.fromArray(bounds.min);
        box.max.fromArray(bounds.max);
        box.expandByScalar(this.scene.tolerance);
        if (!local.intersectsBox(box)) continue;
      }
      for (let i = r.start; i < r.start + r.count; i += 3) {
        a.fromBufferAttribute(position, this.mergedIndex[i]);
        b.fromBufferAttribute(position, this.mergedIndex[i + 1]);
        c.fromBufferAttribute(position, this.mergedIndex[i + 2]);
        if (local.intersectTriangle(a, b, c, false, hit)) offer(r.object, hit.distanceTo(local.origin));
      }
    }
  }

  private ownerOf(target: THREE.Object3D, ranges: Range[], at: number) {
    // `at` counts within the drawn index, which leaves out hidden objects. Match by vertex instead.
    const geometry = (target as THREE.LineSegments).geometry;
    const vertex = target === this.dots ? at : geometry.index!.getX(at);
    const index = target === this.dots ? this.dotIndex : this.lineIndex;
    let [lo, hi] = [0, ranges.length - 1];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (index[ranges[mid].start] <= vertex) lo = mid;
      else hi = mid - 1;
    }
    return ranges[lo]?.object;
  }

  dispose() {
    this.merged?.geometry.dispose();
    this.solid?.dispose();
    this.lines?.geometry.dispose();
    this.dots?.geometry.dispose();
    for (const m of this.materials) m.dispose();
    this.group.removeFromParent();
  }
}

function normalsOf(scene: Scene, g: Geom) {
  const b = new THREE.BufferGeometry();
  b.setAttribute("position", new THREE.BufferAttribute(scene.floats.subarray(g.pos, g.pos + g.count * 3), 3));
  b.setIndex(new THREE.BufferAttribute(scene.indices.subarray(g.index, g.index + g.indexCount), 1));
  b.computeVertexNormals();
  return b.getAttribute("normal").array;
}

/** Ranges are in object order. */
function find<T extends Range>(ranges: T[], object: number) {
  let [lo, hi] = [0, ranges.length - 1];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].object === object) return ranges[mid];
    if (ranges[mid].object < object) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}
