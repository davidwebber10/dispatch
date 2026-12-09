# Agent setup instructions

You are an AI coding agent setting up **Dispatch** on the user's macOS machine. Follow these
steps in order. They are **idempotent** — safe to re-run. Stop and ask the user only when a
step needs a credential or a decision you can't make safely.

The human-readable setup guide (with expected output and troubleshooting) is [`docs/setup.md`](docs/setup.md).

## Goal

A running Dispatch daemon on `http://localhost:3456`, optionally exposed publicly via
Cloudflare Tunnel + Access, with the user's agent CLIs (Claude Code, Codex) installed and
authenticated so Dispatch can spawn them.

## 0. Confirm the environment

```bash
uname -s            # expect: Darwin (macOS). The daemon is launchd-based.
node -v             # need >= 22.13
pnpm -v             # need >= 11 (install: npm i -g pnpm  OR  corepack enable)
git --version
```

If Node or pnpm is missing, install them (Homebrew: `brew install node pnpm`) before continuing.

## 1. Verify the agent CLIs are installed and authenticated

Dispatch does **not** log these in for you — it spawns them as terminals, so they must already
be on the same `PATH` and signed in as the user who will run the daemon. See
[`docs/providers.md`](docs/providers.md) for details.

```bash
command -v claude && claude --version    # Claude Code
command -v codex  && codex --version     # Codex
```

- If a binary is missing, install it (see `docs/providers.md`) — do **not** guess the package name; use the one documented there.
- **Authentication is interactive.** Do not attempt to automate or fake a login. If a CLI is
  not authenticated, tell the user to run `claude` / `codex` once in their own terminal and
  complete the sign-in, then continue. Their credentials live in the CLIs' own config dirs
  (e.g. `~/.claude`, `~/.codex`), independent of Dispatch.

## 2. Build and install the daemon

From the repo root (on a fresh clone `packages/cli/dist` does not exist yet, so run the installer
first; later rebuilds can use `./bin/dispatch build`). The full human guide is [`docs/setup.md`](docs/setup.md).

```bash
./scripts/install.sh      # check prerequisites, pnpm install + build, write the launchd plist, start it
./bin/dispatch status     # confirm it is loaded and HTTP-reachable
```

`dispatch status` should report the daemon `loaded yes` and HTTP `reachable at
http://localhost:3456`. If not, check `./bin/dispatch logs` and report the error.

Smoke test:

```bash
curl -fsS http://localhost:3456/api/sessions >/dev/null && echo OK
open http://localhost:3456   # optional: confirm the UI loads
```

## 3. (Optional) Expose it publicly

If the user wants remote access, follow [`docs/cloudflare.md`](docs/cloudflare.md) to set up a
Cloudflare Tunnel and a Zero Trust Access policy. Several steps there are interactive (browser
login to Cloudflare, choosing a hostname, adding the user's email to the Access policy) — hand
those to the user rather than guessing.

## Guardrails

- **Never commit secrets.** Cloudflare tunnel credentials (`~/.cloudflared/*.json`), the
  SQLite DB, and `.env` files must stay out of git — `.gitignore` already excludes them.
- **Don't fabricate auth.** Sign-in flows for Claude Code, Codex, and Cloudflare are the
  user's to complete interactively.
- **The data dir is `~/.dispatch`** (SQLite + runtime). Don't delete it unless the user asks.
- **Logs:** `~/Library/Logs/dispatch/` and `./bin/dispatch logs -f`.
- Prefer the `dispatch` CLI over hand-running `launchctl`.
- **Test runs:** if you changed code, run the affected test files, then the full suite once at the end.
  If you did not change code, run single files only. Do not pipe a test run through `head` or `tail`;
  write the output to a file, then read the file. If a run that you did not start is alive, wait.
  Never kill a process that you did not start.

## Harness-neutral features

Build every feature on a core abstraction, never against one harness (Claude Code, Codex, Grok,
OpenCode, Antigravity, the next one).

- Core defines one interface for the feature. Each harness supplies an adapter behind it, with a
  capability flag for each thing it can or cannot do (example: `SubagentSupport` in
  `packages/core/src/structured/shared/subagents.ts`, with `subagents`, `stop` and `message`).
- A harness that does not support the feature says so through its flag. It does not fake it.
- The web reads only the interface and the flags. Do not write `type === 'claude-code'` or a
  similar harness test in a view. Show or hide each control from its flag alone.
- A new harness gets the feature by adding its adapter. No view changes.

## Useful commands

```bash
dispatch restart      # after pulling changes or editing config
dispatch update       # move to the newest published release on main, rebuild + restart
dispatch uninstall    # remove the daemon (keeps ~/.dispatch)
PORT=4000 dispatch install   # use a non-default port
```

## Cutting a release

Shipping a new version is a **git tag + a GitHub Release**, driven by `dispatch release`.
Three things must land on `main` **before** you tag, and the command refuses if any is
missing:

1. **The version in all four `package.json`** (root + cli + core + web). The daemon reports
   its running version from `packages/core/package.json` alone, so bumping only the root
   ships an update that applies cleanly and then re-announces itself forever (v2.31.0 did).
   `dispatch release` refuses and names every laggard file.
2. **A release note at `docs/releases/vX.Y.Z.md`.** It becomes the GitHub Release body and is
   what users read in the update prompt before they install. It is required, not optional.
3. **Your actual changes**, obviously.

**Releases go only through `dispatch release`. Never by hand.** Do not run `git tag`, `git push` of
a tag, or `gh release create` yourself, and never bump one `package.json` alone. A hand cut skips
the guards above: release 4.7.8 shipped with the root on 4.7.8 and core on 4.7.7, so every install
offered it again after taking it. A test (`packages/core/tests/release-versions.test.ts`) fails when
the four versions differ. An install moves only to a PUBLISHED GitHub release whose tag is on `main`
(`packages/core/src/update/target.ts`), so a stray tag is ignored, but older installs still take the
highest tag on origin: keep origin's `vX.Y.Z` tags to published releases on `main`.

The full runbook — the three-things model, the note template, and the worktree caveat — is in
[`docs/RELEASING.md`](docs/RELEASING.md).

```bash
# after your changes are on origin/main:
#   1. bump the version in all four package.json (root + cli + core + web)
#   2. write docs/releases/vX.Y.Z.md   (required)
#   3. git commit -am "chore(release): X.Y.Z — <headline>" && git push origin main
./bin/dispatch release        # tags, pushes the tag, cuts the GitHub Release
```

A release is **not** a deploy: it never builds, restarts, or updates any machine. Installs
upgrade themselves with `dispatch update`; deploying to the user's own Mac mini is opt-in —
**ask first**.
