# Set up Dispatch

This page takes you from zero to a running Dispatch, then covers the optional parts.
Setting it up with an AI agent? Point the agent at [`AGENTS.md`](../AGENTS.md).

## 1. What you get

- A background service (the daemon) on your computer at `http://localhost:3456`.
- A web app that drives your agent CLIs (Claude Code, Codex, OpenCode, Grok, Antigravity) and plain shells.
- The service starts again on its own when you log in.

## 2. Requirements

| Need | Version | Check |
|---|---|---|
| macOS, or Windows 10/11 with WSL2 | | `uname -s` prints `Darwin` |
| Node.js | 22.13 or newer | `node -v` |
| pnpm | 11 or newer | `pnpm -v` |
| git | any | `git --version` |

- Install pnpm with `npm i -g pnpm` or `corepack enable`.
- On Windows, run [`scripts/install-windows.ps1`](../scripts/install-windows.ps1) from PowerShell. It installs WSL2 and Ubuntu, then runs the normal installer inside Ubuntu. It can ask for a reboot: run it again after the reboot. The real-hardware checklist is [wsl2-bring-up.md](wsl2-bring-up.md).
- Native Linux runs only in the foreground (`./bin/dispatch run`). `install` does not work there.

## 3. Install

Pick one way.

### A. One command

```bash
curl -fsSL https://raw.githubusercontent.com/davidwebber10/dispatch/main/scripts/install.sh | sh
```

The script:

1. Checks git, Node 22.13+ and pnpm.
2. Clones Dispatch to `~/.dispatch/app`.
3. Builds it and installs the bundled tools.
4. Installs and starts the daemon.
5. Links `dispatch` into `/usr/local/bin` or `~/.local/bin` when one of them is writable.
6. Opens `http://localhost:3456`.

Your Dispatch folder is then `~/.dispatch/app`.

### B. From a clone

1. Clone the repository.

   ```bash
   git clone https://github.com/davidwebber10/dispatch.git
   ```

2. Go into the folder. This is your Dispatch folder. Run every later command from it.

   ```bash
   cd dispatch
   ```

3. Run the installer. Inside a clone it uses that clone and does not clone again.

   ```bash
   ./scripts/install.sh
   ```

> A fresh clone has no built CLI yet, so `./bin/dispatch build` fails there with
> `Cannot find module '.../packages/cli/dist/index.js'`. The installer builds it first. To do it by
> hand, run `CI=true pnpm install`, then `pnpm -r run build`, then `./bin/dispatch build`, then
> `./bin/dispatch install`.

To check the requirements without installing, run `./scripts/install.sh --check`.

### Check that it runs

```bash
./bin/dispatch status
```

Expected output (the pid differs):

```
loaded yes (pid 43575)
HTTP: reachable at http://localhost:3456
Network: other devices need the access token or a sign-in code (run "dispatch access").
Tailscale devices without sign-in: off (each device signs in once)
Cloudflare Access check: off
Listens on: all interfaces
  ...
```

`loaded yes` and `HTTP: reachable` are the two lines that matter. If you do not see them, run
`./bin/dispatch logs` and read the end of `dispatch.err.log`.

Open the app:

```bash
open http://localhost:3456
```

### Optional: put `dispatch` on your PATH

Install method A does this for you. For a clone:

```bash
ln -s "$PWD/bin/dispatch" /usr/local/bin/dispatch
```

The rest of this page writes `./bin/dispatch`. With the link, `dispatch` works from any folder.

## 4. Sign in your agent CLIs

Dispatch does not sign in your agents. It starts their CLIs as you, so each CLI must be on your
login shell `PATH` and signed in as the same macOS user that runs the daemon.

1. Check what you have:

   ```bash
   command -v claude && claude --version
   ```

   ```bash
   command -v codex && codex --version
   ```

2. Install a missing CLI with the command in [providers.md](providers.md). Do not guess package names.
3. Sign in once in your own terminal. Run `claude`, or `codex`, and follow the prompt.
4. If you installed a CLI after the daemon started, run `./bin/dispatch restart`. The daemon then reads your `PATH` again.

Chat (the second icon in the left rail) needs Claude Code, with access to Opus and Haiku.

OpenCode, Grok and Antigravity have their own steps in [providers.md](providers.md). The setup
wizard (next section) can install some CLIs for you. It never signs you in to Claude Code or Codex.

## 5. First run

1. Open `http://localhost:3456` on the computer that runs Dispatch. This browser needs no sign-in.
2. The **Set up Dispatch** wizard opens. It has three steps:
   - **Agents**: shows which CLIs are installed and signed in, with an Install button for a missing one. Select **Re-check** after you sign in.
   - **Mobile**: shows your Tailscale address and a QR code when Tailscale runs.
   - **Secrets**: connects Doppler. You can skip it.
3. Select **Finish**, or **Skip all**.

To open the wizard again, go to **Settings → About & updates → Re-run setup wizard**.

### Sign in another device

A browser on the computer that runs Dispatch, at `localhost`, needs no sign-in. Every other
device signs in once per browser, your own Tailscale devices too, unless you turn on **Settings →
Devices & access → Tailscale** (off by default; see [network-access.md](network-access.md)). Use one of these:

- **A code (best for a phone).** On a signed-in browser, open **Settings → Devices & access** and select **Make a code**. Scan the QR code with the phone. The code works once and lasts 5 minutes.
- **The access token.** Run `./bin/dispatch access` on the computer that runs Dispatch. Paste the token on the other device's sign-in page.

`./bin/dispatch access` refuses to run inside a Dispatch thread. Run it in your own terminal.
`./bin/dispatch access rotate` makes a new token and signs out every device. Details:
[network-access.md](network-access.md).

## 6. Optional: reach it from your phone or another computer

| Option | What you get | Guide |
|---|---|---|
| Tailscale | Private access from your own devices, no public address | below |
| Cloudflare Tunnel + Access | A public `https://` name behind a Cloudflare sign-in | [cloudflare.md](cloudflare.md) |

**Tailscale.** Install Tailscale on this computer and on your phone, and sign in to the same
account on both. Dispatch is then at `http://MACHINE:3456`. The wizard's **Mobile** step shows the
exact address and a QR code. Each device signs in once with a code, unless you turn on the Tailscale
switch in **Settings → Devices & access**.

**Alerts and the installed app need HTTPS.** On a plain `http://` address the browser gives no
service worker, so the alert bells do not show and the app cannot be installed. To get an HTTPS
address on Tailscale, run this on the computer that runs Dispatch:

```bash
tailscale serve --bg 3456
```

Then open `https://MACHINE.TAILNET.ts.net` on the phone. **Settings → Devices & access** puts this
https address in the pairing QR code when it finds it (it is first choice when you open Settings on
this computer; on another address a **Use the Tailscale https address** button offers it). On an iPhone, add Dispatch to the Home
Screen from that address before you turn on alerts. If you added it from an `http://` address
before, delete it and add it again from the HTTPS address.

**Cloudflare.** Follow [cloudflare.md](cloudflare.md). After the tunnel works, either sign in
once per browser, or trust the name and turn on the Access check:

```bash
./bin/dispatch access allow-host dispatch.example.com
```

```bash
./bin/dispatch access cloudflare --team-domain YOUR-TEAM.cloudflareaccess.com --aud YOUR-AUD-TAG
```

**Only this computer?** Make the daemon listen on loopback only. `tailscale serve` and a tunnel
still work, because they connect over loopback.

```bash
DISPATCH_BIND=127.0.0.1 ./bin/dispatch install
```

### iPhone app

Dispatch for iPhone is a native app for Chat, with notifications. You build it on this Mac with
Xcode and your own Apple account, and install it on your iPhone with a cable. The guide, from zero
to a paired iPhone with notifications: [ios-app.md](ios-app.md).

## 7. Optional: your own share server (advanced)

Sharing a thread needs no setup: Dispatch shares through lookwith.me, the relay built into Dispatch
(see [sharing.md](sharing.md)). Skip this step unless you want a relay of your own, with no shared
budget, on a domain that you own. Then you deploy a small Cloudflare Worker (`services/lookwith`).

You need:

- a Cloudflare account, with your domain on it;
- `npx wrangler login`, run one time.

Steps:

1. See the steps without running them:

   ```bash
   ./bin/dispatch share-server deploy --domain share.example.com --print
   ```

2. Deploy:

   ```bash
   ./bin/dispatch share-server deploy --domain share.example.com
   ```

   The last line says `Share server is up at https://share.example.com`. A new custom domain can take
   a few minutes to answer. You do not need to restart Dispatch.

3. Check it:

   ```bash
   ./bin/dispatch share-server status
   ```

To make a new owner secret (the old one stops working):

```bash
./bin/dispatch share-server rotate
```

The domain is a bare host name: no `https://`, no port, no path. On macOS the owner secret goes to
the login Keychain. You can also set the URL and the secret in **Settings → Sharing → Advanced → Use my
own server**. How to share
a thread: [sharing.md](sharing.md).

## 8. Optional: secrets (Doppler)

Connect one Doppler project and config in **Settings → Secrets**, or in the wizard's **Secrets**
step. Threads then get the Doppler tools. A new connection gives `DOPPLER_TOKEN` only to the
threads that you turn on. Details: [secrets.md](secrets.md).

## 9. Everyday commands

Run these from your Dispatch folder.

| Command | What it does |
|---|---|
| `./bin/dispatch status` | Shows if the daemon is loaded and answers |
| `./bin/dispatch logs` | Prints the last 200 lines of each log |
| `./bin/dispatch logs -f` | Prints them, then follows new lines |
| `./bin/dispatch restart` | Restarts the daemon |
| `./bin/dispatch stop` | Stops the daemon |
| `./bin/dispatch start` | Starts the daemon |
| `./bin/dispatch update` | Moves to the newest published release, builds, restarts |
| `./bin/dispatch run` | Runs Dispatch in the foreground (Ctrl-C stops it) |
| `./bin/dispatch uninstall` | Removes the daemon. Keeps `~/.dispatch` |
| `./bin/dispatch access` | Prints the access token for another device |

**Another port.** `install` writes the port into the service:

```bash
PORT=4000 ./bin/dispatch install
```

Every later command reads `PORT` too and assumes `3456` without it. So run
`PORT=4000 ./bin/dispatch status`, and so on.

**Usage statistics.** Dispatch sends a small anonymous report (counts only) about every 6 hours.
Turn it off in **Settings → About & updates**.

## 10. Where things live

| What | Where |
|---|---|
| Data (database, access token, settings, plugins) | `~/.dispatch` |
| Logs | `~/Library/Logs/dispatch/` (`dispatch.out.log`, `dispatch.err.log`) |
| The launchd service | `~/Library/LaunchAgents/com.dispatch.server.plist` |
| The app, after install method A | `~/.dispatch/app` |

`./bin/dispatch uninstall` keeps `~/.dispatch`. To delete your data too, run `rm -rf ~/.dispatch`.
After install method A this also deletes the app.

## 11. Troubleshooting

| Problem | Fix |
|---|---|
| `Cannot find module '.../packages/cli/dist/index.js'` | The clone is not built. Run `./scripts/install.sh`, or `CI=true pnpm install` and `pnpm -r run build`, then try again. |
| `Node 22.13.0 or newer is required (pnpm 11 needs it)` | Switch to Node 22.13 or newer (`fnm use` or `nvm use` in the folder reads `.nvmrc`), then try again. An update stuck on an old Node: [node-version-recovery.md](node-version-recovery.md). |
| `better-sqlite3 still does not load` or `node-pty still does not load` | The native module is built for another Node. Run `./bin/dispatch build` with the Node that runs the daemon, then `./bin/dispatch restart`. |
| `status` shows `HTTP: not responding`, and the log says `Port 3456 is already in use` | Another program holds the port. Find it with `lsof -iTCP:3456 -sTCP:LISTEN`, or use another port: `PORT=4000 ./bin/dispatch install`. |
| `status` shows `loaded no` | Run `./bin/dispatch install` again. It is safe to run more than once. |
| `command not found` for `claude` or `codex` in a thread | The CLI is not on your login shell `PATH`. Check `command -v claude` in a new terminal, then `./bin/dispatch restart`. |
| A CLI works in your terminal but not in Dispatch | Sign in again as the same macOS user that runs the daemon, then `./bin/dispatch restart`. |
| No alert bells, or no Install option for the app | The address is plain `http://`. Use an HTTPS address (`tailscale serve` or Cloudflare), see section 6. |
| A phone shows the sign-in page | Expected: every device signs in once (a Tailscale device too, while the Tailscale switch is off). Make a code in **Settings → Devices & access**. |
| `Run this in your own terminal, not in a Dispatch thread.` | `access` and `doctor` refuse inside a thread. Run them in a normal terminal. |
| One thread is stuck | `./bin/dispatch doctor THREAD-ID` explains its state. |

## 12. For AI agents

Follow [`AGENTS.md`](../AGENTS.md). It has the same steps, plus the rules for an agent.
