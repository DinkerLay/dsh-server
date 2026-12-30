/*
 * dsh-sandbox-proxy.c — Lightweight native POSIX C streaming proxy for DSH Server v2.
 *
 * Replaces spawning a ~45 MB Node.js process per confined bash / bash-persistent shell
 * with a ~30 KB native ELF binary (~1.2 MB RSS, 35x lower memory footprint).
 *
 * Invoked directly by Worker's TenantRemoteSandboxProvider:
 *   dsh-sandbox-proxy --host <host> --port <port> --auth-ts <ts> --auth-sig <sig> --spec-b64 <b64>
 *
 * Protocol:
 *   1. Connects via TCP to <host>:<port> and sends an HTTP/1.1 Upgrade (`Upgrade: dsh-sandbox`)
 *      carrying `X-Dsh-Sandbox-Spec`, `X-Dsh-Sandbox-Cwd` (runtime getcwd()), and HMAC service auth.
 *   2. Multiplexes binary length-prefixed frames `[1B type][4B uint32BE len][payload]` via poll():
 *        0x01 STDIN      (client -> runner)
 *        0x02 STDOUT     (runner -> client)
 *        0x03 STDERR     (runner -> client)
 *        0x04 STDIN_EOF  (client -> runner)
 *        0x05 SIGNAL     (client -> runner)
 *        0x06 EXIT       (runner -> client, JSON {"code": N})
 *        0x07 ERROR      (runner -> client, UTF-8 message)
 */

#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define FRAME_STDIN     0x01
#define FRAME_STDOUT    0x02
#define FRAME_STDERR    0x03
#define FRAME_STDIN_EOF 0x04
#define FRAME_SIGNAL    0x05
#define FRAME_EXIT      0x06
#define FRAME_ERROR     0x07

#define MAX_FRAME_LEN (32u * 1024u * 1024u)

static int g_sigpipe[2] = { -1, -1 };

static void handle_signal(int sig) {
  unsigned char b = (sig == SIGINT) ? 2 : 15;
  int saved = errno;
  if (g_sigpipe[1] >= 0) {
    ssize_t ignored = write(g_sigpipe[1], &b, 1);
    (void)ignored;
  }
  errno = saved;
}

static int write_all(int fd, const void *buf, size_t len) {
  const unsigned char *p = (const unsigned char *)buf;
  while (len > 0) {
    ssize_t n = write(fd, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (n == 0) return -1;
    p += (size_t)n;
    len -= (size_t)n;
  }
  return 0;
}

static int send_frame(int sock, uint8_t type, const void *payload, uint32_t len) {
  unsigned char hdr[5];
  hdr[0] = type;
  hdr[1] = (unsigned char)((len >> 24) & 0xffu);
  hdr[2] = (unsigned char)((len >> 16) & 0xffu);
  hdr[3] = (unsigned char)((len >> 8) & 0xffu);
  hdr[4] = (unsigned char)(len & 0xffu);
  if (write_all(sock, hdr, 5) != 0) return -1;
  if (len > 0 && payload != NULL) {
    if (write_all(sock, payload, len) != 0) return -1;
  }
  return 0;
}

static int parse_exit_code(const unsigned char *payload, uint32_t len) {
  char *tmp = (char *)malloc((size_t)len + 1);
  if (!tmp) return 1;
  memcpy(tmp, payload, len);
  tmp[len] = '\0';

  int code = 1;
  char *pos = strstr(tmp, "\"code\"");
  if (pos) {
    pos = strchr(pos + 6, ':');
    if (pos) {
      pos++;
      while (*pos == ' ' || *pos == '\t') pos++;
      char *endp = NULL;
      long parsed = strtol(pos, &endp, 10);
      if (endp != pos) {
        code = (int)parsed;
      }
    }
  }
  free(tmp);
  return code;
}

static int connect_tcp(const char *host, const char *port) {
  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;

  struct addrinfo *res = NULL;
  int rc = getaddrinfo(host, port, &hints, &res);
  if (rc != 0) {
    fprintf(stderr, "dsh-sandbox-proxy: getaddrinfo(%s:%s): %s\n", host, port, gai_strerror(rc));
    return -1;
  }

  int sock = -1;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    sock = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (sock < 0) continue;
    if (connect(sock, ai->ai_addr, ai->ai_addrlen) == 0) {
      int one = 1;
      (void)setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
      break;
    }
    close(sock);
    sock = -1;
  }
  freeaddrinfo(res);
  if (sock < 0) {
    fprintf(stderr, "dsh-sandbox-proxy: failed to connect to %s:%s (%s)\n", host, port, strerror(errno));
  }
  return sock;
}

static int ensure_capacity(unsigned char **buf, size_t *cap, size_t need) {
  if (*cap >= need) return 0;
  size_t next = (*cap == 0) ? 8192 : *cap;
  while (next < need) {
    if (next > (size_t)MAX_FRAME_LEN + 65536) return -1;
    next *= 2;
  }
  unsigned char *p = (unsigned char *)realloc(*buf, next);
  if (!p) return -1;
  *buf = p;
  *cap = next;
  return 0;
}

#include <sys/types.h>
#include <fcntl.h>
#include <errno.h>

static int has_crlf_or_ctl(const char *s) {
  if (!s) return 1;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p < 0x20 || *p == 0x7f) return 1;
  }
  return 0;
}

static size_t base64_encode(const unsigned char *in, size_t len, char *out) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t i = 0, j = 0;
  while (i < len) {
    size_t rem = len - i;
    uint32_t a = in[i++];
    uint32_t b = (rem > 1) ? in[i++] : 0;
    uint32_t c = (rem > 2) ? in[i++] : 0;
    uint32_t triple = (a << 16) | (b << 8) | c;
    out[j++] = tbl[(triple >> 18) & 0x3f];
    out[j++] = tbl[(triple >> 12) & 0x3f];
    out[j++] = (rem < 2) ? '=' : tbl[(triple >> 6) & 0x3f];
    out[j++] = (rem < 3) ? '=' : tbl[triple & 0x3f];
  }
  out[j] = '\0';
  return j;
}

int main(int argc, char **argv) {
  const char *host = NULL;
  const char *port = NULL;
  const char *auth_ts = NULL;
  const char *auth_sig = NULL;
  const char *spec_b64 = NULL;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--fast-true") == 0) {
      return 0;
    } else if (strcmp(argv[i], "--host") == 0 && i + 1 < argc) {
      host = argv[++i];
    } else if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
      port = argv[++i];
    } else if (strcmp(argv[i], "--auth-ts") == 0 && i + 1 < argc) {
      auth_ts = argv[++i];
    } else if (strcmp(argv[i], "--auth-sig") == 0 && i + 1 < argc) {
      auth_sig = argv[++i];
    } else if (strcmp(argv[i], "--spec-b64") == 0 && i + 1 < argc) {
      spec_b64 = argv[++i];
    }
  }

  if (!host || !port || !auth_ts || !auth_sig || !spec_b64) {
    fprintf(stderr, "dsh-sandbox-proxy: missing required arguments (--host --port --auth-ts --auth-sig --spec-b64)\n");
    return 126;
  }
  if (has_crlf_or_ctl(host) || has_crlf_or_ctl(port) || has_crlf_or_ctl(auth_ts) ||
      has_crlf_or_ctl(auth_sig) || has_crlf_or_ctl(spec_b64)) {
    fprintf(stderr, "dsh-sandbox-proxy: invalid control characters in header arguments\n");
    return 126;
  }

  /* Detect closed stdin (fd 0) BEFORE allocating pipe/socket so pipe() can NEVER reuse fd 0. */
  int stdin_open = (fcntl(STDIN_FILENO, F_GETFD) != -1) ? 1 : 0;
  if (!stdin_open) {
    int null_fd = open("/dev/null", O_RDONLY);
    if (null_fd >= 0 && null_fd != STDIN_FILENO) {
      (void)dup2(null_fd, STDIN_FILENO);
      close(null_fd);
    }
  }

  signal(SIGPIPE, SIG_IGN);
  if (pipe(g_sigpipe) == 0) {
    int flags = fcntl(g_sigpipe[1], F_GETFL, 0);
    if (flags >= 0) (void)fcntl(g_sigpipe[1], F_SETFL, flags | O_NONBLOCK);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
  }

  int sock = connect_tcp(host, port);
  if (sock < 0) return 126;

  char cwd_buf[PATH_MAX];
  const char *cwd = getcwd(cwd_buf, sizeof(cwd_buf));
  if (!cwd) cwd = "";
  size_t cwd_len = strlen(cwd);
  size_t cwd_b64_cap = ((cwd_len + 2) / 3) * 4 + 4;
  char *cwd_b64 = (char *)malloc(cwd_b64_cap);
  if (!cwd_b64) {
    close(sock);
    return 126;
  }
  base64_encode((const unsigned char *)cwd, cwd_len, cwd_b64);

  size_t req_cap = strlen(host) + strlen(port) + strlen(spec_b64) + strlen(cwd_b64) + strlen(auth_ts) + strlen(auth_sig) + 512;
  char *req_buf = (char *)malloc(req_cap);
  if (!req_buf) {
    free(cwd_b64);
    close(sock);
    return 126;
  }
  int req_len = snprintf(
      req_buf,
      req_cap,
      "GET /internal/sandbox/stream HTTP/1.1\r\n"
      "Host: %s:%s\r\n"
      "Connection: Upgrade\r\n"
      "Upgrade: dsh-sandbox\r\n"
      "X-Dsh-Sandbox-Spec: %s\r\n"
      "X-Dsh-Sandbox-Cwd-B64: %s\r\n"
      "X-Dsh-Service-Ts: %s\r\n"
      "X-Dsh-Service-Sig: %s\r\n"
      "\r\n",
      host, port, spec_b64, cwd_b64, auth_ts, auth_sig);
  free(cwd_b64);
  if (req_len <= 0 || (size_t)req_len >= req_cap || write_all(sock, req_buf, (size_t)req_len) != 0) {
    fprintf(stderr, "dsh-sandbox-proxy: failed writing upgrade handshake\n");
    free(req_buf);
    close(sock);
    return 126;
  }
  free(req_buf);

  /* Read HTTP/1.1 101 Switching Protocols response headers */
  unsigned char *rx_buf = NULL;
  size_t rx_cap = 0;
  size_t rx_len = 0;
  size_t header_end = 0;
  while (header_end == 0) {
    if (rx_len > 65536) {
      fprintf(stderr, "dsh-sandbox-proxy: oversized HTTP upgrade response header\n");
      free(rx_buf);
      close(sock);
      return 126;
    }
    if (ensure_capacity(&rx_buf, &rx_cap, rx_len + 4096) != 0) {
      free(rx_buf);
      close(sock);
      return 126;
    }
    ssize_t n = read(sock, rx_buf + rx_len, 4096);
    if (n < 0) {
      if (errno == EINTR) continue;
      fprintf(stderr, "dsh-sandbox-proxy: read error during handshake: %s\n", strerror(errno));
      free(rx_buf);
      close(sock);
      return 126;
    }
    if (n == 0) {
      fprintf(stderr, "dsh-sandbox-proxy: remote sandbox closed connection during handshake\n");
      free(rx_buf);
      close(sock);
      return 126;
    }
    rx_len += (size_t)n;
    for (size_t i = 0; i + 3 < rx_len; i++) {
      if (rx_buf[i] == '\r' && rx_buf[i + 1] == '\n' && rx_buf[i + 2] == '\r' && rx_buf[i + 3] == '\n') {
        header_end = i + 4;
        break;
      }
    }
  }

  /* Verify status line starts with HTTP/1.1 101 */
  if (header_end < 12 || memcmp(rx_buf, "HTTP/1.1 101", 12) != 0) {
    size_t line_len = 0;
    while (line_len < header_end && rx_buf[line_len] != '\r' && rx_buf[line_len] != '\n') line_len++;
    fprintf(stderr, "dsh-sandbox-proxy: remote sandbox rejected stream: %.*s\n", (int)line_len, (const char *)rx_buf);
    free(rx_buf);
    close(sock);
    return 126;
  }

  /* Shift any pipelined frame bytes past the HTTP response headers to offset 0 */
  size_t leftover = rx_len - header_end;
  if (leftover > 0) {
    memmove(rx_buf, rx_buf + header_end, leftover);
  }
  rx_len = leftover;

  int exit_code = 1;
  int got_exit = 0;
  unsigned char io_chunk[16384];
  if (!stdin_open) {
    (void)send_frame(sock, FRAME_STDIN_EOF, NULL, 0);
  }

  while (!got_exit) {
    /* First drain any complete frames already buffered */
    size_t off = 0;
    while (rx_len - off >= 5) {
      uint8_t ftype = rx_buf[off];
      uint32_t flen = ((uint32_t)rx_buf[off + 1] << 24) |
                      ((uint32_t)rx_buf[off + 2] << 16) |
                      ((uint32_t)rx_buf[off + 3] << 8) |
                      ((uint32_t)rx_buf[off + 4]);
      if (flen > MAX_FRAME_LEN) {
        fprintf(stderr, "dsh-sandbox-proxy: frame too large (%u bytes)\n", flen);
        got_exit = 1;
        exit_code = 1;
        break;
      }
      if (rx_len - off < 5u + flen) break;

      const unsigned char *payload = rx_buf + off + 5;
      if (ftype == FRAME_STDOUT) {
        if (flen > 0) (void)write_all(STDOUT_FILENO, payload, flen);
      } else if (ftype == FRAME_STDERR) {
        if (flen > 0) (void)write_all(STDERR_FILENO, payload, flen);
      } else if (ftype == FRAME_ERROR) {
        (void)write_all(STDERR_FILENO, "dsh-sandbox: ", 13);
        if (flen > 0) (void)write_all(STDERR_FILENO, payload, flen);
        (void)write_all(STDERR_FILENO, "\n", 1);
      } else if (ftype == FRAME_EXIT) {
        exit_code = parse_exit_code(payload, flen);
        got_exit = 1;
        off += 5u + flen;
        break;
      }
      off += 5u + flen;
    }
    if (off > 0) {
      rx_len -= off;
      if (rx_len > 0) memmove(rx_buf, rx_buf + off, rx_len);
    }
    if (got_exit) break;

    struct pollfd pfds[3];
    int nfds = 0;
    int idx_sock = nfds++;
    pfds[idx_sock].fd = sock;
    pfds[idx_sock].events = POLLIN;
    pfds[idx_sock].revents = 0;

    int idx_stdin = -1;
    if (stdin_open) {
      idx_stdin = nfds++;
      pfds[idx_stdin].fd = STDIN_FILENO;
      pfds[idx_stdin].events = POLLIN;
      pfds[idx_stdin].revents = 0;
    }

    int idx_sig = -1;
    if (g_sigpipe[0] >= 0) {
      idx_sig = nfds++;
      pfds[idx_sig].fd = g_sigpipe[0];
      pfds[idx_sig].events = POLLIN;
      pfds[idx_sig].revents = 0;
    }

    int pr = poll(pfds, (nfds_t)nfds, -1);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }

    if (idx_sig >= 0 && (pfds[idx_sig].revents & POLLIN)) {
      unsigned char sb = 0;
      ssize_t sn = read(g_sigpipe[0], &sb, 1);
      if (sn == 1) {
        const char *sname = (sb == 2) ? "SIGINT" : "SIGTERM";
        (void)send_frame(sock, FRAME_SIGNAL, sname, (uint32_t)strlen(sname));
      }
    }

    if (idx_stdin >= 0 && (pfds[idx_stdin].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) {
      if (pfds[idx_stdin].revents & POLLNVAL) {
        stdin_open = 0;
        (void)send_frame(sock, FRAME_STDIN_EOF, NULL, 0);
      } else {
        ssize_t rn = read(STDIN_FILENO, io_chunk, sizeof(io_chunk));
        if (rn > 0) {
          if (send_frame(sock, FRAME_STDIN, io_chunk, (uint32_t)rn) != 0) break;
        } else if (rn == 0 || (rn < 0 && errno != EINTR && errno != EAGAIN)) {
          stdin_open = 0;
          (void)send_frame(sock, FRAME_STDIN_EOF, NULL, 0);
        }
      }
    }

    if (pfds[idx_sock].revents & (POLLIN | POLLHUP | POLLERR)) {
      if (ensure_capacity(&rx_buf, &rx_cap, rx_len + 16384) != 0) break;
      ssize_t rn = read(sock, rx_buf + rx_len, 16384);
      if (rn > 0) {
        rx_len += (size_t)rn;
      } else if (rn == 0 || (rn < 0 && errno != EINTR)) {
        break;
      }
    }
  }

  free(rx_buf);
  close(sock);
  if (g_sigpipe[0] >= 0) close(g_sigpipe[0]);
  if (g_sigpipe[1] >= 0) close(g_sigpipe[1]);
  return exit_code;
}
