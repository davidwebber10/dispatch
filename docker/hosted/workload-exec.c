// docker/hosted/workload-exec.c: the start of every workload on a box with privilege separation
// (docs/hosted-privilege-separation.md, section 4, "Workloads cannot reach into each other").
//
// Every workload runs as the one agent user. Without this filter, a process of one thread could use the
// kernel's same-user rights against a process of another thread: attach a debugger (ptrace), read or
// write its memory (process_vm_readv/writev), or copy one of its open descriptors (pidfd_getfd), for
// example the connection on which that thread's key is accepted. This program installs a seccomp
// filter that refuses those four calls with EPERM, then executes the real program. A seccomp filter
// is kept across exec and fork and cannot be removed, so every descendant has it. The daemon (root)
// does not run through it and keeps those calls.
//
//   dispatch-workload FILE ARGV0 [ARG...]   execvp(FILE) with argv = ARGV0 ARG...
//   dispatch-workload -c COMMAND [ARG...]   /bin/sh -c COMMAND ARG... (the daemon uses it as the `shell`)
//
// It needs no_new_privs (the daemon sets it, and it is set again here) and no capability. A failure
// to install the filter is fatal: the program is never executed without it.
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#else
#error "unsupported architecture"
#endif
#ifndef __NR_pidfd_getfd
#define __NR_pidfd_getfd 438
#endif

#define DENY(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA))

static struct sock_filter filter[] = {
  // Another architecture's numbering (32-bit compat, x32) could name the same calls differently: refuse it.
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
  BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
  DENY(__NR_ptrace),
  DENY(__NR_process_vm_readv),
  DENY(__NR_process_vm_writev),
  DENY(__NR_pidfd_getfd),
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
};

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "dispatch-workload: usage: dispatch-workload FILE ARGV0 [ARG...] | -c COMMAND [ARG...]\n");
    return 126;
  }
  struct sock_fprog prog = { .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])), .filter = filter };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) {
    fprintf(stderr, "dispatch-workload: cannot install the workload filter: %s\n", strerror(errno));
    return 126;
  }
  if (strcmp(argv[1], "-c") == 0) {
    // argv: dispatch-workload -c COMMAND [ARG...] -> /bin/sh -c COMMAND [ARG...]
    argv[0] = "/bin/sh";
    execv("/bin/sh", argv);
    fprintf(stderr, "dispatch-workload: /bin/sh: %s\n", strerror(errno));
    return 127;
  }
  execvp(argv[1], &argv[2]);
  fprintf(stderr, "dispatch-workload: %s: %s\n", argv[1], strerror(errno));
  return errno == ENOENT ? 127 : 126;
}
