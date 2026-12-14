// A cross-process lock for the build output (dist/). Several test runs may build and pack at once; dist/ is shared, so they take turns.
// The lock is a directory created atomically. A lock older than ten minutes is considered abandoned and is taken over.
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function acquireBuildLock(root, timeoutMs = 600_000) {
  const dir = join(root, ".build-lock");
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(dir);
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(dir).mtimeMs > 600_000) rmSync(dir, { recursive: true, force: true });
      } catch { /* released meanwhile */ }
      if (Date.now() > end) throw new Error("could not take the build lock");
      await wait(150);
    }
  }
}
