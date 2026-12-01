import { execFile } from "node:child_process";

/** No scheduled requests while the Mac has had no input for longer than this. */
export const IDLE_THRESHOLD_SECONDS = 300;

/** Extracts `HIDIdleTime` (nanoseconds) from `ioreg -c IOHIDSystem -d 4` output, as seconds. */
export function parseIdleSeconds(output: string): number | null {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(output);
  if (!match) return null;
  return Number(match[1]) / 1e9;
}

/** Unreadable idle time (null) counts as active, i.e. plain interval polling. */
export function isIdle(idleSeconds: number | null): boolean {
  return idleSeconds !== null && idleSeconds > IDLE_THRESHOLD_SECONDS;
}

export type RunIoreg = () => Promise<string>;

export const runIoreg: RunIoreg = () =>
  new Promise((resolve, reject) => {
    execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

export async function readIdleSeconds(run: RunIoreg = runIoreg): Promise<number | null> {
  try {
    return parseIdleSeconds(await run());
  } catch {
    return null;
  }
}
