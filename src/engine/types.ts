/** Raise this whenever reading or comparing changes, so cached results are redone. */
export const ENGINE_VERSION = 1;

export type Status = "added" | "deleted" | "changed" | "replaced" | "unchanged";
export type ChangeKind = "shape" | "position" | "layer" | "name" | "material" | "color" | "block";

/** Why an object, or part of it, can't be drawn. */
export type Missing = "no-mesh" | "part-mesh" | "not-drawn";

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

/** One drawable piece. `matrix` is column-major and only present inside blocks. */
export interface Part {
  geom: number;
  matrix?: number[];
}

export interface SceneObject {
  id: string;
  /** Plain word for the user: "Solid", "Mesh", "Curve"... */
  type: string;
  name: string;
  layer: number;
  color: number;
  hidden: boolean;
  bounds: Bounds | null;
  parts: Part[];
  missing?: Missing;
}

export interface Geom {
  kind: "mesh" | "line" | "points";
  /** Offsets into `Scene.floats` and `Scene.indices`. Lines are index pairs. */
  pos: number;
  count: number;
  normal: number;
  index: number;
  indexCount: number;
}

export interface SceneLayer {
  id: string;
  path: string;
  color: number;
  visible: boolean;
}

export interface Scene {
  units: string;
  tolerance: number;
  /** Subtracted from every coordinate, so models far from zero keep their precision. */
  origin: [number, number, number];
  bounds: Bounds | null;
  layers: SceneLayer[];
  objects: SceneObject[];
  geoms: Geom[];
  floats: Float32Array;
  indices: Uint32Array;
}

export interface ObjectChange {
  status: Exclude<Status, "unchanged">;
  /** Index into the old and new scene's objects. */
  old?: number;
  new?: number;
  kinds: ChangeKind[];
  /** Plain sentences, such as "Moved 1,200 mm". */
  details: string[];
}

export interface CompareResult {
  changes: ObjectChange[];
  /** Pairs of indices of objects that are the same in both. */
  unchanged: [number, number][];
  /** Things that affect the whole file, such as a renamed layer. */
  notes: string[];
}
