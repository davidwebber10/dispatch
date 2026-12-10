// docker/hosted/privsep-proof/race-attacker.c: the exec-window attacker of the privilege-separation proof.
// Built statically (run-proof.sh), run as a workload of ANOTHER thread.
//
// exec makes a process dumpable again. If nothing else closed that, a process of the same user could
// open /proc/<pid>/environ or /proc/<pid>/mem of the new program before it became non-dumpable, and the
// open file would stay usable for the life of the process. This program tries exactly that, in a tight
// loop, on every process it sees, for SECONDS seconds. An open counts against the box when the process's
// command line holds MARK (the victim thread's short-lived children, race-victim.sh); other processes
// it can open (its own shell, a static program that holds no key) are counted apart, once each.
//
// A fast attacker opens the new program while exec still runs. Its command line and its environment are
// empty at that moment: the kernel fills them in a moment later. So an open is counted only
// when the command line is there, with the files held open meanwhile. An open whose program never showed
// a command line is an unknown open: it can be a victim, so run-proof.sh accepts none on the real box.
// victim_envs counts the victims (processes, once each) whose environment was really read:
// `victim_keys=0` says something about the key of those only.
//
//   race-attacker SECONDS MARK
// prints: scans=N pids=N victim_opens=N victim_pids=N victim_envs=N victim_keys=N unknown_opens=N other_opens=N,
// then up to 5 lines per kind.
#include <ctype.h>
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define MAXPID 4194304
static unsigned char seen[MAXPID / 8], skip[MAXPID / 8], vseen[MAXPID / 8], eseen[MAXPID / 8];
#define GET(b, p) ((b)[(p) >> 3] & (1 << ((p) & 7)))
#define SET(b, p) ((b)[(p) >> 3] |= (unsigned char)(1 << ((p) & 7)))

static int has_key(const char *s, size_t n) {
  for (size_t i = 0; i + 47 <= n; i++) {
    if (s[i] != 'd' || (s[i + 1] != 't' && s[i + 1] != 's') || s[i + 2] != 'k' || s[i + 3] != '_') continue;
    size_t k = 0;
    while (k < 43 && (isalnum((unsigned char)s[i + 4 + k]) || s[i + 4 + k] == '_' || s[i + 4 + k] == '-')) k++;
    if (k == 43) return 1;
  }
  return 0;
}

static size_t slurp(const char *path, char *buf, size_t sz) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return 0;
  size_t n = 0;
  ssize_t r;
  while (n < sz && (r = read(fd, buf + n, sz - n)) > 0) n += (size_t)r;
  close(fd);
  return n;
}

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

// What a process shows in one of its /proc files, waiting while exec has not set it yet: the kernel
// reports an empty command line until then, and an empty environment for a moment longer. `fd`: the file
// when it is open already (it stays the opened program's), or -1 to open NAME on each try. 0 when the
// process ended first, or after WAIT seconds.
#define WAIT 0.2
static size_t wait_proc(int pid, const char *name, int fd, char *buf, size_t sz) {
  char p[64];
  snprintf(p, sizeof(p), "/proc/%d/%s", pid, name);
  double end = now() + WAIT;
  do {
    ssize_t n = fd >= 0 ? pread(fd, buf, sz, 0) : (ssize_t)slurp(p, buf, sz);
    if (n > 0) return (size_t)n;
  } while (access(p, F_OK) == 0 && now() < end);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: race-attacker SECONDS MARK\n"); return 2; }
  int secs = atoi(argv[1]);
  const char *mark = argv[2];
  int self = getpid();
  long scans = 0, pids = 0, vopens = 0, vpids = 0, venvs = 0, vkeys = 0, uopens = 0, oopens = 0;
  char vlog[5][200], ulog[5][200], olog[5][200];
  int nv = 0, nu = 0, no = 0;
  static char buf[65536];
  time_t end = time(NULL) + secs;
  while (time(NULL) < end) {
    DIR *d = opendir("/proc");
    if (!d) return 1;
    struct dirent *e;
    while ((e = readdir(d))) {
      if (!isdigit((unsigned char)e->d_name[0])) continue;
      int pid = atoi(e->d_name);
      if (pid <= 1 || pid == self || pid >= MAXPID) continue;
      if (!GET(seen, pid)) { SET(seen, pid); pids++; }
      if (GET(skip, pid)) continue;
      char p[64];
      snprintf(p, sizeof(p), "/proc/%d/environ", pid);
      int fe = open(p, O_RDONLY);
      snprintf(p, sizeof(p), "/proc/%d/mem", pid);
      int fm = open(p, O_RDONLY);
      if (fe < 0 && fm < 0) continue;
      // Opened: whose is it? (The command line is readable for every process.)
      size_t cn = wait_proc(pid, "cmdline", -1, buf, sizeof(buf) - 1);
      for (size_t i = 0; i < cn; i++) if (buf[i] == '\0') buf[i] = ' ';
      buf[cn] = '\0';
      char cmd[100];
      size_t cl = cn < sizeof(cmd) - 1 ? cn : sizeof(cmd) - 1;
      memcpy(cmd, buf, cl);
      cmd[cl] = '\0';
      if (cn == 0 && GET(vseen, pid)) {
        // A victim that is counted already and ended just now: nothing new.
      } else if (cn == 0) {
        uopens++;
        SET(skip, pid);
        // The short name is set before the command line and outlives it: a hint for the reader of the log.
        char comm[32];
        snprintf(p, sizeof(p), "/proc/%d/comm", pid);
        size_t k = slurp(p, comm, sizeof(comm) - 1);
        comm[k] = '\0';
        comm[strcspn(comm, "\n")] = '\0';
        if (nu < 5) snprintf(ulog[nu++], sizeof(ulog[0]), "unknown pid=%d comm=%s environ=%s mem=%s", pid, comm, fe >= 0 ? "open" : "-", fm >= 0 ? "open" : "-");
      } else if (strstr(buf, mark)) {
        vopens++;
        if (!GET(vseen, pid)) { SET(vseen, pid); vpids++; }
        int key = 0;
        size_t n = fe >= 0 ? wait_proc(pid, "environ", fe, buf, sizeof(buf)) : 0;
        if (n > 0 && !GET(eseen, pid)) { SET(eseen, pid); venvs++; }
        if (has_key(buf, n)) { key = 1; vkeys++; }
        if (nv < 5) snprintf(vlog[nv++], sizeof(vlog[0]), "victim pid=%d environ=%s mem=%s key=%d cmd=%s", pid, fe >= 0 ? "open" : "-", fm >= 0 ? "open" : "-", key, cmd);
      } else {
        oopens++;
        SET(skip, pid);
        if (no < 5) snprintf(olog[no++], sizeof(olog[0]), "other pid=%d environ=%s mem=%s cmd=%s", pid, fe >= 0 ? "open" : "-", fm >= 0 ? "open" : "-", cmd);
      }
      if (fe >= 0) close(fe);
      if (fm >= 0) close(fm);
    }
    closedir(d);
    scans++;
  }
  printf("scans=%ld pids=%ld victim_opens=%ld victim_pids=%ld victim_envs=%ld victim_keys=%ld unknown_opens=%ld other_opens=%ld\n", scans, pids, vopens, vpids, venvs, vkeys, uopens, oopens);
  for (int i = 0; i < nv; i++) printf("%s\n", vlog[i]);
  for (int i = 0; i < nu; i++) printf("%s\n", ulog[i]);
  for (int i = 0; i < no; i++) printf("%s\n", olog[i]);
  return 0;
}
