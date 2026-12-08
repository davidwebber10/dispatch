// docker/hosted/workload-nodump.c: makes a workload process non-dumpable, and keeps the thread key out of
// the dumpable programs it starts (docs/hosted-privilege-separation.md, section 6, "Workloads cannot
// reach into each other").
//
// Every workload runs as the one agent user. The kernel lets a process open /proc/<pid>/mem, environ and
// fd/ of another process of the same user when that process is "dumpable", and exec makes every new
// program dumpable again. A seccomp filter cannot refuse an open() by its path, so the workload filter
// (workload-exec.c) does not stop a process of one thread from writing into the memory of another
// thread's harness, or reading its environment (its key).
//
// This library is preloaded (LD_PRELOAD, set by dispatch-workload) into every dynamically linked program
// a workload runs:
//   1. Its constructor runs before main and clears the dumpable flag. The kernel then gives
//      /proc/<pid>/* of the process to root and refuses those opens to the agent user (the same-user
//      exception needs a dumpable target). The daemon (root, CAP_SYS_PTRACE) still reads them.
//      Alone, this leaves a window: exec makes the process dumpable again until the constructor runs,
//      and a file opened in that window stays open. The image closes it: the ELF interpreter is 0711
//      (docker/hosted/Dockerfile), so the kernel starts every dynamically linked program non-dumpable
//      at exec (fs/exec.c, would_dump). The self-check proves that (exec-nodump); this is a second layer.
//   2. It wraps the C library's ways to execute a program (execve and its family, posix_spawn) and fixes
//      the new environment (workload-keys.h): a dynamically linked program gets this library back in
//      LD_PRELOAD if the caller left it out, so it starts non-dumpable too; a statically linked one,
//      which will be dumpable, gets no thread or shell key. The daemon also refuses a key from a dumpable
//      process (privsep/key-binding.ts).
#define _GNU_SOURCE
#include <dlfcn.h>
#include <spawn.h>
#include <stdarg.h>
#include <sys/prctl.h>
#include "workload-keys.h"

extern char **environ;

typedef int (*execve_t)(const char *, char *const[], char *const[]);
typedef int (*execvpe_t)(const char *, char *const[], char *const[]);
typedef int (*fexecve_t)(int, char *const[], char *const[]);
typedef int (*execveat_t)(int, const char *, char *const[], char *const[], int);
typedef int (*spawn_t)(pid_t *, const char *, const posix_spawn_file_actions_t *, const posix_spawnattr_t *, char *const[], char *const[]);

static execve_t real_execve;
static execvpe_t real_execvpe;
static fexecve_t real_fexecve;
static execveat_t real_execveat;
static spawn_t real_posix_spawn;
static spawn_t real_posix_spawnp;

// Resolved once, before main: a lookup after fork in a threaded program could wait on a lock forever.
__attribute__((constructor)) static void dispatch_nodump(void) {
  (void)prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
  real_execve = (execve_t)dlsym(RTLD_NEXT, "execve");
  real_execvpe = (execvpe_t)dlsym(RTLD_NEXT, "execvpe");
  real_fexecve = (fexecve_t)dlsym(RTLD_NEXT, "fexecve");
  real_execveat = (execveat_t)dlsym(RTLD_NEXT, "execveat");
  real_posix_spawn = (spawn_t)dlsym(RTLD_NEXT, "posix_spawn");
  real_posix_spawnp = (spawn_t)dlsym(RTLD_NEXT, "posix_spawnp");
}

int execve(const char *path, char *const argv[], char *const envp[]) {
  WK_PREPARE(path, envp, e);
  return real_execve(path, argv, e);
}

int execv(const char *path, char *const argv[]) { return execve(path, argv, environ); }

int execvpe(const char *file, char *const argv[], char *const envp[]) {
  char path[4096];
  WK_PREPARE(wk_resolve(file, path, sizeof(path)) ? path : NULL, envp, e);
  return real_execvpe(file, argv, e);
}

int execvp(const char *file, char *const argv[]) { return execvpe(file, argv, environ); }

int fexecve(int fd, char *const argv[], char *const envp[]) {
  WK_PREPARE(NULL, envp, e);
  return real_fexecve(fd, argv, e);
}

int execveat(int dirfd, const char *path, char *const argv[], char *const envp[], int flags) {
  WK_PREPARE(NULL, envp, e);
  return real_execveat(dirfd, path, argv, e, flags);
}

// execl, execlp, execle: the arguments into an array, then the functions above.
static int count_args(va_list ap) {
  int n = 1;
  while (va_arg(ap, char *)) n++;
  return n;
}

int execl(const char *path, const char *arg, ...) {
  va_list ap; va_start(ap, arg); int n = count_args(ap); va_end(ap);
  char *args[n + 1]; args[0] = (char *)arg;
  va_start(ap, arg); for (int i = 1; i <= n; i++) args[i] = va_arg(ap, char *); va_end(ap);
  return execve(path, args, environ);
}

int execlp(const char *file, const char *arg, ...) {
  va_list ap; va_start(ap, arg); int n = count_args(ap); va_end(ap);
  char *args[n + 1]; args[0] = (char *)arg;
  va_start(ap, arg); for (int i = 1; i <= n; i++) args[i] = va_arg(ap, char *); va_end(ap);
  return execvpe(file, args, environ);
}

int execle(const char *path, const char *arg, ...) {
  va_list ap; va_start(ap, arg); int n = count_args(ap); va_end(ap);
  char *args[n + 1]; args[0] = (char *)arg;
  va_start(ap, arg); for (int i = 1; i <= n; i++) args[i] = va_arg(ap, char *);
  char **envp = va_arg(ap, char **); va_end(ap);
  return execve(path, args, envp);
}

int posix_spawn(pid_t *pid, const char *path, const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *at, char *const argv[], char *const envp[]) {
  WK_PREPARE(path, envp, e);
  return real_posix_spawn(pid, path, fa, at, argv, e);
}

int posix_spawnp(pid_t *pid, const char *file, const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *at, char *const argv[], char *const envp[]) {
  char path[4096];
  WK_PREPARE(wk_resolve(file, path, sizeof(path)) ? path : NULL, envp, e);
  return real_posix_spawnp(pid, file, fa, at, argv, e);
}
