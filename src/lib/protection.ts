import type { CopyStatus, Project, Trouble } from "./api";
import { ago } from "./format";

export const STALE = 3 * 86_400_000;

export interface Protection {
  tone: "good" | "warn" | "danger";
  title: string;
  recording: string;
  copy: string;
  copyTone: "good" | "warn";
  stopped: boolean;
}

/** One answer to "am I protected?", from everything that could be wrong. */
export function protection(projects: Project[], trouble: Trouble, copy: CopyStatus, now: number): Protection {
  const missing = projects.filter((p) => !p.available);
  const failing = projects.filter((p) => trouble.failing[p.id]);
  const locked = projects.filter((p) => trouble.locked[p.id]);
  const last = Math.max(0, ...projects.map((p) => p.lastSavedAt ?? 0));
  const some = (list: Project[], why: string) => (list.length === 1 ? `${list[0]!.name} isn't being recorded. ${why}` : `${list.length} projects aren't being recorded.`);

  let stopped = true;
  let recording: string;
  if (trouble.lowDisk) recording = "Recording has stopped. The disk is nearly full.";
  else if (missing.length) recording = some(missing, "Its folder is missing.");
  else if (failing.length) recording = some(failing, "Click to see why.");
  else if (locked.length) recording = "A locked file isn't being recorded.";
  else {
    stopped = false;
    recording = last ? `Last save recorded ${ago(last, now)}.` : "Watching for your first save.";
  }

  let copyTone: Protection["copyTone"] = "good";
  let text: string;
  if (!copy.folder) [copyTone, text] = ["warn", "No second copy yet."];
  else if (copy.progress !== null) text = `Second copy: ${Math.floor(copy.progress * 100)}% done.`;
  // A drive that is unplugged for a while is normal. The rest need the user.
  else if (copy.errorCode && copy.errorCode !== "copy_missing") [copyTone, text] = ["warn", "The second copy has a problem."];
  else if (copy.waitingSince !== null && now - copy.waitingSince > STALE) [copyTone, text] = ["warn", copy.finished ? `Second copy is from ${ago(copy.finished, now)}.` : "The second copy hasn't been made."];
  else if (copy.errorCode) text = copy.waitingSince !== null ? "Second copy will catch up when its drive is back." : "Second copy up to date, drive unplugged.";
  else if (!copy.finished) text = "Making the first second copy.";
  else if (copy.waitingSince !== null) text = `Second copy from ${ago(copy.finished, now)}. Newer saves follow within the hour.`;
  else text = "Second copy up to date.";

  const tone = stopped ? "danger" : copyTone;
  const title = stopped ? "Something isn't being recorded" : copyTone === "warn" ? "Recording works, but the second copy needs you" : copy.waitingSince !== null || !copy.finished ? "Recorded here, still to be copied" : "Your work is protected";
  return { tone, title: !stopped && !copy.folder ? "Recorded on this PC only" : title, recording, copy: text, copyTone, stopped };
}
