import { closeSync, fsyncSync, openSync } from "node:fs";

/** Flushes a path to disk. Tests replace this to simulate a durability failure. */
export function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
