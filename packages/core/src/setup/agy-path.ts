// Where the Antigravity CLI is. Dispatch starts it by its full path, so no PATH entry and no shell
// profile line is needed for a thread, a sign-in or a check.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The places an install puts `agy`, in the order Dispatch takes them. */
export function agyKnownLocations(home: string = os.homedir()): string[] {
  return [
    path.join(home, '.dispatch', 'tools', 'bin', 'agy'), // installed from the app (setup/agy-install.ts)
    path.join(home, '.local', 'bin', 'agy'), // Google's installer
  ];
}

/** The first known location that holds a program, or null. */
export function findAgy(home: string = os.homedir()): string | null {
  return agyKnownLocations(home).find((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  }) ?? null;
}

/** What to start: the full path, else the bare name for an install that is only on PATH. */
export function agyCommand(home?: string): string {
  return findAgy(home) ?? 'agy';
}
