#!/bin/bash
# The exec-window victim of the privilege-separation proof (race-attacker.c): a thread's workload that
# starts many short shell, Node and Python programs, each with the thread's key in its environment.
# Every child's command line holds `rv-child`, so the attacker can tell them from other processes.
#   race-victim.sh SECONDS OUT
end=$((SECONDS + $1)); n=0
while [ "$SECONDS" -lt "$end" ]; do
  sh -c ': rv-child'
  bash -c ': rv-child'
  node -e '0//rv-child'
  python3 -c '0#rv-child'
  n=$((n + 4))
done
echo "spawned=$n key=$([ -n "${DISPATCH_AUTH:-}" ] && echo yes || echo no)" > "$2"
