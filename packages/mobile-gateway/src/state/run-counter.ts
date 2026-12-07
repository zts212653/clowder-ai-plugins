import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FILE = 'run.json';

/**
 * The gateway's run: one more on every start (config refreshes included), kept in the plugin data folder
 * next to `tls/`, so the app can order homes and write answers by (run, version) across restarts whatever
 * the clock does. It is read, counted up and written back whole (a temporary file renamed over the old
 * one) before the gateway serves anything. A folder without the file starts at 1: a wiped folder also
 * means a new certificate, so phones pair again anyway. Anything else that goes wrong fails the start.
 */
export async function nextRun(dataPath: string): Promise<number> {
  await mkdir(dataPath, { recursive: true });
  const path = join(dataPath, FILE);
  let last = 0;
  try {
    const saved = (JSON.parse(await readFile(path, 'utf8')) as { run?: unknown } | null)?.run;
    if (typeof saved !== 'number' || !Number.isSafeInteger(saved) || saved < 1) throw new Error(`${path} does not hold a run`);
    last = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const run = last + 1;
  const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ run }), { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  return run;
}
