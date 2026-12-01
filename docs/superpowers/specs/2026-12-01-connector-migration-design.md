# Move the owner's connectors into Dispatch integrations

Date: 2026-12-01. Status: draft for owner review, updated after one Claude review and one Codex
review. Nothing here is approved yet. The Atlassian pilot in section 5 ran on 2026-12-01 and
passed. No connector is turned off.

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

Already Dispatch integrations, all enabled: three local servers (one of them a local Google Chat
search index) and three remote servers. One remote server already signs in through `mcp-remote`
OAuth (shape A below). Doppler and the Dispatch peer tools are built in.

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

The Codex plugins that overlap these tools: Gmail, Google Calendar, Google Drive, documents,
spreadsheets, presentations and Atlassian Rovo. The Slack plugin is off.

Two facts limit the order of the work:

- Chat and Talk use the claude.ai Gmail and Calendar connectors today. So those two connectors
  stay on until their replacements have worked in Chat and Talk too.
- Talk's built-in shortcuts call fixed tool names, not "any Jira server" (section 6, gap 6).
- Claude Docs has no MCP server outside claude.ai. We drop it; 19 calls in 60 days is small.

## 3. How a connector becomes an integration

There are three shapes. Each new integration uses one of them.

**A. Remote server with a browser sign-in (OAuth).** The integration row holds only the URL.
Dispatch starts `npx -y mcp-remote@0.14.3` with the URL for each thread. `mcp-remote` keeps the
sign-in in `~/.mcp-auth/mcp-remote-v1/` (the base folder moves if `MCP_REMOTE_CONFIG_DIR` is
set). The files are named by an MD5 hash of the URL plus, when given, the resource, the
authorize parameters, the headers, a client metadata URL and a token endpoint. For a row with
only a URL, the hash is the MD5 of the URL. All threads of the same OS user share that one
sign-in, and `mcp-remote` refreshes the access token with the refresh token. One existing remote
integration has worked this way since 2026-09-30. Atlassian works this way (section 5). Google
and Slack need extra flags (section 6).

**B. Remote server with a key.** The row holds the URL and a header such as
`Authorization=Bearer ${NAME}`. The value comes from Doppler at server start, as
`docs/integrations.md` describes.

**C. Local command.** A stdio server, with any key as an env `${NAME}` ref.

Rules for every new row:

- **Name.** A short plain name (`atlassian`, `gmail`, `gdrive`). It must not match a Codex plugin
  server name (for example `atlassian-rovo`), a claude.ai name, or a company-system server name on
  a hosted box (for example `google-drive`; there the company server would be renamed
  `os-google-drive`).
- **Sign in first, then add the row.** Section 6 explains why: a row without a sign-in opens a
  browser tab at each thread start.
- **Read before write.** Each pilot uses read calls only. Writes come after the owner says so.
  This is a convention, not a control: a row reaches every harness, Chat, Talk and scheduled
  roles, with every tool the server offers, until the row blocks tools (gap 2) or asks only for
  read scopes.
- **Outward tools are blocked by default.** Tools that reach people or the outside (send mail,
  send a chat or Slack message, calendar invites with attendees, Drive sharing) are blocked on
  the row unless the owner turns one on. Mail, documents and chats bring outside text into the
  agent's context, so read tools plus send tools give an injected prompt a way to send data out.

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
   Gmail, Calendar and Jira, Chat and Talk must also work on the replacement first, tested with the
   old path off (gap 6).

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
token. The scope in the token file is `openid email profile`, which is the fallback scope
`mcp-remote` asks for when the server names none. The Jira and Confluence access comes from
Atlassian's side; the site answer lists read and write scopes for both.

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

**Gap 1: no sign-in step for an OAuth row.** With no token, each thread start runs
`mcp-remote`, which starts the OAuth flow and opens a browser tab. Processes for the same server
that start at the same time share one flow through the callback port: a second process waits (up
to about 3 minutes) for the first, reuses its tokens, or takes over and opens a new tab when the
first one exits. Each harness stops the first one after its own timeout, so the tabs come one
after another. Meanwhile the harness stops waiting for the
server's answer to `initialize`: Claude Code after `MCP_TIMEOUT` (Dispatch sets 30 seconds, which
`DISPATCH_MCP_TIMEOUT_MS` can change), and Codex after its own startup timeout (Dispatch sets
none, so Codex's default applies). `--auth-timeout` does not extend those deadlines. So the thread
starts without the tools, and the owner sees a tab with no context.

The fix:

- Mark a remote row as "signs in with OAuth" (a new field). Only such rows get the rest of this
  gap. A row with a header key, or a public server, has no token file and must not be held back.
- A **Sign in** button on that row's card runs the sign-in once, as a step of its own, with the
  same OS user, config folder, pinned version and flags (headers, OAuth options) that a thread
  uses, so the token lands under the same hash.
- Before a thread start, the daemon checks for that token file, with the same rule as
  `mcp-remote` (an expired access token with no refresh token counts as "needs sign-in"). A test
  pins the hash rule to the pinned version. If the sign-in is missing, the daemon leaves the row
  out and the thread gets one notice line, not a browser tab.
- The browser opens on the Mac that runs the daemon. That does not help from a phone or on a
  hosted box; `mcp-remote --device-code` is the option there.
- A token file can exist after the owner revoked access, so the check only stops the common
  case. Gap 3 covers the rest.

**Gap 2: a remote row cannot pass `mcp-remote` flags.** The row has a URL and headers only. Google
and Slack need more:

- **Our own OAuth client.** Google does not document dynamic client registration, and Slack says
  it does not support it. Both need `--static-oauth-client-info`: a client id and, for Slack and
  for a Google web client, a client secret. With a static client, `mcp-remote` uses a strict
  callback port that it derives from the same hash as the token file, so the redirect URI
  registered on the client (`http://localhost:PORT/oauth/callback`) must match it, and a change
  to the authorize parameters changes the port. The row should pin the port (`mcp-remote` takes
  it as an argument after the URL).
- **Scopes.** `--static-oauth-client-metadata` with `scope` pins the scope list. Without a pinned
  list, `mcp-remote` takes a scope from the server's challenge, its resource metadata or its
  sign-in server metadata, so a request that includes writes and deletes is possible. Verify the
  granted scopes before calling a row read-only.
- **Authorize parameters.** `--authorize-param key=value`. Google needs `access_type=offline` and
  `prompt=consent`, so the sign-in gets a refresh token and does not end after an hour.
- **Blocked tools.** `--ignore-tool PATTERN` removes matching tools from the tool list and refuses
  a direct call to them. That is how a row can drop a send or delete tool.

`mcp-remote` reads both JSON flags from a file when the value starts with `@`, and it expands
`${NAME}` inside the client info from its own environment, also when it reads a file. So the
client secret never has to be on a command line or in a file: the row keeps `${NAME}` in the
client info template, and the launcher resolves `NAME` from Doppler into the `mcp-remote`
process's environment, as it already does for header refs. The client id, scopes and parameters
are not secret.

A stopgap that needs no code: a local-command row (shape C) that runs
`npx -y mcp-remote@0.14.3 URL --static-oauth-client-info @FILE --static-oauth-client-metadata @FILE`,
where the client info file holds `${NAME}` for the secret and the row's env holds
`NAME=${NAME}`, so the Dispatch launcher fills it from Doppler. The two files stay outside the
repo. It works today, but Dispatch does not manage those files.

**Gap 3: a failed sign-in or refresh is silent.** A refresh can fail at start or later, during a
tool call, when a refresh token expires or the owner revokes access. The thread then has no tools,
or a tool call fails. For a row without refs, the error goes to the CLI's MCP log only. The fix:
the integration card shows the last start and the last sign-in or refresh result per row, with
the time, and says "needs sign-in" when that is the cause.

**Gap 4: the sign-in belongs to one OS user.** The token files are under the user's home, and
every thread of that user can read them (a known limit: the guards here target mistakes, not an
attacker). Privilege separation (`DISPATCH_PRIVSEP`, used on hosted boxes) runs threads as a
separate agent user, who has no sign-in, and a daemon-side Sign in button would write under the
wrong home. Not a problem on the owner's Mac. `MCP_REMOTE_CONFIG_DIR` can point every process at
one folder; until a design says where shared sign-ins live, the Sign in button stays off under
privilege separation.

**Gap 5: duplicate tools during the overlap, and an account-wide switch.** Until cutover, a Claude thread sees both
`mcp__claude_ai_Atlassian_MCP__*` and `mcp__atlassian__*`, and a Codex thread can see the plugin
and the integration. An agent may pick either, and a read-only limit on the new row does not
limit the old path. That is fine for the pilot. At cutover the old path goes off, so the overlap
ends. But a claude.ai connector is an account setting: turning it off also removes it from
claude.ai on the web, the desktop and the phone, and from Claude Code outside Dispatch. Dispatch
can instead stop its own Claude threads from loading the claude.ai connectors with
`ENABLE_CLAUDEAI_MCP_SERVERS=false`, which it already sets on hosted boxes. That switch is all or
nothing, so it fits the end of the migration, not a single connector (decision 8).

**Gap 6: Talk's shortcuts call fixed names.** Talk's built-in Jira, Gmail and Calendar shortcuts
name exact tools (for example `mcp__Atlassian__getJiraIssue` and `mcp__google__gmail_search`), and
its Jira site lookup matches the server name `Atlassian` with a capital A. The pilot row is
`atlassian`, and its tools differ: it has no `listJiraIssueComments`. So the overlap hides a gap:
Talk keeps working on the old path and breaks at cutover. The fix: map the shortcuts to the new
server and tool names and inputs, then test each shortcut with the old path off, before that
connector's cutover.

**Gap 7: one bridge process pair per row per thread.** Each remote row runs as an `npx` wrapper
plus an `mcp-remote` process in every thread, and Chat and Talk start their own. On 2026-12-01,
with three remote rows, the owner's Mac had 91 such processes at 6.0 GB resident memory (resident
memory counts shared pages, so the real cost is lower). The plan adds about eight remote rows
(six Google, Slack, Atlassian), about 130 MB per row per thread. Two fixes:

- Small: run the cached `mcp-remote` with `node`, not through `npx`. About half the memory.
- Better: one shared `mcp-remote` per row in the daemon, and a loopback HTTP entry per thread with
  the thread key, the same pattern Dispatch already uses for the company servers on a hosted box
  (`os/tools-proxy.ts`). It also gives one place to sign in (gap 1), to see refresh failures (gap
  3) and to block tools (gap 2), and the sign-in lives with the daemon (gap 4).

Also: Dispatch sets no Codex `startup_timeout_sec`. A slow remote start can miss Codex's default.
Remote rows should get an explicit startup timeout in the Codex injection.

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
  `gmail.compose` scope allows sending, so a scope alone does not stop a send. The row blocks
  every send-capable tool with `--ignore-tool` (gap 2), and we test both that a draft works and
  that a direct call to a blocked tool is refused. The old Gmail paths stay able to send until
  their cutover.
- **Admin:** the docs say Workspace admins control OAuth app access for external agents.

Use a Cloud project with an Internal consent screen (company accounts only). Then the limits for
unverified apps, such as refresh tokens that end after 7 days, do not apply.

Open items: which APIs are enabled on the project; whether the existing desktop client can turn
on the AI-agent setting or a new client is needed; whether the Workspace admin must allow the
client; and the exact list of Gmail tools that can send.

Google Chat today has two paths: the claude.ai connector (send and live search, 222 calls) and a
local search index (already a Dispatch integration). The official `chatmcp` server would replace
the connector. Its send tool is blocked on the row by default (decision 4).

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
that runs outside claude.ai. The Admin API is GraphQL, not MCP, so a token alone is not an
integration. The option: a custom app on the store with an Admin API token, plus a small MCP
server (local, shape C) that owns the token and offers only the approved operations, read-only or
read-write. The owner decides the access level before any build, because the target is the live
store.

## 10. What can break, and the way back

- **A new integration fails to start.** The thread starts without those tools. The claude.ai
  connector and the Codex plugin stay on until cutover, so the agent still has a path. Way back:
  turn the row off in Settings, Integrations. That applies to the next thread start.
- **A sign-in expires.** Run the sign-in command again (or, after gap 1, press Sign in).
- **An agent writes where it should only read.** Today Atlassian v1 grants write. Revoking the
  app in the Atlassian account's connected apps stops later access, but it does not undo a write
  that happened. Prevention: v2 with read scopes (decision 1), and read-only test prompts until
  then.
- **A row is turned off, but a thread still has it.** A running thread keeps the servers it
  started with. Way back: restart that thread, or let it end.
- **Cutover removes a tool too early.** Way back: turn the claude.ai connector and the matching
  Codex plugin back on. Nothing in Dispatch blocks that. Talk needs its shortcut mapping back too
  (gap 6), so test Talk before each cutover.

## 11. Decisions for the owner

1. **Move the Atlassian row to v2 now, read-only?** Recommended: yes, before the next connector.
   It needs one more browser click. A read-only scope list needs gap 2 or the stopgap. Without
   that, v2 asks for every scope, write included.
2. **Build gaps 1, 2, 3 and 7 before Google?** Recommended: yes, as one PR. Google is six rows
   and six sign-ins; without the Sign in button each missing sign-in opens tabs at thread start.
   Gap 6 (Talk) goes in the same PR or right after, before the first cutover.
3. **Google client:** use the existing desktop client (if it can take the AI-agent setting) or
   make a new one. Recommended: a new desktop client named for Dispatch, so the claude.ai setup is
   untouched.
4. **Outward tools:** block every tool that reaches people or the outside by default (Gmail send,
   Chat send, calendar invites, Drive sharing, Slack send), with Gmail drafts allowed.
   Recommended: yes.
5. **Slack:** who owns the Slack app, and who asks the admin. Owner's call.
6. **Shopify:** read-only or read-write on the live store. Recommended: read-only first.
7. **Which bridge model before the Google rows (gap 7)?** Recommended: the shared daemon proxy,
   since it also closes gaps 1 to 4. The small `node` fix is the fallback.
8. **How to cut over:** turn off each claude.ai connector on the account (also gone outside
   Dispatch), or keep the account as it is and turn off the claude.ai connectors for Dispatch
   threads only, once every replacement works. Recommended: the Dispatch-only switch, unless the
   owner wants them gone everywhere.
9. **The live Atlassian row:** it is on v1 with write tools, for every harness and scheduled
   role. Recommended: keep it on for the week of checks (Claude threads already have the same
   write tools through claude.ai), then move it to v2 with read scopes (decision 1).
10. **Public repo:** this spec names the vendors, the call counts and the plugin list. Keep it
   as is, or move the owner-specific plan to a private note and keep only the product gaps here.
   Recommended: keep as is; it holds no secret, account id or company name.
11. **Shared hosting later:** whether the company hosted platform should serve these tools to
   everyone. That is the platform owner's call, not part of this work.
