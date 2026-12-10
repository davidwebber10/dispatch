import { inheritedEnv } from './inherited-env.js';

/** Absolute path to the Tailscale CLI inside the macOS app (the App Store and the standalone app). */
export const TAILSCALE_MAC_APP_BIN = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/**
 * The environment for every run of a Tailscale binary (`tailscale`, the macOS app binary, `tailscale.exe`).
 *
 * The macOS app binary decides by itself whether it is the GUI or the CLI. Under launchd's small
 * environment it takes itself for the GUI and fails ("The Tailscale GUI failed to start ...
 * Tailscale.CLIError error 3"), so `status --json` gave nothing and the daemon saw no tailnet.
 * `TAILSCALE_BE_CLI=1` makes it the CLI. The open-source `tailscale` and `tailscale.exe` ignore it.
 *
 * The base is the daemon's environment without its own secrets (`inheritedEnv`).
 */
export function tailscaleCliEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { ...inheritedEnv(env), TAILSCALE_BE_CLI: '1' };
}

/** Upper bound for a `status --json` that keeps the peer list (a large tailnet passes Node's 1 MB default). */
export const TAILSCALE_STATUS_MAX_BUFFER = 8 * 1024 * 1024;
