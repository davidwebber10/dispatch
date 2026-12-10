import { harnessCapabilities } from '../providers/capabilities.js';
import type { Router } from 'express';
import { ownerOnlyStrict, policyRouter } from '../auth/route-policy.js';
import { ownerOnlyStrictRead } from '../auth/owner-read-proof.js';
import { AgyLogin } from '../auth/agy-login.js';
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import type { SecretsService } from '../secrets/service.js';
import { detectAllProviders, detectTailscale, type ProviderStatus } from '../setup/detect.js';
import { claudeSignedIn } from '../auth/claude-login-sources.js';
import { installProgress, installProvider, isProviderName, type NativeInstaller, type ShellRunner } from '../setup/install.js';
import { clientMessage } from '../http/client-message.js';

const SETUP_KEY = 'setup_completed_at';
const port = () => Number(process.env.PORT) || 3456;

/** A provider as the app gets it. Claude carries two answers: the default account's, and the machine's own. */
type AppProviderStatus = ProviderStatus & { machineSignedIn?: boolean | 'unknown' };

/**
 * For the app, "Claude is signed in" means: the account a new thread runs on (the default Claude
 * account) is. The machine check alone is wrong for an install whose default is a saved sign-in:
 * the New Thread window and the Setup wizard would call a working install signed out (review of
 * #189, one source for the Claude login).
 */

async function providersForApp(list: ProviderStatus[]): Promise<AppProviderStatus[]> {
  const claude = list.find((p) => p.name === 'claude');
  if (!claude || !claude.installed) return list;
  // 'unknown' stays 'unknown': the answer of one login is never borrowed for another (review round 2).
  // `machineSignedIn` is the machine's own answer, for a thread the person puts on the CLI login.
  const signedIn = await claudeSignedIn().catch(() => 'unknown' as const);
  return list.map((p) => (p === claude ? { ...p, signedIn, machineSignedIn: p.signedIn } : p));
}

export interface SetupRouterDeps {
  /** Test seam for the installs Dispatch does itself (setup/agy-install.ts). */
  nativeInstall?: NativeInstaller;
  agyLogin?: Pick<AgyLogin, 'start' | 'status' | 'submit' | 'cancel'>;
  /** Called after an Antigravity sign-in finishes so cached `agy models` refreshes on the next ask. */
  onAgyAuthChanged?: () => void;
}

export function createSetupRouter(db: Database.Database, secrets: SecretsService, runInstall?: ShellRunner, deps: SetupRouterDeps = {}): Router {
  const agyLogin = deps.agyLogin ?? new AgyLogin();
  const router = policyRouter();
  router.get('/harnesses', (_req, res) => res.json(harnessCapabilities()));

  router.get('/state', async (_req, res) => {
    const [providers, tailscale] = await Promise.all([detectAllProviders().then(providersForApp), detectTailscale(port())]);
    res.json({
      firstRun: appState.get(db, SETUP_KEY) === null,
      providers,
      tailscale,
      secrets: { connected: secrets.status().connected },
    });
  });

  // ?fresh=1 bypasses the signed-in cache. The Setup wizard's Re-check button uses it —
  // that is pressed right after signing in, the one moment a cached answer is wrong. The
  // New Thread modal omits it, so opening the modal repeatedly does not spawn three
  // status processes each time.
  router.get('/providers', async (req, res) =>
    res.json(await providersForApp(await detectAllProviders({ fresh: req.query.fresh === '1' || req.query.fresh === 'true' }))));
  router.get('/tailscale', async (_req, res) => res.json(await detectTailscale(port())));
  router.post('/complete', (_req, res) => { appState.set(db, SETUP_KEY, new Date().toISOString()); res.json({ ok: true }); });

  // POST /api/setup/install/:provider: install that CLI on this computer, then re-detect. The
  // provider name is validated against the known set BEFORE it is used to look up what to run, so
  // no request can influence it. Antigravity is not a shell command at all (setup/agy-install.ts).
  //
  // This can take minutes (Grok ships a ~130MB binary). GET on the same path says what it is doing,
  // so a screen can show progress and find the result again after a reload or a dropped request.
  //
  // OWNER ONLY, strictly: no thread, Chat or plugin key, and no credential-free script. Only the
  // owner's credential or the Dispatch page may install software.
  router.post('/install/:provider', ownerOnlyStrict, async (req, res) => {
    const name = String(req.params.provider);
    if (!isProviderName(name)) return res.status(400).json({ error: `Unknown provider: ${name}` });
    try {
      res.json(await installProvider(name, runInstall, name === 'agy' ? deps.nativeInstall : undefined));
    } catch (err) {
      res.status(500).json({ error: clientMessage(err) });
    }
  });

  router.get('/install/:provider', ownerOnlyStrictRead, (req, res) => {
    const name = String(req.params.provider);
    if (!isProviderName(name)) return res.status(400).json({ error: `Unknown provider: ${name}` });
    res.json(installProgress(name));
  });

  // Sign in from the app, for the CLIs that Dispatch can drive over pipes (auth/agy-login.ts).
  // The answers carry a sign-in link, so even the read is strictly the owner's.
  const inApp = (name: unknown) => name === 'agy';
  const NO_FLOW = { error: 'This CLI has no sign-in inside the app.' };

  router.get('/signin/:provider', ownerOnlyStrictRead, (req, res) => {
    if (!inApp(req.params.provider)) return res.status(404).json(NO_FLOW);
    res.json({ session: agyLogin.status() });
  });

  router.post('/signin/:provider', ownerOnlyStrict, async (req, res) => {
    if (!inApp(req.params.provider)) return res.status(404).json(NO_FLOW);
    try { res.json(await agyLogin.start()); } catch (err) { res.status(500).json({ error: clientMessage(err) }); }
  });

  router.post('/signin/:provider/code', ownerOnlyStrict, async (req, res) => {
    if (!inApp(req.params.provider)) return res.status(404).json(NO_FLOW);
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const id = typeof req.body?.id === 'string' && req.body.id ? req.body.id : undefined;
    try {
      const s = await agyLogin.submit(code, id);
      deps.onAgyAuthChanged?.();
      res.json(s);
    } catch (err) { res.status(400).json({ error: (err as Error).message }); }
  });

  router.delete('/signin/:provider', ownerOnlyStrict, (req, res) => {
    if (!inApp(req.params.provider)) return res.status(404).json(NO_FLOW);
    agyLogin.cancel();
    res.status(204).end();
  });

  return router;
}
