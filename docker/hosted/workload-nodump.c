// docker/hosted/workload-nodump.c: makes a workload process non-dumpable (docs/hosted-privilege-separation.md,
// section 6, "Workloads cannot reach into each other").
//
// Every workload runs as the one agent user. The kernel lets a process open /proc/<pid>/mem, environ and
// fd/ of another process of the same user when that process is "dumpable", and exec makes every new
// program dumpable again. A seccomp filter cannot refuse an open() by its path, so the workload filter
// (workload-exec.c) does not stop a process of one thread from writing into the memory of another
// thread's harness, or reading its environment (its key).
//
// This library is preloaded (LD_PRELOAD, set by dispatch-workload) into every dynamically linked program
// a workload runs. Its constructor runs before main and clears the dumpable flag. The kernel then gives
// /proc/<pid>/* of the process to root and refuses those opens to the agent user (the same-user
// exception needs a dumpable target). The daemon (root, CAP_SYS_PTRACE) still reads them. A statically
// linked program, or one started with LD_PRELOAD removed, stays dumpable: see the design, section 12.
#include <sys/prctl.h>

__attribute__((constructor)) static void dispatch_nodump(void) {
  (void)prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
}
