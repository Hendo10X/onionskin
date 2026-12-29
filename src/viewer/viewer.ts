import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { Bounds, CompareResult, Scene, Status } from "../engine/types";
import { Batch } from "./batch";
import { isLight, themeColor } from "../lib/theme";
import { PALETTES, STATUSES, WORDS, type PaletteName } from "./palette";

export type Mode = "overlay" | "side" | "slider";
export type View = "perspective" | "top" | "front" | "right";
type Side = "old" | "new";

/** What a click found: an object, in the earlier or later state. */
export interface Picked {
  side: Side;
  object: number;
}

interface Layer {
  side: Side;
  status: Status;
  /** Earlier states of objects that only changed layer or name would hide the later ones. */
  twin: boolean;
  batch: Batch;
}


export class Viewer {
  onPick: (p: Picked | null) => void = () => {};
  /** The user started turning, moving or zooming. */
  onMove: () => void = () => {};
  private renderer: THREE.WebGLRenderer;
  // The mode can only change in Settings, where no viewer is open.
  private light = isLight();
  private highlight = new THREE.Color(this.light ? "#1b1b1b" : "#ffffff");
  private world = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(35, 1, 0.1, 1000);
  private controls: OrbitControls;
  private layers: Layer[] = [];
  private bounds = new THREE.Box3();
  private scenes: Partial<Record<Side, Scene>> = {};
  private shift = new THREE.Vector3();
  private mode: Mode = "overlay";
  private split = 0.5;
  private shown = new Set<Status>(STATUSES);
  private faded = true;
  private comparing = false;
  private palette: PaletteName = "standard";
  private selected: Picked[] = [];
  private queued = 0;
  private resize: ResizeObserver;
  private down: { x: number; y: number } | null = null;
  /** Milliseconds the last frame took to draw, for checking speed. */
  lastFrame = 0;

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setClearColor(themeColor("ground"), 1);
    this.renderer.setScissorTest(true);
    const canvas = this.renderer.domElement;
    canvas.className = "block h-full w-full cursor-grab outline-none active:cursor-grabbing";
    host.append(canvas);

    this.camera.up.set(0, 0, 1);
    this.world.add(new THREE.HemisphereLight(0xffffff, 0x77736a, 1.7));
    // Travels with the camera, so no side of the model is ever in the dark.
    const lamp = new THREE.DirectionalLight(0xffffff, 1.6);
    lamp.position.set(0.4, 0.6, 1);
    this.camera.add(lamp, lamp.target);
    lamp.target.position.set(0, 0, -1);
    this.world.add(this.camera);

    // Left-drag turns, as most people expect, and so does Rhino's right-drag. With Shift, either one moves. A left click still picks.
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
    this.controls.zoomToCursor = true;
    this.controls.zoomSpeed = 1.6;
    this.controls.addEventListener("change", this.draw);
    this.controls.addEventListener("start", () => this.onMove());

    canvas.addEventListener("pointerdown", this.press);
    canvas.addEventListener("pointerup", this.release);
    this.resize = new ResizeObserver(this.fitHost);
    this.resize.observe(host);
    this.fitHost();
  }

  // ---- Contents ----

  private clear() {
    for (const l of this.layers) l.batch.dispose();
    this.layers = [];
    this.selected = [];
  }

  private add(side: Side, status: Status, scene: Scene, objects: number[], color: (o: number) => THREE.Color, twin = false) {
    const visible = objects.filter((o) => !scene.objects[o].hidden || status !== "unchanged");
    if (!visible.length) return;
    const batch = new Batch(scene, visible.sort((a, b) => a - b), color, side === "new" && this.comparing ? this.shift : undefined);
    this.layers.push({ side, status, twin, batch });
    this.world.add(batch.group);
  }

  show(scene: Scene) {
    this.clear();
    this.comparing = false;
    this.scenes = { new: scene };
    this.shift.set(0, 0, 0);
    this.faded = false;
    const colors = new Map<number, THREE.Color>();
    const color = (o: number) => {
      const c = scene.objects[o].color;
      let made = colors.get(c);
      if (!made) colors.set(c, (made = soften(c, this.light)));
      return made;
    };
    this.add("new", "unchanged", scene, scene.objects.map((_, i) => i), color);
    this.measure();
    this.apply();
    this.look("perspective");
  }

  compare(old: Scene, next: Scene, result: CompareResult) {
    this.clear();
    this.comparing = true;
    this.faded = true;
    this.scenes = { old, new: next };
    // Each file may be stored around its own center. Line the later one up with the earlier.
    this.shift.fromArray(next.origin.map((v, k) => v - old.origin[k]));
    const sets: Record<string, number[]> = {};
    const put = (key: string, i: number | undefined) => i !== undefined && (sets[key] ??= []).push(i);
    for (const c of result.changes) {
      const same = c.status === "changed" && !c.kinds.some((k) => k === "shape" || k === "position" || k === "block");
      put(`old ${c.status}${same ? " twin" : ""}`, c.old);
      put(`new ${c.status}`, c.new);
    }
    for (const [a, b] of result.unchanged) {
      put("old unchanged", a);
      put("new unchanged", b);
    }
    for (const [key, objects] of Object.entries(sets)) {
      const [side, status, twin] = key.split(" ") as [Side, Status, string?];
      this.add(side, status, side === "old" ? old : next, objects, () => this.colors[status], !!twin);
    }
    this.measure();
    this.apply();
    this.look("perspective");
  }

  private get colors(): Record<Status, THREE.Color> {
    const p = PALETTES[this.palette];
    return Object.fromEntries(STATUSES.map((s) => [s, new THREE.Color(p[s])])) as Record<Status, THREE.Color>;
  }

  private measure() {
    this.bounds.makeEmpty();
    for (const side of ["old", "new"] as const) {
      const b = this.scenes[side]?.bounds;
      if (b) this.bounds.union(this.box(b, side));
    }
    if (this.bounds.isEmpty()) this.bounds.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  }

  private box(b: Bounds, side: Side) {
    const box = new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max));
    return side === "new" && this.comparing ? box.translate(this.shift) : box;
  }

  // ---- Choices ----

  setMode(mode: Mode) {
    this.mode = mode;
    this.fitHost();
    this.apply();
  }
  setSplit(split: number) {
    this.split = split;
    this.draw();
  }
  setShown(shown: Iterable<Status>, faded: boolean) {
    this.shown = new Set(shown);
    this.faded = faded;
    this.apply();
  }
  setPalette(name: PaletteName) {
    this.palette = name;
    if (this.comparing) for (const l of this.layers) l.batch.repaint(() => this.colors[l.status]);
    this.select(this.selected);
  }
  setHiddenLayers(hidden: Set<number>) {
    const s = this.scenes.new;
    if (s) for (const l of this.layers) l.batch.setHidden((o) => hidden.has(s.objects[o].layer));
    this.draw();
  }

  select(objects: Picked[], zoom = false) {
    const each = (list: Picked[], f: (b: Batch, o: number) => void) => {
      for (const p of list) for (const l of this.layers) if (l.side === p.side) f(l.batch, p.object);
    };
    each(this.selected, (b, o) => b.reset(o));
    each(objects, (b, o) => b.paint(o, this.highlight));
    this.selected = objects;
    if (zoom) {
      const box = new THREE.Box3();
      for (const p of objects) {
        const b = this.scenes[p.side]?.objects[p.object]?.bounds;
        if (b) box.union(this.box(b, p.side));
      }
      if (!box.isEmpty()) this.frame(box, 2.2);
    }
    this.draw();
  }

  /** Settings that depend on mode and filters but not on which side is being drawn. */
  private apply() {
    for (const l of this.layers) {
      let opacity = 1;
      if (l.status === "unchanged") opacity = this.faded ? 0.2 : 1;
      else if (this.mode === "overlay" && l.side === "old") opacity = l.status === "deleted" ? 0.7 : 0.28;
      l.batch.setOpacity(opacity);
    }
    this.draw();
  }

  private visible(l: Layer, side: Side | "both") {
    if (!this.shown.has(l.status)) return false;
    if (side !== "both") return l.side === side;
    return l.side === "new" || (l.status !== "unchanged" && !l.twin);
  }

  // ---- Camera ----

  private get aspect() {
    const { clientWidth: w, clientHeight: h } = this.host;
    return Math.max(0.05, (this.comparing && this.mode === "side" ? w / 2 : w) / Math.max(1, h));
  }

  private frame(box: THREE.Box3, room = 1.08, direction?: THREE.Vector3) {
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-3);
    const half = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const distance = (radius * room) / Math.sin(Math.min(half, Math.atan(Math.tan(half) * this.aspect)));
    const from = direction ?? this.camera.position.clone().sub(this.controls.target).normalize();
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(from.normalize(), distance);
    this.controls.update();
    this.draw();
  }

  look(view: View) {
    const direction = {
      perspective: new THREE.Vector3(-0.55, -0.75, 0.5),
      // Not quite straight down, where the camera would have no idea which way is up.
      top: new THREE.Vector3(0, -1e-4, 1),
      front: new THREE.Vector3(0, -1, 0),
      right: new THREE.Vector3(1, 0, 0),
    }[view];
    this.frame(this.bounds, 1.02, direction);
  }

  fit() {
    this.frame(this.bounds, 1.02);
  }

  // ---- Drawing ----

  private fitHost = () => {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.controls.zoomToCursor = this.mode !== "side";
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
    this.draw();
  };

  /** Draw once on the next frame. Nothing is drawn while nothing moves. */
  draw = () => {
    this.queued ||= requestAnimationFrame(() => {
      this.queued = 0;
      this.render();
    });
  };

  render() {
    const started = performance.now();
    const { clientWidth: w, clientHeight: h } = this.host;
    const reach = this.bounds.getBoundingSphere(new THREE.Sphere());
    const distance = this.camera.position.distanceTo(reach.center);
    this.camera.far = distance + reach.radius * 2;
    this.camera.near = Math.max(this.camera.far / 20000, distance - reach.radius * 2);
    this.camera.updateProjectionMatrix();
    const pass = (side: Side | "both", x: number, width: number, vx = 0, vw = w) => {
      for (const l of this.layers) l.batch.group.visible = this.visible(l, side);
      this.renderer.setViewport(vx, 0, vw, h);
      this.renderer.setScissor(x, 0, width, h);
      this.renderer.render(this.world, this.camera);
    };
    if (!this.comparing || this.mode === "overlay") pass("both", 0, w);
    else if (this.mode === "side") {
      const half = Math.floor(w / 2);
      pass("old", 0, half, 0, half);
      pass("new", half, w - half, half, w - half);
    } else {
      const cut = Math.round(w * this.split);
      pass("old", 0, cut);
      pass("new", cut, w - cut);
    }
    this.lastFrame = performance.now() - started;
  }

  // ---- Picking ----

  private press = (e: PointerEvent) => {
    this.down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  };

  private release = (e: PointerEvent) => {
    if (e.button !== 0 || !this.down || Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) > 4) return;
    const r = this.host.getBoundingClientRect();
    this.onPick(this.pickAt(e.clientX - r.left, e.clientY - r.top));
  };

  pickAt(x: number, y: number): Picked | null {
    const { clientWidth: w, clientHeight: h } = this.host;
    let side: Side | "both" = "both";
    let u = x / w;
    if (this.comparing && this.mode === "side") {
      side = u < 0.5 ? "old" : "new";
      u = (u % 0.5) * 2;
    } else if (this.comparing && this.mode === "slider") side = u < this.split ? "old" : "new";
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(u * 2 - 1, 1 - (y / h) * 2), this.camera);
    const pixel = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * this.camera.position.distanceTo(this.controls.target)) / h;
    ray.params.Line = { threshold: pixel * 5 };
    ray.params.Points = { threshold: pixel * 6 };
    let best: (Picked & { rank: number; distance: number }) | null = null;
    for (const l of this.layers) {
      if (!this.visible(l, side)) continue;
      const hit = l.batch.pick(ray);
      if (!hit) continue;
      // Faded objects look see-through, so let clicks pass through them too.
      const rank = l.status === "unchanged" && this.faded ? 1 : 0;
      if (!best || rank < best.rank || (rank === best.rank && hit.distance < best.distance)) best = { side: l.side, object: hit.object, rank, distance: hit.distance };
    }
    return best && { side: best.side, object: best.object };
  }

  // ---- Picture ----

  /** The middle of the current view, small. Models rarely reach the edges.
   *  See-through behind the model, so it suits every color mode. */
  thumbnail(): Promise<Blob | null> {
    this.renderer.setClearAlpha(0);
    this.render();
    const from = this.renderer.domElement;
    const out = document.createElement("canvas");
    [out.width, out.height] = [128, 96];
    const scale = Math.min(from.width / 4, from.height / 3) * 0.8;
    const [w, h] = [scale * 4, scale * 3];
    const c = out.getContext("2d")!;
    c.imageSmoothingQuality = "high";
    c.drawImage(from, (from.width - w) / 2, (from.height - h) / 2, w, h, 0, 0, out.width, out.height);
    this.renderer.setClearAlpha(1);
    this.draw();
    return new Promise((done) => out.toBlob(done, "image/webp", 0.85));
  }

  /** The current view with a color key and both version names. */
  async picture(names: { old: string; new: string; file: string }): Promise<Uint8Array> {
    this.render();
    const source = this.renderer.domElement;
    const scale = source.width / Math.max(1, this.host.clientWidth);
    const foot = Math.round(72 * scale);
    const out = document.createElement("canvas");
    out.width = source.width;
    out.height = source.height + foot;
    const c = out.getContext("2d")!;
    c.fillStyle = themeColor("frame");
    c.fillRect(0, 0, out.width, out.height);
    c.drawImage(source, 0, 0);
    c.scale(scale, scale);
    const top = source.height / scale;
    const width = out.width / scale;
    const font = (weight: number) => `${weight} 13px "Instrument Sans", system-ui, sans-serif`;
    c.textBaseline = "middle";
    const clip = (text: string, max: number) => {
      if (c.measureText(text).width <= max) return text;
      while (text.length > 1 && c.measureText(`${text}…`).width > max) text = text.slice(0, -1);
      return `${text}…`;
    };
    c.fillStyle = themeColor("text");
    c.font = font(600);
    const file = clip(names.file, width * 0.3);
    c.fillText(file, 16, top + 22);
    const at = 16 + c.measureText(file).width + 14;
    c.fillStyle = themeColor("quiet");
    c.font = font(400);
    c.fillText(clip(`${names.old}  →  ${names.new}`, width - at - 16), at, top + 22);
    let x = 16;
    for (const s of STATUSES.filter((s) => this.shown.has(s))) {
      c.fillStyle = PALETTES[this.palette][s];
      c.fillRect(x, top + 45, 10, 10);
      c.fillStyle = themeColor("text");
      c.fillText(WORDS[s], x + 16, top + 50);
      x += 16 + c.measureText(WORDS[s]).width + 20;
    }
    if (this.comparing && this.mode !== "overlay") {
      c.fillStyle = themeColor("text");
      const middle = this.mode === "side" ? width / 2 : width * this.split;
      c.fillRect(middle - 0.5, 0, 1, top);
      c.fillText("Before", 16, 20);
      c.fillText("After", middle + 16, 20);
    }
    const blob = await new Promise<Blob | null>((done) => out.toBlob(done, "image/png"));
    if (!blob) throw new Error("The picture couldn't be created.");
    return new Uint8Array(await blob.arrayBuffer());
  }

  dispose() {
    cancelAnimationFrame(this.queued);
    this.resize.disconnect();
    this.clear();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}

/** Layer colors are often black or full-strength. Keep the hue, but make shapes readable on the background. */
function soften(rgb: number, light: boolean) {
  const c = new THREE.Color(rgb);
  const hsl = c.getHSL({ h: 0, s: 0, l: 0 });
  return c.setHSL(hsl.h, Math.min(hsl.s, 0.75), light ? THREE.MathUtils.clamp(hsl.l, 0.25, 0.72) : THREE.MathUtils.clamp(hsl.l, 0.42, 0.85));
}
