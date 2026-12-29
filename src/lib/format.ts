const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const dayYear = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

export function when(ms: number, now = Date.now()) {
  const d = new Date(ms);
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return `Today, ${time.format(d)}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${time.format(d)}`;
  return `${(d.getFullYear() === today.getFullYear() ? day : dayYear).format(d)}, ${time.format(d)}`;
}

export function ago(ms: number, now = Date.now()) {
  const min = Math.floor((now - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.floor(min / 60)} h ago`;
  return min < 2880 ? "1 day ago" : `${Math.floor(min / 1440)} days ago`;
}

export function size(bytes: number) {
  if (bytes < 1000) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  do {
    n /= 1000;
    i++;
  } while (n >= 999.5 && i < units.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;
export const extension = (path: string) => (baseName(path).includes(".") ? baseName(path).split(".").pop()!.toLowerCase() : "");
export const isRhino = (path: string) => extension(path) === "3dm";
