#!/bin/sh
# docker/hosted/exec-window.sh: close the exec window (docs/hosted-privilege-separation.md, section 6).
# Run as root at image build, at the end of every stage a box runs (runtime, and runtime-dev after its
# packages: an upgrade of the C library writes a new, readable loader).
#
# exec makes a process dumpable again, and dispatch-nodump.so clears that only when its constructor
# runs; a /proc/<pid>/environ or mem another workload opens in between stays open. The kernel starts a
# program NON-dumpable at exec when the user cannot read the program or its ELF interpreter (fs/exec.c
# and binfmt_elf.c, would_dump). So the system loader is 0711: every program that uses it starts
# non-dumpable with no window. node, bash, dash and the Claude Code binary are 0711 too (a second layer).
# python3 stays readable (`python3 -m venv --copies` copies it; the loader covers it), and so do scripts.
#
#   exec-window.sh [--toolchain]
# --toolchain (an image with a C toolchain): the linker READS the loader, which the C library's linker
# script (libc.so) names in AS_NEEDED. That entry points at a readable copy, <libdir>/ld-link-only.so.
# The copy is never a usable interpreter for a key: a program whose interpreter is readable gets no key
# (workload-keys.h), and the copy run as a program is a static one (no key either).
# Then it checks, as the agent user (uid 1000), that it worked; a failed check fails the build.
set -eu
n=0
for l in /lib/ld-linux*.so* /lib64/ld-linux*.so* /lib/ld-musl-*.so*; do
  [ -e "$l" ] || continue
  r="$(readlink -f "$l")"
  chown root:root "$r"; chmod 0711 "$r"; n=$((n + 1))
done
[ "$n" -gt 0 ] || { echo "exec-window: no dynamic loader found" >&2; exit 1; }
for b in /usr/local/bin/node /usr/bin/bash /usr/bin/dash /opt/agents/.local/bin/claude; do
  [ -e "$b" ] || continue
  r="$(readlink -f "$b")"
  case "$(head -c 4 "$r" | od -An -c | tr -d ' ')" in '177ELF') chmod 0711 "$r" ;; esac
done

if [ "${1:-}" = --toolchain ]; then
  for s in $(find /usr/lib /usr/lib64 -xdev -name libc.so -type f 2>/dev/null); do
    ldr="$(sed -n 's/.*AS_NEEDED *( *\([^ )]*\) *).*/\1/p' "$s")"
    [ -n "$ldr" ] || continue
    copy="$(dirname "$s")/ld-link-only.so"
    [ "$ldr" = "$copy" ] && continue
    cp "$(readlink -f "$ldr")" "$copy"
    chown root:root "$copy"; chmod 0644 "$copy"
    sed -i "s#AS_NEEDED *( *$ldr *)#AS_NEEDED ( $copy )#" "$s"
    grep -q "AS_NEEDED ( $copy )" "$s" || { echo "exec-window: $s still names $ldr" >&2; exit 1; }
  done
fi

# The checks, as the agent user. Each measures the SECOND exec: the kernel decides with the credentials
# of the process that calls exec, and setpriv still holds its capabilities at its own exec (the daemon's
# spawn drops them before exec).
U="setpriv --reuid 1000 --regid 1000 --clear-groups env -i PATH=/usr/local/bin:/usr/bin:/bin:/opt/agents/.local/bin HOME=/tmp"
o="$($U /usr/bin/stat -c %u /proc/self/environ)"
[ "$o" = 0 ] || { echo "exec-window: a readable program that uses the loader starts dumpable (owner $o)" >&2; exit 1; }
$U sh -c 'for l in /lib/ld-linux*.so* /lib64/ld-linux*.so* /lib/ld-musl-*.so*; do
  [ -e "$l" ] || continue; [ -r "$(readlink -f "$l")" ] && { echo "exec-window: $l is readable" >&2; exit 1; }; done; exit 0'
$U sh -c 'node -e 0 && bash -c : && { ! command -v claude >/dev/null || claude --version >/dev/null; }'
if [ "${1:-}" = --toolchain ]; then
  $U sh -c 'd="$(mktemp -d)" && cd "$d" \
    && printf "#include <stdio.h>\nint main(void) { puts(\"hello\"); return 0; }\n" > h.c \
    && printf "#include <iostream>\nint main() { std::cout << \"hello\" << std::endl; }\n" > h.cc \
    && gcc -o h h.c && g++ -o hh h.cc && [ "$(./h)" = hello ] && [ "$(./hh)" = hello ] \
    && [ "$(stat -c %u /proc/self/environ)" = 0 ] && cd / && rm -rf "$d"' \
    || { echo "exec-window: gcc or g++ cannot link a program as the agent user" >&2; exit 1; }
fi
echo "exec-window: closed ($n loader(s))"
