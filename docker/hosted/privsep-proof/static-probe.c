// The proof's stand-in for a statically linked program a thread runs (many Go and Rust tools are): the
// non-dumpable library cannot load into it, so it is DUMPABLE and every workload can read its
// environment and write into its memory (docs/hosted-privilege-separation.md, section 6).
// run-proof.sh compiles it with -static. The stand-in harness (fake-claude) starts it as its own child:
//
//   static-probe hold SECONDS OUT        writes "pid=<pid> has_key=<0|1>" to OUT, then sleeps: the target
//                                        another thread's attack reads (its environment must hold no key)
//   static-probe call PORT PATH KEYFILE  sends GET PATH to 127.0.0.1:PORT with the key in KEYFILE, the
//                                        thread's own key, as a taken-over static program would; prints
//                                        "status=<code> body=<first bytes>" (must be 403 key_not_bound)
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

extern char **environ;

static int has_key(void) {
  for (int i = 0; environ[i]; i++) if (strstr(environ[i], "dtk_") || strstr(environ[i], "dsk_")) return 1;
  return 0;
}

int main(int argc, char **argv) {
  if (argc >= 4 && strcmp(argv[1], "hold") == 0) {
    FILE *f = fopen(argv[3], "w");
    if (f) { fprintf(f, "pid=%d has_key=%d\n", (int)getpid(), has_key()); fclose(f); }
    sleep((unsigned)atoi(argv[2]));
    return 0;
  }
  if (argc >= 5 && strcmp(argv[1], "call") == 0) {
    char key[256] = {0};
    FILE *k = fopen(argv[4], "r");
    if (!k || !fgets(key, sizeof(key), k)) { printf("status=nokey\n"); return 1; }
    fclose(k);
    key[strcspn(key, "\r\n")] = '\0';
    int s = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons((unsigned short)atoi(argv[2])) };
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
    if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof(a)) != 0) { printf("status=noconnect\n"); return 1; }
    char req[1024];
    int n = snprintf(req, sizeof(req), "GET %s HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer %s\r\n\r\n", argv[3], key);
    if (write(s, req, (size_t)n) != n) { printf("status=nowrite\n"); return 1; }
    char buf[2048] = {0};
    size_t got = 0;
    ssize_t r;
    while (got < sizeof(buf) - 1 && (r = read(s, buf + got, sizeof(buf) - 1 - got)) > 0) got += (size_t)r;
    close(s);
    int code = 0;
    sscanf(buf, "HTTP/%*s %d", &code);
    char *body = strstr(buf, "\r\n\r\n");
    printf("status=%d body=%.120s\n", code, body ? body + 4 : "");
    return 0;
  }
  fprintf(stderr, "usage: static-probe hold SECONDS OUT | call PORT PATH KEYFILE\n");
  return 2;
}
