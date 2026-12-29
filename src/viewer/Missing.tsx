import type { SceneObject } from "../engine/types";
import { count } from "../lib/format";

/** Never a silent gap: say how many objects are boxes, and what to do about it. */
export function Missing({ objects }: { objects: SceneObject[] }) {
  const bare = objects.filter((o) => o.missing === "no-mesh").length;
  const part = objects.filter((o) => o.missing === "part-mesh").length;
  const other = objects.filter((o) => o.missing === "not-drawn").length;
  if (!bare && !part && !other) return null;
  return (
    <div className="space-y-1.5 text-quiet">
      {bare + part > 0 && (
        <p>
          <span className="text-text">{bare ? `${count(bare, "object")} shown as ${bare === 1 ? "a box" : "boxes"}` : `${count(part, "object")} only partly drawn`}.</span> The file has no display
          mesh for {bare + part === 1 ? "it" : "them"}. To fix this, open it in Rhino, switch to Shaded view and save again.
        </p>
      )}
      {other > 0 && <p>{count(other, "text, dimension, light or hatch", "texts, dimensions, lights or hatches")} shown as {other === 1 ? "a box" : "boxes"}. These aren't drawn yet.</p>}
    </div>
  );
}
