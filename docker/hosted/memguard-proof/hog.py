#!/usr/bin/env python3
# docker/hosted/memguard-proof/hog.py: a command that takes memory, for the memory-guard proof only.
# Run it ONLY in a container with a memory limit (run-proof.sh sets --memory and --memory-swap equal).
#
#   hog.py MB [--rate MB_PER_S] [--hold S] [--children N] [--ignore-term]
#
#   MB           how much to take (in each child, with --children)
#   --rate       0 (default): as fast as the machine fills memory; else MB per second
#   --hold       seconds to keep it after it has all of it, then exit 0
#   --children   take it in N child processes, not in this one
#   --ignore-term  do not end on SIGTERM
import argparse, os, signal, sys, time

p = argparse.ArgumentParser()
p.add_argument('mb', type=int)
p.add_argument('--rate', type=float, default=0)
p.add_argument('--hold', type=float, default=0)
p.add_argument('--children', type=int, default=0)
p.add_argument('--ignore-term', action='store_true')
a = p.parse_args()

if not os.path.exists('/sys/fs/cgroup/memory.max') or open('/sys/fs/cgroup/memory.max').read().strip() == 'max':
    sys.exit('hog.py: this container has no memory limit: refusing to run')
if a.ignore_term:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)

def take(mb):
    step = 8 if a.rate else 64
    blocks, got, started = [], 0, time.time()
    while got < mb:
        blocks.append(b'\x01' * (step << 20))  # written, so every page is real memory
        got += step
        if got % 256 == 0:
            print(f'took {got} MB', flush=True)
        if a.rate:
            time.sleep(max(0, got / a.rate - (time.time() - started)))
    print(f'holding {got} MB', flush=True)
    time.sleep(a.hold)

if a.children:
    for _ in range(a.children):
        if os.fork() == 0:
            take(a.mb)
            os._exit(0)
    failed = sum(1 for _ in range(a.children) if os.wait()[1] != 0)
    sys.exit(1 if failed else 0)
take(a.mb)
print('finished', flush=True)
