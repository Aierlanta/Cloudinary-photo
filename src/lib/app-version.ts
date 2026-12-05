import { readFile } from 'fs/promises';
import { join } from 'path';

let cachedVersion: string | null = null;
let pendingVersionRead: Promise<string> | null = null;

export async function readAppVersion(): Promise<string> {
  if (cachedVersion !== null) {
    return cachedVersion;
  }

  if (!pendingVersionRead) {
    pendingVersionRead = (async () => {
      try {
        const versionPath = join(process.cwd(), '.version');
        const version = await readFile(versionPath, 'utf-8');
        cachedVersion = version.trim() || 'dev';
      } catch {
        cachedVersion = 'dev';
      } finally {
        pendingVersionRead = null;
      }
      return cachedVersion;
    })();
  }

  return pendingVersionRead;
}

export function __resetAppVersionCacheForTests(): void {
  cachedVersion = null;
  pendingVersionRead = null;
}
