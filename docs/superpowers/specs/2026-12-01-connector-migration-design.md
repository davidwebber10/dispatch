# Move the owner's connectors into Dispatch integrations

Date: 2026-12-01. Status: draft for owner review. Nothing here is approved yet. The Atlassian
pilot in section 5 ran on 2026-12-01 and passed. No connector is turned off.

## 1. Intent

Every agent in Dispatch gets the same tools: Claude Code threads, Codex (GPT) threads, and Chat.
Today the owner's tools live in three places that do not agree:

- the claude.ai connectors, which only Claude Code and Chat on a Claude login can use;
- the Codex plugins, which only Codex threads can use;
- Dispatch integrations (Settings, Integrations), which every harness gets (see
  `docs/integrations.md`).

The end state: each tool the owner uses is a Dispatch integration. Then the owner can turn off
the claude.ai connectors and the Codex plugins, and use GPT inside Dispatch on the owner's Mac
with the same abilities as Claude. A hosted web client (ChatGPT in the browser) and the company
hosted platform are out of scope for now.

## 2. What we have today

Already Dispatch integrations, all enabled: a Databricks server (local, through `doppler run`),
two company remote servers, a Files.com remote server, a local Google Chat search index, and a
local meeting-notes app. Doppler and the Dispatch peer tools are built in.

Still outside Dispatch, with real tool calls in the last 60 days:

| Tool | Claude calls | Codex calls | Where it lives now |
| --- | --- | --- | --- |
| Google Drive, Sheets, Docs | about 540 | about 2,300 | claude.ai connectors; Codex plugins |
| Gmail | 742 | 177 | claude.ai connector; Codex plugin |
| Jira and Confluence | about 345 (both together) | | claude.ai connector; Codex plugin |
| Google Chat (send and live search) | 222 | | claude.ai connector |
| Slack | 117 | 245 | claude.ai connector; Codex plugin, now off |
| Shopify | 118 | | claude.ai connector |
| Google Calendar | 66 | | claude.ai connector; Codex plugin |
| Lucid | 0 | | claude.ai connector |
| Claude Docs | 19 | | claude.ai only; cannot move |

The Codex plugins on the owner's Mac: Gmail, Google Calendar, Google Drive, documents,
spreadsheets, presentations, GitHub, Figma, Atlassian Rovo, superpowers and build-macos-apps.
Slack is off.

Two facts limit the order of the work:

- Chat and Talk use the claude.ai Gmail and Calendar connectors today. So those two connectors
  stay on until their replacements have worked in Chat too.
- Claude Docs has no MCP server outside claude.ai. We drop it; 19 calls in 60 days is small.

## 3. How a connector becomes an integration

There are three shapes. Each new integration uses one of them.

**A. Remote server with a browser sign-in (OAuth).** The integration row holds only the URL.
Dispatch starts `npx -y mcp-remote@0.14.3` with the URL for each thread. `mcp-remote` keeps the
sign-in in `~/.mcp-auth/mcp-remote-v1/`, in files named by an MD5 hash of the URL (plus any
headers). All threads of the same OS user share that one sign-in, and `mcp-remote` refreshes the
access token with the refresh token. A company remote server already works this way, since
2026-09-30. Atlassian works this way (section 5). Google and Slack need extra flags (section 6).

**B. Remote server with a key.** The row holds the URL and a header such as
`Authorization=Bearer ${NAME}`. The value comes from Doppler at server start, as
`docs/integrations.md` describes.

**C. Local command.** A stdio server, with any key as an env `${NAME}` ref.

Rules for every new row:

- **Name.** A short plain name (`atlassian`, `gmail`, `google-drive`). It must not match a Codex
  plugin server name (for example `atlassian-rovo`) or a claude.ai name, so the tools of the two
  paths never collide.
- **Sign in first, then add the row.** Section 6 explains why: a row without a sign-in opens a
  browser tab at each thread start.
- **Read before write.** Each pilot uses read calls only. Writes come after the owner says so.

## 4. Order of work

1. **Atlassian (Jira, Confluence).** Pilot done on 2026-12-01 (section 5).
2. **Google Workspace** through Google's official remote MCP servers: Gmail, Drive, Docs, Sheets,
   Calendar, Chat. Section 7 has the setup and the open questions.
3. **Slack** through the official server `https://mcp.slack.com/mcp`. It needs a Slack app of our
   own and admin approval (section 8).
4. **Shopify.** There is no one-for-one replacement. The owner decides read-only or write access
   to the live store first (section 9).
5. **Cutover**, one tool at a time. Turn off a claude.ai connector (and the matching Codex plugin)
   only after its replacement worked in a Claude thread and a Codex thread for about a week. For
   Gmail and Calendar, Chat and Talk must also work on the replacement first.

## 5. Atlassian pilot (2026-12-01)

**The row.** Name `atlassian`, type remote, URL `https://mcp.atlassian.com/v1/mcp`, no headers, no
env. It runs as `npx -y mcp-remote@0.14.3 https://mcp.atlassian.com/v1/mcp`. It holds no secret.

**The sign-in.** Before the row existed, we ran the same `mcp-remote` version once by hand:

```
npx -y -p mcp-remote@0.14.3 mcp-remote-client https://mcp.atlassian.com/v1/mcp
```

It registered a client with Atlassian (dynamic client registration, public client, no client
secret), opened the browser, and the owner clicked Accept. The tokens went to
`~/.mcp-auth/mcp-remote-v1/` (0600). The access token lasts about 8 hours, and there is a refresh
token. Granted scope as `mcp-remote` sees it: `openid email profile`; Atlassian maps the product
access on its side.

**The threads.** One new Claude Code thread and one new Codex thread, both started after the row
was added, made read calls only, on the `atlassian` server and no other path:

| Step | Claude Code thread | Codex thread |
| --- | --- | --- |
| Tools offered | 37 tools as `mcp__atlassian__*` (deferred, found with ToolSearch) | 38 tools on server `atlassian` (called from code mode as `tools.mcp__atlassian__*`) |
| Site | `getAccessibleAtlassianResources`: the company site and its cloudId | the same |
| Jira issue | `getJiraIssue` with the cloudId, one known issue key, fields summary and status: correct summary and status | the same issue: the same answer |
| Confluence | `searchConfluenceUsingCql`, `text ~ "release notes" AND type = page`, limit 5: 5 results | `searchConfluenceUsingCql`, `type = page AND title ~ "release notes"`, limit 25: 12 results |

There is no tool named `searchConfluence` on this server; `searchConfluenceUsingCql` is the search
tool. Neither thread made a write. The Codex session log shows only the `atlassian` server; the
`atlassian-rovo` plugin was not called.

**A notice from Atlassian.** Every response says `/v1/mcp` is deprecated and goes away on
2027-03-01. The replacement is `https://mcp.atlassian.com/v2/mcp`. We checked v2 on 2026-12-01:
it uses a different sign-in server (`auth.atlassian.com`), still supports dynamic client
registration, and offers fine-grained scopes, for example `read:jira:agent-interface`,
`search:confluence:agent-interface`, and separate `write:` and `delete:` scopes. So v2 can give
agents read-only Jira and Confluence, which v1 cannot. Moving the row to v2 changes the URL, so it
needs one more browser sign-in. See decision 1.

## 6. What Dispatch does not handle yet (code gaps, not built)

The pilot worked because we signed in by hand first. These are the gaps a second user, or the
next connector, would hit. None of them is built. Each needs the owner's go.

**Gap 1: no sign-in step, and a missing sign-in opens a browser tab per thread.** With no token,
every thread start runs `mcp-remote`, which starts the OAuth flow and opens a browser tab.
`mcp-remote` stops a second flow only while the first one's callback server is still up. Meanwhile
the harness gives up on the server: Claude Code waits `MCP_TIMEOUT` (Dispatch sets 30 seconds),
and Codex waits its own startup timeout (Dispatch sets none, so Codex's default applies). So the
thread starts without the tools, and the owner sees a tab with no context. The fix: a **Sign in**
button on a remote integration card. It runs `mcp-remote-client` for that URL once, in the daemon,
with the same pinned version, and shows "signed in" or "needs sign-in". The daemon checks for the
token file (by the same URL hash) before it hands a remote row to a thread, and leaves out a row
that needs a sign-in, with one notice line instead of a tab.

**Gap 2: a remote row cannot pass `mcp-remote` flags.** The row has a URL and headers only. Google
and Slack need more:

- Google does not document dynamic client registration, and Slack says it does not support it.
  Both need our own OAuth client: `--static-oauth-client-info`, which holds a client id and, for
  Slack and for a Google web client, a client secret.
- Atlassian v2 and Google need a chosen scope list (`--static-oauth-client-metadata` with
  `scope`), or `mcp-remote` asks for every scope the server offers, writes and deletes included.
- A slow sign-in may need `--auth-timeout`.

`mcp-remote` reads both JSON flags from a file when the value starts with `@`, so no secret has
to be on a command line. The fix: an optional OAuth block on a remote row (client id, client
secret as a `${NAME}` ref, scopes). The launcher writes the JSON to a 0600 file in its own folder
and passes `@file`. The client id and scopes are not secret; the client secret is resolved from
Doppler like any other ref.

A stopgap that needs no code: a local-command row (shape C) that runs
`npx -y mcp-remote@0.14.3 URL --static-oauth-client-info @FILE --static-oauth-client-metadata @FILE`
with the two JSON files kept 0600 outside the repo. It works today, but the secret then lives in a
file that Dispatch does not manage.

**Gap 3: a failed refresh is silent.** When a refresh token expires or the owner revokes access,
`mcp-remote` fails at start, and the thread just has no tools. For a row without refs, the error
goes to the CLI's MCP log only. The fix belongs with gap 1: the integration card shows the last
start result per row.

**Gap 4: the sign-in belongs to one OS user.** The token files are under the user's home. If
Dispatch runs threads as a separate agent user (privilege separation), that user has no sign-in.
Not a problem on the owner's Mac today. A later design must say where shared sign-ins live.

**Gap 5: duplicate tools during the overlap.** Until cutover, a Claude thread sees both
`mcp__claude_ai_Atlassian_MCP__*` and `mcp__atlassian__*`, and a Codex thread can see the plugin
and the integration. An agent may pick either. That is fine for the pilot. At cutover the old path
goes off, so the overlap ends.

## 7. Google Workspace

Google publishes official remote MCP servers (streamable HTTP) for Gmail, Drive, Docs, Sheets,
Slides, Calendar, Chat, Tasks and People. Each product has its own URL, in the form
`https://PRODUCTmcp.googleapis.com/mcp/v1` (for example `gmailmcp`, `drivemcp`, `docsmcp`,
`sheetsmcp`, `calendarmcp`, `chatmcp`). So Google is six rows, not one.

What the docs say (developers.google.com/workspace/guides/configure-mcp-servers, read
2026-12-01):

- **Auth:** OAuth 2.0 for the user. The OAuth client must have "Use this client for an
  AI-powered agent" turned on, or every call fails with a generic `invalid token`. Desktop clients
  are allowed for personal use. Dynamic client registration is not documented, so we bring our
  own client (gap 2).
- **APIs:** each MCP service must be enabled in the Cloud project (`gmailmcp`, `drivemcp`,
  `docsmcp`, `sheetsmcp`, `calendarmcp`, `chatmcp`), plus the matching product APIs.
- **Refresh:** a web client must ask for offline access, or the sign-in lasts an hour.
- **Docs and Sheets editing:** the Docs server has `read_doc` and `update_doc`, and the Sheets
  server has value, formula and sheet writes. So editing does not depend on Drive.
- **Gmail drafts only:** Gmail has `create_draft`. The owner never wants agents to send mail. The
  `gmail.compose` scope allows sending, so a scope alone does not stop a send; we must check the
  Gmail server's tool list and, if it has a send tool, block that tool for every harness.
- **Admin:** the docs say Workspace admins control OAuth app access for external agents.

The owner already has a Cloud project with an Internal consent screen (company accounts only, so
no 7-day token expiry for unverified apps). It has a desktop client and a web client from an
earlier setup.

Open items: which APIs are enabled on that project; whether the existing desktop client can turn
on the AI-agent setting or a new client is needed; whether the Workspace admin must allow the
client; and how to block Gmail send.

Google Chat today has two paths: the claude.ai connector (send and live search, 222 calls) and a
local search index (already a Dispatch integration). The official `chatmcp` server would replace
the connector. Sending chat messages stays behind the owner's say-so, as today.

## 8. Slack

The official server is `https://mcp.slack.com/mcp` (streamable HTTP). From docs.slack.dev
(read 2026-12-01):

- It needs a registered Slack app with a fixed app id, internal or directory-published, with its
  own client id and client secret (a confidential client). No dynamic client registration.
- Workspace admins approve and manage MCP clients.
- Read tools: search messages and files, read channels and threads, users, canvases. Write tools:
  send, schedule, draft, react, canvases, files, lists.
- The docs do not name Claude Code or Codex as tested clients.

So Slack needs gap 2 (or the stopgap), an app owner, and an admin approval.

## 9. Shopify

The claude.ai Shopify connector reads store data through GraphQL and can also write (products,
inventory, discounts, themes). We found no official merchant-store MCP server with the same reach
that runs outside claude.ai. Options: a custom app on the store with an Admin API token (shape B,
or a local server), scoped read-only or read-write. The owner decides the access level before any
build, because the target is the live store.

## 10. What can break, and the way back

- **A new integration fails to start.** The thread starts without those tools. The claude.ai
  connector and the Codex plugin stay on until cutover, so the agent still has a path. Way back:
  turn the row off in Settings, Integrations. That applies to the next thread start.
- **A sign-in expires.** Run the sign-in command again (or, after gap 1, press Sign in).
- **An agent writes where it should only read.** Today Atlassian v1 grants write. Way back: revoke
  the app in the Atlassian account's connected apps. Prevention: v2 with read scopes (decision 1).
- **Cutover removes a tool too early.** Way back: turn the claude.ai connector back on. Nothing in
  Dispatch blocks that.

## 11. Decisions for the owner

1. **Move the Atlassian row to v2 now, read-only?** Recommended: yes, before the next connector.
   It needs one more browser click. A read-only scope list needs gap 2 or the stopgap. Without
   that, v2 asks for every scope, write included.
2. **Build gaps 1 and 2 before Google?** Recommended: yes, as one small PR. Google is six rows and
   six sign-ins; without the Sign in button each missing sign-in opens tabs at thread start.
3. **Google client:** use the existing desktop client (if it can take the AI-agent setting) or
   make a new one. Recommended: a new desktop client named for Dispatch, so the claude.ai setup is
   untouched.
4. **Gmail:** drafts only, with any send tool blocked for every harness. Recommended: yes.
5. **Slack:** who owns the Slack app, and who asks the admin. Owner's call.
6. **Shopify:** read-only or read-write on the live store. Recommended: read-only first.
7. **Shared hosting later:** whether the company hosted platform should serve these tools to
   everyone. That is the platform owner's call, not part of this work.
