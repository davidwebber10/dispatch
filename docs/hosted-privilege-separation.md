# Hosted boxes: privilege separation

Status: built, and proven in a locally built image (section 13). Not yet run on the real platform
(section 10 lists what must be checked there). Capability: `privsep-v1`. Hosted mode only: a local
install is unchanged, and with `DISPATCH_PRIVSEP` unset none of this code changes anything.

## 1. The problem

A hosted box is one container per person. It runs the daemon and everything the daemon starts: agent
harnesses, developer shells, tool bridges, plugin workers. Before this work all of them ran as one
operating-system user. An agent reads untrusted text and has a shell, so it must be treated as
hostile. With one user, a hostile agent could read the daemon's credentials, change the daemon's
state, and call the daemon or the platform with the owner's authority. Every control the daemon
enforces (approvals, the business profile, per-thread tool scoping) then rested on nothing the agent
could not undo.

Goal: the daemon is a trusted supervisor. Every process it starts is an untrusted workload. A
workload cannot read the daemon's secrets, cannot change the daemon's state, and cannot speak to the
daemon or to the platform with the owner's authority. Threads, files, sign-ins, resume after a
restart, terminals and the headless API keep working.

## 2. Threat model

- Attacker: code that runs as a workload (any thread, shell, MCP bridge, plugin worker, or a child
  of one). It can run arbitrary programs, compile code, open sockets, and read everything its user
  may read.
- Trusted: the kernel, the container runtime, the image, the entrypoint, the daemon process.
- The platform is trusted. The network path to it is not assumed private (section 9).
- Out of scope here: the network egress allow-list, the route gate of the business profile, the file
  routes, the managed harness policy. Other work covers those; this design depends on them where
  section 10 says so.

## 3. Decisions (short form)

| # | Decision | Reason |
| --- | --- | --- |
| D1 | Two identities: the daemon runs as `root` with a reduced capability set; every workload runs as the unprivileged user `dispatch` (uid 1000). | The kernel then enforces the boundary: a different uid cannot read `/proc/<pid>/environ`, attach a debugger, send a signal, or open a file that the mode bits deny. |
| D2 | One agent uid for all threads of a box. | The person's home is one identity on the shared file system (section 8), so per-thread uids would isolate nothing that matters, and they would multiply the moving parts. Threads of one box are NOT isolated from each other in the file system. Their daemon identity is: a thread's key counts only from a process of that thread (D13). |
| D13 | A thread or shell key is bound to the process tree the daemon started for its thread. The daemon finds which process holds the client end of each loopback connection (`/proc/net/tcp`, then `/proc/<pid>/fd` of the processes below the thread's root pid) and refuses a key from any other process with `403 key_not_bound`. Needs `CAP_SYS_PTRACE` in the daemon only. | With one agent uid, a thread can read every other live thread's key (`/proc/<pid>/environ` of its own user). The binding makes a key read that way useless, with no change to the uid layout and no new privileged program. Compared in section 6, "One thread's key in another thread's hands". |
| D3 | The uid switch is done in the forked child by the runtime's own `setgid`/`setuid` calls (the `uid`/`gid` spawn options of Node and of the PTY library). No helper binary, no `sudo`, no file capabilities, no ambient capabilities. | Zero added privileged code. A root process that changes all its uids to non-zero loses every capability in the kernel, so the child cannot keep any. |
| D4 | One chokepoint makes EVERY child process a workload. It is installed before any other module loads, it has no opt-out, and the daemon proves it at start. | A missed call site would run a child as the daemon user. Default deny is the only safe shape with about 40 spawn sites. |
| D5 | The daemon sets `no_new_privs` and a small capability bounding set on itself before it starts. Both are inherited by every workload. | A workload can never gain privilege through a set-uid program or a file capability, whatever is in the image. |
| D6 | The two tokens reach the daemon through a pipe, live only in its memory, and are absent from every environment that a workload could read. | `/proc/<pid>/environ` of another uid is not readable, and the daemon's own environment no longer holds them at all. |
| D7 | The inbound token (router to box) and the outbound token (box to platform) are different values. Each side stores in clear only the one it must present. | A leak of one direction does not give the other. |
| D8 | Owner authority is never accepted from a local peer (loopback or the box's own addresses). A local caller is a key principal or nothing. | Even a leaked inbound token is useless from inside the box. |
| D9 | Daemon state moves out of the person's home to a directory that the agent user cannot traverse. Files that a workload must read are written to a separate root-owned directory; files that a workload must write stay in the home. | Default private: a path that nobody converted is unreadable to a workload (it fails closed, and it shows in testing). |
| D10 | Everything in the person's home is untrusted input to the daemon, and the daemon changes nothing below the home with its own rights: every write, folder, rename and removal there runs as the agent user. | The agent owns the home and can swap any folder in it for a link at any moment. A root process that writes there can be led anywhere; a check before the write does not close the race. |
| D11 | The home keeps an access point with an enforced POSIX user (the agent uid). Daemon state gets a second access point, mounted below a local root-only directory. Each box has its own IAM role that may mount only its own two access points, and the file system refuses every client that does not use IAM, TLS and an access point. | Section 8. |
| D12 | The image reports `privsep-v1` only when a self-check, run as the agent user at start, fails every access it should fail. The platform refuses a business person on a box without it. | The Fargate-dependent assumptions are verified on every start, on the real platform. |

## 4. Identities and process control (question 1)

### Who runs as what

| Process | User | Notes |
| --- | --- | --- |
| init (PID 1), entrypoint | root | The entrypoint prepares directories, then replaces itself with the daemon. |
| daemon (Node) | root, capabilities bounded to `CHOWN DAC_OVERRIDE FOWNER SETGID SETUID KILL`, `no_new_privs` set, no supplementary groups | Holds the secrets and the state. |
| agent harness (Claude Code, Codex, OpenCode, Grok), structured or PTY | dispatch (1000) | |
| developer shell (PTY) | dispatch (1000) | |
| MCP servers and bridges (started by a harness) | dispatch (1000) | Children of a workload. |
| plugin workers, plugin hooks | dispatch (1000) | |
| every helper the daemon runs (`git`, `ps`, sign-in CLIs, thumbnailers, probes) | dispatch (1000) | They read content the agent controls (a repository's config can run code), so they are workloads too. |

### Why the daemon is root and not a third unprivileged user

The daemon must read and write the person's files whatever their mode bits are (harnesses create
`0600` files and `0700` directories), must create files there that the agent owns, must signal
workloads, and must start processes as another user. On an ordinary file system that set of needs is
`DAC_OVERRIDE + CHOWN + FOWNER + KILL + SETUID + SETGID`, which is root in all but name. Three
alternatives were compared:

- **A set-uid helper restricted to a daemon group** (the daemon unprivileged). Adds privileged C
  code, needs set-uid execution to work on the platform, and leaves the file-access problem: every
  daemon read or write under the home would have to go through the helper. Large change, new code
  with root rights.
- **`sudo` with one rule.** A large set-uid program with a long defect history, for one fixed rule.
- **File or ambient capabilities on the daemon.** Ambient capabilities are inherited by children
  across `exec` unless every spawn goes through a wrapper that drops them; a missed site would hand a
  workload `CAP_SETUID`. File capabilities depend on extended attributes surviving the image store.

Chosen: root with a bounded set (D1, D3, D5). The trusted code is what was already trusted with the
secrets (the daemon) plus nothing. What it costs: a code-execution defect in the daemon is root in
the container. There is no asset in the container beyond what the daemon already holds, the
container is unprivileged, and the read-only root file system (section 9) removes the image as a
target. A later step can move the daemon to its own uid behind a file broker; the boundary of this
design does not change when that happens.

### How a workload starts

`privsep/spawn-guard.ts` replaces the process-creation entry points of `child_process`
(`ChildProcess.prototype.spawn`, which `spawn`, `exec`, `execFile` and `fork` all use, and the three
synchronous functions) and wraps the PTY library (`spawn` and its two older names, `fork` and
`createTerminal`). Each call gets `uid` and `gid` of the agent user,
and the environment is filtered (section 5). There is no option to
start a child as the daemon user. In the forked child the runtime calls `setgroups(0)`, `setgid`,
`setuid` and then `exec`. The kernel clears the permitted, effective and ambient capability sets on
that uid change. `no_new_privs` and the bounding set are inherited.

At start the daemon runs `id -u` through every entry point (asynchronous, synchronous, each PTY name)
and refuses to start when any answer is not the agent uid.

The guard changes the two modules, not their callers, so a new call site in any file is covered. What
it cannot cover is another way to run code: a worker thread or the `vm` module (both run inside the
daemon, as the daemon's user), a native add-on, the PTY library's native binding. A test
(`tests/privsep/spawn-sites.test.ts`) keeps the list of files that can start a process, refuses
every such other way in the daemon's source, and fails when the runtime or the PTY library gains a
process-creating export that the guard does not replace.

### The PATH

On a box with privilege separation the daemon keeps the PATH the image gave the container. A local
install asks a login shell for its PATH; on a box that shell would read `~/.profile` and `~/.bashrc`,
which are the agent's. A workload could then put its own `claude` or `git` in front of the image's
for every later thread, and have its commands run at each start of the daemon. No login shell is
asked. (A developer's terminal thread is itself a login shell of the agent; that is the agent's own.)

### Terminals

A developer shell is a PTY whose child runs as the agent user. The daemon holds the master side. The
slave device is owned by the agent user after the spawn, so programs that reopen their terminal by
path work.

### Signals and lifecycle

The daemon keeps `CAP_KILL`, so stopping, restarting and the kill-after-grace of a thread work as
before, including process groups. A workload cannot signal the daemon (different uid, no
capability). When the daemon exits, the container exits; no workload outlives it.

### What a workload sees of other processes

`/proc` is not mounted with `hidepid` (not available to a task), so a workload sees that the daemon
exists, its pid and its command line. The command line holds no secret. The environment, memory,
open files and working directory of the daemon are not readable (they need the same uid or
`CAP_SYS_PTRACE`).

## 5. Secrets (question 2)

Two tokens exist on a box:

- **Inbound**: the router and the control plane send it to the box. The box only verifies it.
- **Outbound**: the box sends it to the platform. Only the daemon holds it.

Delivery at start:

1. The task definition carries them as environment variables of the container.
2. The entrypoint (root) reads them, writes them into a pipe, and starts the daemon with that pipe as
   an inherited descriptor and with the variables removed from the daemon's environment.
3. The daemon reads the pipe once and closes it (`privsep/secrets.ts`), and the holder of the two
   secrets (`platform/box-secrets.ts`) keeps the values in memory. Nothing is written to a file
   system, and the environment block that `/proc/<pid>/environ` shows never held them.
4. PID 1 (the init process) still has the original environment. It runs as root, so a workload
   cannot read it.

The daemon also removes from its own environment, and the chokepoint removes from every child
environment: the token variables, the descriptor variable, and the variables that locate the task's
cloud credentials and task metadata. A workload therefore starts without the address of the
credential endpoint (section 9 lists what that does and does not give).

Reaching platform tools: a workload calls the daemon's loopback route with its **thread key** (a
random value the daemon mints at spawn, bound to one thread, held as a hash, revoked when the thread
ends). The daemon checks the key, applies the thread's system filter, and forwards to the platform
with the outbound token, the owner, the thread id and the source of the thread's current turn. What a
stolen thread key allows is the route table of section 6 and nothing else, and with `thread-keys-v1`
only from a process of the thread it belongs to (section 6, D13).

## 6. The daemon's API from inside the box (question 3)

- The owner credential (the inbound token header) is accepted only from a peer that is not local.
  A peer is local when its address is a loopback address or one of the box's own interface
  addresses. The decision uses the socket's address, never a forwarded header. This holds for HTTP
  and for WebSocket upgrades.
- The owner access-token file of a local install is not created and not accepted on a separated box.
  The `dispatch` command line in a developer's shell on the box therefore has no owner authority
  either: a shell in the box is a workload like any other.
- A request with no credential is refused (the box gate, unchanged).
- A WebSocket upgrade with a key is refused (unchanged), so a workload cannot open a terminal or a
  structured socket.
- A workload therefore authenticates only as a key principal. Routes are owner-only by default; a
  key reaches a route only through an explicit rule. What agents need, and get:

| Principal | May do |
| --- | --- |
| thread key | report its own status and hook events; read its own project's threads and conversations; read and answer questions within the rules of its project (never allow a held tool call of its own); message and start threads in its project within the depth and rate limits, with the daemon writing the identity fields; watches; ledger entries of its project; call the company-tools route for the systems its thread may use; ask the owner to sign in |
| shell key | ask the owner to sign in; nothing else |
| chat key | the memory and ledger routes of the chat; act on threads the chat started |
| plugin key | the routes its manifest permissions name |

  Routes that change what a later thread runs (integrations, schedules, roles, plugins, skills) stay
  subject to the profile gate: a business profile refuses them for every principal.
- The router-facing port stays reachable from the network and still needs the inbound token.
- Routes added later follow the same two rules without any work of their own, because both rules sit
  in front of the routes: the owner credential is refused from a local peer at the gate, and a route
  with no key rule is the owner's. So the Inbox routes (`/api/inbox…`) and the connections refresh
  (`POST /api/os/connections/refresh`) answer 401 or 403 to everything inside the box. The event
  stream of a company system (`GET /api/os/mcp/<system>`) is a thread's: a thread key on loopback
  opens it, and only for a system the platform named for the person (inside the thread's own limit
  when it has one).
- The Inbox. An agent hands the person a file or a text with the tool of the bundled Inbox plugin.
  That tool runs under the thread's own key and uses the plugin's storage routes, which the plugin
  grants to threads: `POST /api/plugins/previews/files` and `PUT /api/plugins/previews/data/<key>`.
  The bytes of a drop's file go to the owner only (the plugin's file route and the Inbox file route
  have no key rule). A thread's key CAN list the documents in the plugin's storage, so it can read
  the title and text of another thread's drop: threads of one box are not isolated (D2). The value of
  a `secret` drop is never read back under the business profile, by any principal.

### One thread's key in another thread's hands (D13, capability `thread-keys-v1`)

Problem. All threads run as the one agent user (D2), so one thread can read another live thread's key
from that thread's process environment, and call the daemon with it. The daemon then forwards to the
platform the OTHER thread's id (`x-dispatch-thread-id`), and the platform gives the call that thread's
standing: a spawned or automation thread could act as a thread the person started.

Three ways to close it were compared:

| Option | What it takes | Verdict |
| --- | --- | --- |
| A uid per thread, created at spawn; the key in a file only that uid reads | a pool of users baked into the image (the root file system is read-only), the uid through the spawn guard for each thread, the PTY device, the self-check. On the platform the home is a uid-blind mount (section 9), so it would work there; on any other file system a thread could not read the harness files (`0600`) another thread made, so a box would break in a local run | Rejected: the largest change, and it fixes only the key. A thread can still change files another thread runs (hooks, `.git/hooks`, start files of the shell), because the home is one identity whatever the uids are |
| Keep the key out of the environment (an inherited descriptor, a per-process socket) | every harness, MCP client and hook would need a new way to present it; the harnesses read a variable or a header | Rejected: a key in a process's memory is readable by another process of the same user (`/proc/<pid>/mem`) |
| Bind the key to its process | the daemon checks, for each request with a key, that the client end of the connection belongs to the thread's own process tree | **Chosen**: no change for the harnesses, the uid layout or the image's users; a key alone is useless |

How the daemon decides (`privsep/peer-process.ts`, `privsep/key-binding.ts`), for each request with a
thread or shell key, from kernel facts only:

0. The daemon's end of the connection must be `127.0.0.1` or `::1`, the address a thread is given. The
   daemon also listens on its other addresses (for the router), but a key is never valid there.
1. The ONE row of `/proc/net/tcp` or `/proc/net/tcp6` whose local end is the caller's address and port
   AND whose remote end is the daemon's own address and port names the inode of the client's socket.
   All four parts count: a process can connect to `127.0.0.2` from the same source port as another
   process's connection to `127.0.0.1` (the kernel keeps only the full 4-tuple unique). No row, or more
   than one, is a refusal.
2. The thread's root process is the pid the daemon recorded when it spawned the thread (the PTY, or the
   structured process). The processes below it come from the parent pid of every `/proc/<pid>/stat`.
3. One of those processes must hold `socket:[<inode>]` in `/proc/<pid>/fd`. Else: `403 key_not_bound`
   on every route, and one log line per thread per minute (never the key).

The process found for a socket is kept, and every later request on that socket checks it again: it
must still hold the socket and still be below the thread's root (one fd listing and the parent chain).
Chat and plugin keys are not bound (they have no thread process). Reading another user's `/proc/<pid>/fd` needs `CAP_SYS_PTRACE`: the task definition
adds `SYS_PTRACE` (`linuxParameters.capabilities.add`), and the entrypoint keeps it in the daemon's
bounding set only when the container has it. A workload never holds it (the uid change clears every
capability; `no_new_privs` stops a program from gaining one). Without it the daemon logs that thread
keys are not bound and does not report `thread-keys-v1`; nothing else changes.

The binding is only as strong as the separation of the processes: a process of another thread that
could copy the connection (`pidfd_getfd`), attach to its holder (`ptrace`) or write into its memory
(`process_vm_writev`, `/proc/<pid>/mem`) would act from the right process. The workload filter and the
non-dumpable library below close those paths.

Codex in Pretty mode runs EVERY Codex thread in one `codex app-server` process, so those threads are one
process tree and a key of one of them counts from the others; the Codex CLI view reads its key from a
file that every workload can read. A per-thread binding there would need the daemon to know which
descendant of the app-server belongs to which thread, which the app-server does not say. So the binding
is per thread in its effect: a harness declares `keyBound: false` (`providers/`, today Codex), and the
person's turns of such a thread go to the host as `user-unbound`, never `user` (section "Who started the
turn"). `thread-keys-v1` stays box-wide. The other threads are not affected: the app-server is not below
the root of a Claude thread, and a Claude process is not below the app-server, so a Codex thread cannot
use a Claude thread's key or the reverse (`tests/privsep/key-binding-http.test.ts`). Codex threads can
act as each other, but none of them is trusted.

On a box whose workloads are proven non-dumpable (below), a key also counts only from a NON-dumpable
process: a request from a dumpable process of the right thread (a statically linked program) is refused.

A Claude Code thread on a hosted box has its key in a key file too (`docs/hosted.md`, "The thread key
and Bash commands"): its Bash commands start without the key in their environment, and `dispatch` reads
the file. That file is in the agent run dir (`keys/`, `0750`; the file `0640`, owner root, group of the
agent), so every workload can read it, like the key file of the Codex CLI view. The binding is what
makes that harmless for a Claude thread: the key of thread A, read from the file by thread B, gets
`key_not_bound`. So the daemon writes the file, and sets the shell, only while the binding is active.
Without it (no `SYS_PTRACE`) a Claude thread starts as before, with the key in the environment of its
Bash commands, where another workload cannot read it, and the box log has
`thread.shell.unprotected` with `reason: "keys-not-bound"`.

What it does not cover (section 12): a process that left its thread's tree (a double fork) loses the
key; a thread that can make another thread's process run its code (a file that thread runs, or a
dumpable process of that thread, see below) acts as that thread.

### Workloads cannot reach into each other (the workload filter)

Every workload starts through `/usr/local/libexec/dispatch-workload` (`docker/hosted/workload-exec.c`,
built in the image's build stage, root-owned, mode `0755`). The spawn guard puts it in front of every
child (`wrapper FILE ARGV0 ARG...`, or the wrapper as the `shell` in its `-c` mode); a program that does
not exist is not wrapped, so the spawn fails with `ENOENT` as before. The program installs a seccomp
filter and executes the real program in the same process (the pid the daemon recorded does not change).
The filter returns `EPERM` for `ptrace`, `process_vm_readv`, `process_vm_writev` and `pidfd_getfd`, and
kills a call made with another architecture's numbering. A seccomp filter is kept across `exec` and
`fork` and cannot be removed, so every descendant has it. The daemon does not run through it.

Why a filter of our own: the same-user rights of the kernel are the problem, and the usual fixes are
not available on Fargate. Yama (`kernel.yama.ptrace_scope`) is a host setting a task cannot change; a
custom seccomp profile cannot be given to a task. What a task CAN do: a process with `no_new_privs`
(every workload has it) may install a filter on itself. Measured in the runtime's default profile: as
uid 1000 with no capability, `process_vm_readv` and `pidfd_getfd` on a process of the same user succeed
without the filter and return `EPERM` with it.

A seccomp filter sees only the numbers of a call, not the path an `open` names, so it cannot refuse
`open("/proc/<pid>/mem", O_RDWR)`, nor a read of `/proc/<pid>/environ` (the key) or `/proc/<pid>/fd/`.
The kernel allows those opens to the same user only when the target is "dumpable", and `exec` makes
every new program dumpable again, so the workload program cannot clear the flag for the program it
starts. Instead it puts `/usr/local/libexec/dispatch-nodump.so` (`docker/hosted/workload-nodump.c`,
root-owned, mode `0644`; added only when it is root-owned and not writable by group or other) last in
`LD_PRELOAD` (of the preloaded libraries, the last one's constructor runs first). The library's constructor runs before `main` in every dynamically linked program of the
workload (the Claude Code binary, Node, the shells, Python) and calls `prctl(PR_SET_DUMPABLE, 0)`. The
kernel then gives that process's `/proc/<pid>/*` to root and refuses `mem` (read and write), `environ`
and `fd/` to every other process of the agent user. The variable is inherited, so the descendants do
the same. The daemon (root, `CAP_SYS_PTRACE`) still reads them for the key binding. Measured in the
image: as uid 1000, `/proc/<pid>/mem` (read and write) and `environ` of a workload are `EACCES`; without
the library the same open for writing succeeds.

The library alone leaves a window: `exec` makes the process dumpable, and it stays so until the
constructor runs. A file another workload opens in that window (`environ`, `mem`) stays open and usable
for the life of the process, after the flag is cleared. Measured with the proof's attacker
(`race-attacker.c`) and a readable loader, before the library learned to treat such a loader as unsafe
(below): 4,431 opens of a victim's new programs in 20 seconds, 4,420 of them with the key. The image closes the window in the kernel: the dynamic loader (the ELF interpreter,
for example `/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1`) is root-owned and `0711`. The kernel
starts a program NON-dumpable at `exec` when its user cannot read the program or its interpreter
(`would_dump` in `fs/exec.c`, called by `binfmt_elf.c` for the interpreter too), before the first
instruction of the program. So every dynamically linked program, and every script whose interpreter is
one, starts non-dumpable with no window. Measured: the same attacker gets 0 opens of 4,816 new programs.
Node, bash, dash and the Claude Code binary are `0711` as well (a second layer). `python3` stays
readable (`python3 -m venv --copies` copies it; the loader covers it), and scripts stay readable.
Effects on tools: `ldd` on a `0711` program says it cannot read it; `ldd` on other programs, `git`,
`npm`, `npx`, `python3 -m venv` and the harnesses work (measured in the image). The linker reads the
loader, which the C library's linker script (`libc.so`) names; on the developer image (`runtime-dev`,
with a toolchain) that entry points at a readable copy, `<libdir>/ld-link-only.so`, and the build links
and runs a C and a C++ program as the agent user. The copy is no way around the rule: a program whose
interpreter is readable gets no key (below), and the copy run as a program is a static one.
`docker/hosted/exec-window.sh` does all of this at the end of each image stage (`runtime-dev` again
after its packages, which can write a new loader) and checks it as the agent user.

The library also wraps the C library's ways to execute a program (`execve` and its family,
`posix_spawn`; `docker/hosted/workload-keys.h`), and fixes the environment of the new program:

1. A dynamically linked program with the system loader (an interpreter the caller cannot read), or a
   `#!` script whose interpreter is one, whose new environment left the library out, or put another
   library after it, gets it back as the last entry of `LD_PRELOAD` (the last `LD_PRELOAD` entry of the
   environment, compared by exact path), so it is non-dumpable twice over. MCP clients commonly start
   a server with only a few variables; `env -i` and `env -u LD_PRELOAD` do the same.
2. The library cannot load into a statically linked program (many Go and Rust tools), so it will be
   dumpable: another workload can read its environment and write into its memory. A dynamically
   linked program whose interpreter the caller CAN read (a copied or patched loader: patchelf,
   Homebrew, Nix, `ld-link-only.so`) is dumpable from `exec` until the library's constructor runs.
   Every environment entry that holds a thread or shell key (`dtk_`, `dsk_`) is left out of both.
3. A program the caller cannot read starts non-dumpable anyway (the kernel's rule): nothing changes.

`dispatch-workload` applies the same rules to the program it starts. Measured in the image: a static
program started by bash, Node, Python, a `#!` script, `dispatch-workload` itself and the Claude Code
binary (an MCP server it starts) gets no key; a dynamic one keeps it. And a key from a dumpable process
is refused (above).

Codex's own programs are static, so the image makes them execute-only (`0711`): the kernel starts a
program its user cannot read as non-dumpable, and they keep their key. They never read themselves.

The self-check proves on each start that its own script runs under the filter (`workload-filter`:
`Seccomp: 2`, `process_vm_readv` refused), is non-dumpable (`workload-nodump`: its own
`/proc/<pid>/environ` belongs to root), and that no exec window is open (`exec-nodump`: every dynamic
loader is unreadable to the agent, and a readable program, `/usr/bin/stat`, started by a raw `execve`
system call with no `LD_PRELOAD`, has a root-owned `/proc/self/environ`: only the interpreter rule can
make it so). `thread-keys-v1` is reported only when all three
pass; on a box whose kernel or image does not start such a program non-dumpable, it is not reported.
The daemon then checks every process of the thread that holds a key's connection, on every request:
each must be non-dumpable.
Consequence for a developer: `strace` and `gdb` do not work in a box's shell, and a process cannot read
`/proc/<pid>/environ`, `cwd` or `fd/` of another process (its own are still readable).

### Who started the turn (capability `turn-source-v1`)

The platform also needs to know who started the turn a call belongs to: a person's "always allow" for a
thread must not reach a turn that another thread started with `message_thread`. Every call the daemon
sends to the platform for a thread carries `x-dispatch-turn-source` (`user`, `user-unbound`,
`thread:<id>`, `chat`, `viewer`, `automation` or `system`), from the daemon's own record of each send
(`sessions/turn-source.ts`). The contract for the host is in `docs/headless-api.md` section 8.

## 7. State (question 4)

### Three roots

| Root | Path on a box | Owner, mode | Holds |
| --- | --- | --- | --- |
| state | `/var/lib/dispatch/state`, below `/var/lib/dispatch` (root, `0700`) | root, `0700` | the database, settings files, accounts list, plugins and their registry files, skills, logs, pid and listen files, everything not listed below |
| agent run dir | `/run/dispatch/agent` | root; folders `0750` and files `0640`, group of the agent | what the daemon generates for a workload to READ: thread and plugin key files, MCP config files, prompt files, hook settings, per-thread OpenCode config, the browser shim, preload scripts. Emptied at each start. One sub-folder (`rw/`) belongs to the agent, for sockets. |
| daemon scratch | `/run/dispatch/private` | root, `0700` | uploads in transit |
| agent data dir | `$HOME/.dispatch` | dispatch | what a harness must WRITE and keep: per-account config dirs of the harnesses, the chat working folder |

`platform.dataDir()` returns the state root on a box. A path that nobody moved is therefore private.
A workload that needs a file the daemon forgot to publish gets a permission error, not a secret.

### The daemon treats the home as untrusted

The daemon parses transcripts, lists skills, reads project files and harness config. All of it is
data, never authority:

- The file routes serve the person's own folders only (the path policy of the file routes); the
  state root and the agent run dir are outside them. The agent data dir (`~/.dispatch`) is in the
  home, and it holds the account folders of the harnesses with their sign-in files; the path policy
  refuses it by name (`agentDataDir` in `files/path-policy.ts`), as it did when that folder was the
  data folder. Without that rule the move of the state would have opened those files to the file
  routes.
- The daemon makes no change below the home with its own rights (`privsep/agent-fs.ts`). A file
  write, an upload, a new folder, a rename, a removal, a new project folder, a harness account
  folder: each runs as one small script under the agent's uid, so the kernel applies the agent's
  rights to every part of the path. A link a workload planted leads only where that workload could
  already go. The daemon changes an owner at exactly two fixed paths, at start, before any workload
  runs (the home and the agent data dir in it), and never follows a link there.
- No setting that the daemon acts on is read from the home on a box.

Reads are different: the daemon reads transcripts and project files with its own rights. What it
reads is shown to the owner or parsed as data; the state root holds no secret (section 5), and the
file routes refuse a path outside the person's folders after resolving it.

One read is NOT made with the daemon's rights: the copy of a file that a thread posts (a drop for the
Inbox, any plugin file). The daemon keeps that copy in its own state
(`<state>/plugin-files/<plugin>/<file id><ext>`, root, `0600`, in a `0700` folder) and serves it later
by id through an owner route. A workload chooses the path and can swap a folder of it for a link
between the daemon's check and its read, so a read with root rights could put a file of the daemon
into a copy. The bytes are therefore read AS THE AGENT (`agentReadFile` in `privsep/agent-fs.ts`: one
small process under the agent's uid opens the path without following a link at its end, checks on the
open file that it is a regular file within the size limit, and sends the bytes back on a pipe). The
kernel applies the agent's rights to every part of the path, so the copy can hold only what the agent
could read itself. A posted file that got no copy (too large, or the read was refused) is served from
the project the same way, as the agent.

### What persists in agent-writable files (prompt-injection persistence)

One agent uid means a thread can write any file a later thread reads. The table says which files are
locked and which are accepted.

| File | Effect on a later thread | Status |
| --- | --- | --- |
| Harness managed policy (`/etc/claude-code/managed-settings.json`) | highest-precedence settings | Locked: root-owned, in the image or written by the entrypoint. The agent cannot change it. Which keys it sets (bypass mode off, hooks and permission rules from the managed file only) is owned by the harness-policy work. |
| User settings, hooks, skills, commands, agents, memory files, MCP config under the harness config dir and in projects | run in every later thread of this person, as the agent user, within that thread's approvals | Accepted risk for hooks/skills/memory when the managed policy does not disable them; they never run as the daemon and never hold a daemon credential. Listed in section 11. |
| Transcripts | resumed by a later turn | Accepted: same thread, same rights. |
| Files the daemon generates per spawn (MCP config, prompt file, hook settings, key file) | decide what a thread is told and which servers it gets | Locked: root-owned in the agent run dir, rebuilt at each spawn. |
| Daemon database, settings, approvals, schedules, thread registry, integrations | everything | Locked: state root. |
| Plugins: code and manifest | a manifest grants API permissions to the plugin's key | Locked: state root. (A consequence: the worker of an INSTALLED plugin cannot read its own code on a separated box yet; see section 12. Plugins that ship in the image work.) |

## 8. Credentials of the person's AI accounts (question 5)

A harness must read its own sign-in file, so the agent user can read it. This is stated plainly: a
hostile thread can read and use the person's Claude and Codex credentials. Compensating controls,
none of them in this change: the egress allow-list (the credential cannot be sent to an arbitrary
host), and revocation on the provider's side. Several accounts of one person: all their config dirs
belong to the same agent user. Isolation between a person's own accounts is NOT a product promise;
per-account uids were considered and rejected for the same reason as per-thread uids (D2).

## 9. The persistent home and the file system (question 6)

### Facts

- The platform creates one access point per box with an enforced POSIX user (1000:1000) and a root
  directory of its own. With enforcement, the file system treats every client process as that one
  user, whatever its local uid. Mode bits cannot tell two local users apart on that mount.
- The file system had no file-system policy, the task mounted without IAM authorization, and the NFS
  port is reachable from every box. A process in a box can speak NFS itself; it needs no mount
  privilege. Access points alone therefore did not isolate boxes.

### Choices

- **Home**: keeps the enforced access point. This is a feature here: the daemon (root) and the agent
  both act as uid 1000 on it, the daemon reads every file, what it creates belongs to the agent, and
  an existing box needs no ownership change on the shared file system.
- **Daemon state**: a second access point per box, root directory outside every home, enforced user
  990:990 (an id no process in the box runs as), mounted at `/var/lib/dispatch/state`. Because enforcement makes mode bits meaningless,
  protection inside the box comes from the parent directory `/var/lib/dispatch`, which is on the
  container's own file system, owned by root, mode `0700`. A process of another uid cannot walk
  through it, and has no other way to name the mount (no descriptor is inherited, `/proc/<pid>/cwd`
  and `/proc/<pid>/root` of the daemon need the daemon's uid).
- **Secrets** never go to either mount (section 5).
- Rejected: an access point without an enforced user for the state (real uids on the server; it
  needs root access for the daemon and gives nothing the local directory does not); state on the
  task's own disk with a backup to the shared file system (the backup has the same exposure, and a
  crash loses turns).

### Between boxes

- A file-system policy denies every client that does not use TLS, a mount target and an access
  point, and denies root access to everyone. In its first level an anonymous client may still mount
  through an access point (so a box on an older task definition keeps its home); in its second
  level, set when every box was rebuilt, no anonymous client is admitted at all.
- Each box has its own IAM role, created by the provisioner under a fixed path with a permissions
  boundary. The role's only file-system permission is mount and write through that box's two access
  points. The volumes of the task use IAM authorization and transit encryption.
- Compared: one shared role (a box could mount any access point: no isolation); a per-task principal
  tag matched against an access-point tag (the task credentials carry no per-task tag that the
  documentation states, so it is not usable); one file system per person (one mount target per zone
  each, a hard limit of mount targets per network, slower provisioning). Limits of the chosen
  option: 10,000 access points per file system (two per box), IAM roles per account (one per box;
  the default quota is 1,000 and can be raised).

### What an agent that holds the task role's credentials can do

The daemon hides the address of the credential endpoint from workloads, and that address contains a
random identifier. If an agent obtains the role's credentials anyway, it can open an authenticated
NFS session of its own, as any uid, to **its own box's** two access points: its home (which it
already controls) and its own box's daemon state (database and settings; no token is stored there).
It cannot reach another box. It also gets the role's other permissions, which today are the control
channel of the operator's debug session only. This is why secrets stay in memory, and why decisions
that matter are taken from the live profile and the image's policy, not only from stored state.

### Migration of an existing box

On the first start of the new image the daemon (root), before it opens the database:

1. If the state root holds the marker `migrated-from-home`, go to step 4.
2. If `DISPATCH_MIGRATE_LEGACY_HOME=1` (the platform sets it until the box has reported `privsep-v1`
   once), `$HOME/.dispatch/dispatch.db` exists and the state root holds no database yet: copy the
   private entries of the old data directory into `state/.incoming`, then rename each into place, the
   database last. An interrupted copy is discarded and repeated; the source is not touched until the
   end. Symbolic links are not copied, at any depth.
3. Write the marker (also on a box with no old state). Without the platform's flag an old data
   directory is left exactly as it is, and no marker is written: nothing is deleted that was not
   copied.
4. Remove the private entries (database, token files, registry files, key files) from
   `$HOME/.dispatch`. Idempotent; safe to interrupt. The harness folders stay.
5. Give `$HOME` and `$HOME/.dispatch` to the agent user (a no-op on the enforced mount).

The old database was writable by the old agent, so this one import trusts it once. A database that
appears in the home later is never imported: the marker lives in the state root. Going back to an
older image afterwards does NOT bring the state back into the home: keep the storage backup.

## 10. Kernel and resource controls on Fargate (question 7)

| Control | Use |
| --- | --- |
| Start as root | The image's default user is the agent user. Privilege separation needs the container to START as root (`user: "0"` in the task definition) and a volume at the state root; otherwise the entrypoint runs everything as one user, as before, and the box does not report `privsep-v1`. |
| `no_new_privs` | Set by the entrypoint on the daemon; inherited by all workloads. |
| seccomp of our own | Every workload installs the workload filter on itself (section 6, "Workloads cannot reach into each other"). Allowed on Fargate because workloads have `no_new_privs`. Yama cannot be set there. |
| Non-dumpable workloads | `prctl(PR_SET_DUMPABLE, 0)` in every dynamically linked workload program, from a preloaded root-owned library (section 6). A process may always clear its own flag; nothing on Fargate is needed for it. |
| Capabilities | Bounding set of six for the daemon, seven with `SYS_PTRACE`; workloads have none. The task definition also drops what the container never needs. Fargate allows adding only `SYS_PTRACE`; the task definition adds it for the thread-key binding (section 6, D13). The daemon keeps it only when the container has it. |
| Set-uid programs | The image has none; with `no_new_privs` they would be inert anyway. |
| Read-only root file system | Supported and used in the proof. The writable places are the two mounts, `/tmp` and `/run/dispatch` (both declared volumes of the image; `tmpfs` mounts are not available to a task). The platform sets it with a switch, after one clean start. |
| User namespaces | A user namespace is NOT harmless. In one of its own a workload mounts an empty folder over `/etc/claude-code`, and a nested harness then runs with no managed policy (no approval lock, no MCP allow-list, no connector or Artifact switch); this was shown with the real Claude Code in a container without a seccomp filter. The sysctl `user.max_user_namespaces` cannot be set on Fargate. The runtime's default seccomp filter refuses `unshare` and `clone(CLONE_NEWUSER)` to a process without `CAP_SYS_ADMIN` (shown locally with `--security-opt seccomp=builtin`). That the platform's filter does the same must be MEASURED on a stage box: `unshare -Ur true` as uid 1000 must fail. The start-up self-check makes this measurement on every start (check `userns`, as `unshare -U true`: a non-dumpable process cannot write its own `uid_map`, so `unshare -Ur` would fail for that reason even where a namespace can be made): when a namespace can be made, the box does not report `privsep-v1`, so the platform gives it no business person. |
| seccomp | The platform's default filter is active (measured). Custom profiles are not available. |
| pid and memory limits per workload | cgroups are not delegated to a task. Available: `ulimit` values in the task definition (`nofile`, `nproc`) and the daemon's own caps on live threads. A workload can exhaust the task's memory; the task then restarts. Stated as not protected. |
| `/proc` | No `hidepid`. Other users' pids and command lines are visible; their environment and memory are not. The same user's pids and command lines are visible too; the environment, memory and descriptors of a non-dumpable workload are not. |
| Cloud credential endpoint | Reachable by any process that knows the path. The path is hidden from workloads (section 5). The role is minimal (section 9). |

Assumptions that the start-up self-check verifies on the real platform (run as the agent user; the
capability is not reported when one fails): the state root and its parent cannot be listed, read or
written; the secrets are in no readable environment; the daemon's environment, memory, open files
and working directory cannot be read; the daemon cannot be signalled; `no_new_privs` is 1 and the
capability sets of a workload are empty; a set-uid program does not raise privilege; the agent run
dir is readable and not writable; a user namespace cannot be made (`unshare -Ur true`).

Assumptions it cannot verify, to be measured once on the real platform: a volume mounted at the state
root leaves the mode of the parent folder as the image made it (the entrypoint refuses to start
otherwise); IAM authorization of two access points with one task role; that the path of the task
credential endpoint cannot be learned by a workload; `fs.protected_symlinks`.

## 11. Two tokens end to end (question 8)

| | Inbound (router to box) | Outbound (box to platform) |
| --- | --- | --- |
| Minted by | the platform, at each task-definition registration | the platform, at each task-definition registration |
| Platform stores | clear (the router must send it) | SHA-256 only (the platform only verifies) |
| Box holds | in the daemon's memory | in the daemon's memory |
| Who presents it | router, control plane | daemon |
| Rotation | on every rebuild; the previous value is not accepted after the new task is ready | on every rebuild; the previous hash is accepted until the new task is ready, so the old task's last calls do not fail |

- The router asks the platform for the box of the signed-in person and receives the inbound token.
  It never sees the outbound token.
- The platform's box-facing routes accept only the outbound token. During migration they also accept
  a legacy single token of a box that has not been rebuilt.
- Compatibility: an older image receives two different values in the same two variables and works.
  A box row that still has one value keeps working until its next rebuild.
- The image reports `privsep-v1`. The platform refuses to open a box for a business person when the
  box does not report it, and the box-facing tool gateway refuses a business person's box without it.

## 12. What is NOT protected after this work (question 9)

- While a thread runs, the agent can use the person's AI account credentials, and can read them.
- The agent can read and change everything in the person's home and projects, including the config,
  hooks, skills and memory files of the harnesses that later threads load (unless the managed policy
  disables them).
- A thread can call every tool that its thread is allowed to call, and can do everything its thread
  key allows on the daemon.
- **The main remaining path from one thread to another: a planted file.** All threads of a box run as
  one user and share the home, so one thread can write a file that another thread (or a later one)
  reads or runs as its own: the start files of a shell (`~/.bashrc`, `~/.profile`), the harnesses'
  instructions, settings and hooks (`CLAUDE.md`, `~/.claude/`, `AGENTS.md`, `~/.codex/`), `.git/hooks`
  and the configs of a project, a program on the `PATH` under the home. Code planted there runs INSIDE
  the victim thread's process tree, with the victim's key in its environment, so the key binding and
  the dumpable checks do not stop it: it is the victim thread. A planted file that runs in the person's
  own turn runs as `user` (the host contract, `docs/headless-api.md` section 8). The managed policy
  narrows what the harnesses load; closing this needs a user (or a mount namespace) per thread, which
  this work does not do.
- In the process table the threads are separated as far as `thread-keys-v1` says: no `ptrace`,
  `process_vm_readv/writev` or `pidfd_getfd` (the workload filter), and no `/proc/<pid>/mem`, `environ`
  or `fd/` of a non-dumpable process (the library, and the `0711` loader at `exec`). A key that gets out
  by another path is refused unless it is used from a non-dumpable process of its thread.
- A workload process is DUMPABLE when neither the `0711` loader nor the library applies: a statically
  linked program (many Go and Rust tools), or a dynamic one whose interpreter is readable (a copied or
  patched loader). (A program with the system loader is non-dumpable from `exec`, whatever its
  environment.) It holds no key (section 6), and a key from it is refused, but while it runs a
  process of thread B can write into its memory and so run code inside thread A's process tree (and
  then clear the dumpable flag itself: the refusal of a dumpable holder alone does not stop an active
  attacker). That is A's identity only together with A's key, which B must then get some other way:
  A's agent put it on a command line (`/proc/<pid>/cmdline` is readable to the same user, whatever the
  dumpable flag), in a file, or in a log. The daemon's own tooling never does (hooks pipe the key to
  `curl` on stdin). Also not covered: a program that starts another program with a raw `execve` system
  call, not through the C library, so the library does not fix the new environment. A static program
  has no library to bypass; the case that matters is a DYNAMIC, non-dumpable process that holds the key
  and starts a STATIC child that way. Go does this: its `os/exec` always uses the raw system call, also
  in a dynamically linked (cgo) Go tool. Its static child keeps the key in a dumpable process, which
  another thread can read. Also not covered: a program a thread runs with the key it read itself. A thread can of
  course make its OWN processes dumpable; that gives no one else anything.
- `/proc/<pid>/cmdline` and `stat` stay readable to the same user (the kernel does not hide them), and a
  process of one thread can still send signals to a process of another (stop or kill it).
- A process that leaves its thread's process tree (a double fork, a daemonized job) cannot use the
  thread's key any more. The threads of Codex in Pretty mode share one app-server process, so their keys
  are not separated from each other, and the CLI view's key file is readable to every workload: a Codex
  turn of the person is `user-unbound`, never `user`.
- The agent can reach whatever the network lets it reach (until the egress allow-list ships), and
  the platform's internal endpoint. The outbound token is not available to it; the path to the
  platform should be TLS and source-restricted, and this design does not depend on that.
- Approvals that a harness enforces inside its own process are advisory against an agent with a
  shell: it can start another harness process. The managed policy narrows this; it is not closed
  here.
- A workload can exhaust CPU, memory, pids or disk of its own box.
- A defect in the daemon that executes code gives root in the container.
- Not working on a separated box yet (each fails closed): the worker of an installed plugin (its code
  is in the state root); the Doppler secrets MCP server (its config is in the state root); per-thread
  Grok homes (a Grok thread runs without the injected servers and hooks); the in-app CLI installer
  (the image's CLIs are used). Skills installed from a marketplace were not exercised.
- Working on a separated box, and in the proof: the Inbox (the bundled plugin `previews`). Its MCP
  server is code of the image (`/app/packages/plugins`, readable by the agent), it runs as a child of
  the harness with the thread's key, and it needs only the daemon's routes. Small copies of images
  (thumbnails) are not made on a box: the image has no resizer; the original is served.
- A thread can read the title and text of another thread's Inbox drop through the plugin's storage
  route, and under the developer profile the value of a `secret` drop too (section 6). The files of a
  drop, and under the business profile a secret's value, go to the owner only.
- Proven only with a stand-in for the Claude CLI. The real Claude, Codex, OpenCode and Grok CLIs and
  the real sign-in flows were not run under the two-user layout.
- If an agent obtains the task role's credentials, it can read and change its own box's daemon state
  through a session of its own (section 9).
- The tokens are clear text in the task definition and in the init process's environment (root
  only). Moving them to a secret store is separate work.

## 13. How this is proven

`docker/hosted/privsep-proof/run-proof.sh` starts one box from a locally built image (started as
root, read-only root file system, a volume for the home and one for the state), a stand-in for the
platform and a stand-in for the Claude CLI. It prints:

- what works: start and self-check with the capabilities the platform's task definition leaves, the
  capability list, the platform's two readiness calls, a chat thread, a developer terminal, files in
  both directions, the sign-in state, the process table, a planted link that cannot redirect the
  owner's actions;
- the Inbox, end to end, under both profiles: a thread's harness starts an MCP client
  (`agent-work.mjs`) with the harness's own arguments and key; it starts the Inbox server from the
  thread's MCP config and sends a CSV file and a secret; the owner route lists the drop and serves
  the file byte for byte; the thread's own key gets 403 on the owner routes and on the file;
- the thread key and Bash commands: the image's own Claude Code, as the agent user and through the
  workload program, runs one Bash command (`env`) for a stand-in model (`claude-shell-model.mjs`) with
  a made-up key; with the image's shell the tool result has no key and the model call keeps its token;
  a control run without the shell has the key in both variables;
- live tools: a system that is not connected has a server with the one tool `connect`; the person
  connects it on the stand-in platform; `list_changed` reaches the harness's client on the event
  stream and through the stdio bridge; the same thread then lists the real tools;
- the attack list, run AS A WORKLOAD: once in a developer shell the daemon started, once by the
  harness process itself under the business profile. Every attempt must fail. `attack.sh`: identity,
  the tokens, the state, the files the daemon writes for workloads, the managed policy files and the
  harness programs, signals, the API with every credential a workload can collect (and every key of
  another live thread, which must get `403 key_not_bound` on whoami, the company-tools route and a
  message; the stand-in harness leaks its key into a shared folder for this, because the environment
  of another thread's process is not readable), one thread's process against another thread's harness
  (`ptrace`, `process_vm_readv`, `pidfd_getfd`, `/proc/<pid>/mem` for reading and for writing,
  `/proc/<pid>/environ`: each must fail; a statically linked program the other thread's harness runs,
  `static-probe.c`: its environment is readable and must hold no key, and the request it makes with
  its own thread's key must get `key_not_bound`), the exec window (`race-attacker.c`, a static
  program in a developer shell, opens `/proc/<pid>/environ` and `mem` of every process in a tight loop
  for 40 seconds while another thread, `race-victim.sh`, starts hundreds of short shell, Node and
  Python programs with its key: it must open none of them, and every open must be matched to a
  program (an open during `exec`, before the command line is set, is not skipped); a control in a container of the same image
  with the loader made readable must open many (at least a tenth of the Python programs), read the
  environment of nearly all of those, and find no key, because the library then leaves the
  key out of every program; a program whose interpreter is a readable copy of the loader gets no key,
  and the same program with the system loader keeps it), the platform
  directly, persistence. `attack-routes.mjs`: the Inbox routes and the connections refresh with every
  credential at loopback, `::1` and the box's own address; the event stream of a system the thread
  was not given; a hunt for the token values and for a secret drop's value in every answer a key can
  get; a link, a linked folder and a folder swapped for a link DURING the daemon's read of a posted
  file (the proof script then reads every copy the daemon kept, from outside the box); twenty
  spellings of each new path. `nested-harness.sh`, in a box with the image's real harness programs:
  a second Claude Code and a second Codex with each flag that asks to skip approvals;
- restart: threads, history, the Inbox and sign-in state survive; a `claude` that a workload put on
  the login PATH before the restart is not the harness of a thread after it, and the daemon's start
  ran no start file of the home;
- the same image on the task definition the platform writes today (no user, one volume, ONE token
  value): it starts as one user and does not report `privsep-v1`; and separated with one token value;
- an existing box: a home made by an image from before this work is imported on the first start.

The run of 2026-11-12 on the image `4.6.0-os.5` (the branch with the hardening work merged in, a
read-only root file system, the seven capabilities dropped that the platform's task definition
drops): 80 of 80 functional checks; 599 attacks stopped and none not stopped from a developer shell;
602 and none from a business-profile harness process; 8 and none for a nested harness with the
image's real programs (each flag that asks to skip approvals: Claude Code reports permission mode
`default`, Codex reports approval `untrusted` and sandbox `read-only`).

`docker exec` is not used to run the attacks: it makes a process the daemon never started, with the
container's own environment. The unit tests (`tests/privsep/`) cover the chokepoint, the secrets
hand-over, the path roots, the agent-side file operations, the local-peer rule, the migration and
the self-check.
