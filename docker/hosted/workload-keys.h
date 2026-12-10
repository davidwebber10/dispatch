// docker/hosted/workload-keys.h: no workload program starts dumpable with a thread key
// (docs/hosted-privilege-separation.md, section 6, "Workloads cannot reach into each other").
//
// Shared by dispatch-workload (workload-exec.c) and dispatch-nodump.so (workload-nodump.c).
//
// A workload process is dumpable when dispatch-nodump.so does not load into it. Every process of the
// agent user can read a dumpable process's /proc/<pid>/environ and write into its memory. If it held its
// thread's key (DISPATCH_AUTH, inherited from the harness), a process of another thread could read the
// key and then make that process, which is in the right thread's process tree, use it. So before a
// program is executed, `wk_prepare` decides what the new process will be and fixes its environment:
//
//   - the caller cannot READ the program (mode 0711): the kernel starts it non-dumpable
//     (fs/exec.c, would_dump). Nothing changes.
//   - a dynamically linked program whose ELF interpreter the caller cannot read (the system loader, 0711:
//     the kernel starts it non-dumpable at exec), or a `#!` script whose interpreter is one:
//     the library goes back into LD_PRELOAD, as its last entry, when the new environment left it out or
//     put another library after it (an MCP client that passes only a few variables, `env -i`,
//     `env -u LD_PRELOAD`). The image also makes the ELF interpreter itself unreadable (0711), so the
//     kernel starts every dynamically linked program non-dumpable at exec, before any library code runs.
//   - a statically linked program, a dynamic one with a READABLE interpreter (a copied or patched
//     loader), or one this code cannot read the format of: it will be dumpable, or dumpable until the
//     library's constructor runs. Every environment entry that holds a thread or shell key (`dtk_`,
//     `dsk_`) is left out.
#ifndef DISPATCH_WORKLOAD_KEYS_H
#define DISPATCH_WORKLOAD_KEYS_H

#include <elf.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef NODUMP_LIB
#define NODUMP_LIB "/usr/local/libexec/dispatch-nodump.so"
#endif

#define WK_KEY_LEN 43
#define WK_PRELOAD "LD_PRELOAD="

enum { WK_UNREADABLE = 0, WK_STATIC = 1, WK_DYNAMIC = 2 };

static inline int wk_key_char(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
}

// True when the text holds a thread or shell key: `dtk_` or `dsk_` and 43 key characters.
static inline int wk_has_key(const char *s) {
  for (const char *p = s; *p; p++) {
    if (p[0] != 'd' || (p[1] != 't' && p[1] != 's') || p[2] != 'k' || p[3] != '_') continue;
    int n = 0;
    while (n < WK_KEY_LEN && wk_key_char(p[4 + n])) n++;
    if (n == WK_KEY_LEN) return 1;
  }
  return 0;
}

static inline int wk_env_has_key(char *const envp[]) {
  if (envp == NULL) return 0;
  for (int i = 0; envp[i]; i++) if (wk_has_key(envp[i])) return 1;
  return 0;
}

// The value of LD_PRELOAD in envp, or NULL. The LAST entry: with two, the dynamic loader uses the last.
static inline const char *wk_preload_of(char *const envp[]) {
  const char *v = NULL;
  if (envp == NULL) return NULL;
  for (int i = 0; envp[i]; i++) if (strncmp(envp[i], WK_PRELOAD, sizeof(WK_PRELOAD) - 1) == 0) v = envp[i] + sizeof(WK_PRELOAD) - 1;
  return v;
}

// True when the library is the LAST path of LD_PRELOAD, exactly (the loader splits the list at ':' and
// ' '). Last: of the preloaded libraries its constructor runs first. Exactly: a path that only CONTAINS
// the library's path (/tmp/x/usr/local/libexec/dispatch-nodump.so) is another library.
static inline int wk_env_has_lib(char *const envp[]) {
  const char *v = wk_preload_of(envp);
  if (v == NULL) return 0;
  size_t end = strlen(v);
  while (end > 0 && (v[end - 1] == ':' || v[end - 1] == ' ')) end--;
  size_t start = end;
  while (start > 0 && v[start - 1] != ':' && v[start - 1] != ' ') start--;
  return end - start == sizeof(NODUMP_LIB) - 1 && memcmp(v + start, NODUMP_LIB, end - start) == 0;
}

// What the program at `path` is, for the decision above.
static inline int wk_kind(const char *path, int depth) {
  if (path == NULL || depth > 4) return WK_STATIC;
  if (access(path, R_OK) != 0) return WK_UNREADABLE;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return WK_STATIC;
  unsigned char buf[256];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  if (n >= 2 && buf[0] == '#' && buf[1] == '!') {
    close(fd);
    buf[n] = '\0';
    char *p = (char *)buf + 2;
    while (*p == ' ' || *p == '\t') p++;
    char interp[256];
    size_t k = 0;
    while (p[k] && p[k] != ' ' && p[k] != '\t' && p[k] != '\n' && p[k] != '\r' && k < sizeof(interp) - 1) { interp[k] = p[k]; k++; }
    interp[k] = '\0';
    return k == 0 ? WK_STATIC : wk_kind(interp, depth + 1);
  }
  if (n < (ssize_t)sizeof(Elf64_Ehdr) || memcmp(buf, ELFMAG, SELFMAG) != 0 || buf[EI_CLASS] != ELFCLASS64) {
    close(fd);
    return WK_STATIC;
  }
  Elf64_Ehdr eh;
  memcpy(&eh, buf, sizeof(eh));
  int kind = WK_STATIC;
  for (int i = 0; i < eh.e_phnum && i < 256; i++) {
    Elf64_Phdr ph;
    if (pread(fd, &ph, sizeof(ph), (off_t)(eh.e_phoff + (Elf64_Off)i * eh.e_phentsize)) != (ssize_t)sizeof(ph)) break;
    if (ph.p_type != PT_INTERP) continue;
    // Dynamic counts only with an interpreter the caller cannot read: then the kernel starts the program
    // non-dumpable at exec (would_dump). A readable one (a copied, patched or private loader: patchelf,
    // Homebrew, Nix, ld-link-only.so) leaves the exec window open: the program counts as static.
    char interp[256];
    if (ph.p_filesz == 0 || ph.p_filesz > sizeof(interp)) break;
    if (pread(fd, interp, ph.p_filesz, (off_t)ph.p_offset) != (ssize_t)ph.p_filesz) break;
    interp[ph.p_filesz - 1] = '\0';
    if (interp[0] == '/' && access(interp, R_OK) != 0 && access(interp, X_OK) == 0) kind = WK_DYNAMIC;
    break;
  }
  close(fd);
  return kind;
}

// The path execvp would run for `file` (PATH search like the C library). 0 when none is found.
static inline int wk_resolve(const char *file, char *out, size_t outsz) {
  if (file == NULL || *file == '\0') return 0;
  if (strchr(file, '/')) {
    if (strlen(file) >= outsz) return 0;
    strcpy(out, file);
    return 1;
  }
  const char *path = getenv("PATH");
  if (path == NULL || *path == '\0') path = "/bin:/usr/bin";
  const char *p = path;
  while (1) {
    const char *e = strchr(p, ':');
    size_t len = e ? (size_t)(e - p) : strlen(p);
    if (len == 0) { if (strlen(file) + 3 <= outsz) { out[0] = '.'; out[1] = '/'; strcpy(out + 2, file); } else out[0] = '\0'; }
    else if (len + 1 + strlen(file) + 1 <= outsz) { memcpy(out, p, len); out[len] = '/'; strcpy(out + len + 1, file); }
    else out[0] = '\0';
    if (out[0] && access(out, X_OK) == 0) return 1;
    if (!e) break;
    p = e + 1;
  }
  return 0;
}

static inline int wk_count(char *const envp[]) {
  int n = 0;
  while (envp && envp[n]) n++;
  return n;
}

// Room for the LD_PRELOAD entry wk_prepare may write.
static inline size_t wk_preload_room(char *const envp[]) {
  const char *v = wk_preload_of(envp);
  return sizeof(WK_PRELOAD) + sizeof(NODUMP_LIB) + 2 + (v ? strlen(v) : 0);
}

// The environment the program at `path` must start with (envp itself, or `out` filled in). `path` NULL:
// the program is not known (fexecve, execveat), so it counts as static. `out` has room for every entry
// and two more; `pre` for wk_preload_room(envp) bytes. Uses no heap: it runs between fork and exec.
static inline char *const *wk_prepare(const char *path, char *const envp[], char **out, char *pre, size_t presz) {
  int kind = wk_kind(path, 0);
  int j = 0;
  if (kind == WK_STATIC) {
    if (!wk_env_has_key(envp)) return envp;
    for (int i = 0; envp && envp[i]; i++) if (!wk_has_key(envp[i])) out[j++] = envp[i];
    out[j] = NULL;
    return out;
  }
  if (kind == WK_DYNAMIC && !wk_env_has_lib(envp)) {
    const char *old = wk_preload_of(envp);
    for (int i = 0; envp && envp[i]; i++) if (strncmp(envp[i], WK_PRELOAD, sizeof(WK_PRELOAD) - 1) != 0) out[j++] = envp[i];
    snprintf(pre, presz, "%s%s%s%s", WK_PRELOAD, old ? old : "", old && *old ? ":" : "", NODUMP_LIB);
    out[j++] = pre;
    out[j] = NULL;
    return out;
  }
  return envp;
}

#define WK_PREPARE(path, envp, var) \
  char *var##_out[wk_count(envp) + 2]; \
  char var##_pre[wk_preload_room(envp)]; \
  char *const *var = wk_prepare((path), (envp), var##_out, var##_pre, sizeof(var##_pre))

#endif
