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
#include <strings.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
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

static int64_t monotonic_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static int get_handshake_timeout_ms(void) {
  const char *env = getenv("DSH_SANDBOX_HANDSHAKE_TIMEOUT_MS");
  if (env && *env) {
    char *endp = NULL;
    long v = strtol(env, &endp, 10);
    if (endp != env && v >= 200 && v <= 15000) return (int)v;
  }
  return 2500;
}

static int get_retry_budget_ms(void) {
  const char *env = getenv("DSH_SANDBOX_RETRY_BUDGET_MS");
  if (env && *env) {
    char *endp = NULL;
    long v = strtol(env, &endp, 10);
    if (endp != env && v >= 0 && v <= 120000) return (int)v;
  }
  return 25000;
}

static void handle_signal(int sig) {
  unsigned char b = (sig == SIGINT) ? 2 : 15;
  int saved = errno;
  if (g_sigpipe[1] >= 0) {
    ssize_t ignored = write(g_sigpipe[1], &b, 1);
    (void)ignored;
  }
  errno = saved;
}

static int check_sigpipe(int *out_sig) {
  if (g_sigpipe[0] < 0) return 0;
  struct pollfd sp;
  sp.fd = g_sigpipe[0];
  sp.events = POLLIN;
  sp.revents = 0;
  if (poll(&sp, 1, 0) > 0 && (sp.revents & POLLIN)) {
    unsigned char b = 15;
    ssize_t rn = read(g_sigpipe[0], &b, 1);
    if (rn > 0 && out_sig) *out_sig = (int)b;
    else if (out_sig) *out_sig = 15;
    return 1;
  }
  return 0;
}

/* Signal-interruptible sleep used during bounded 429/503 backoff retry (INV-S3). Returns 0 on normal wakeup, -2 on signal. */
static int sleep_interruptible_ms(int ms, int *out_sig) {
  if (ms <= 0) return check_sigpipe(out_sig) ? -2 : 0;
  int64_t deadline = monotonic_ms() + ms;
  for (;;) {
    if (check_sigpipe(out_sig)) return -2;
    int64_t rem = deadline - monotonic_ms();
    if (rem <= 0) return 0;
    if (g_sigpipe[0] >= 0) {
      struct pollfd sp;
      sp.fd = g_sigpipe[0];
      sp.events = POLLIN;
      sp.revents = 0;
      int pr = poll(&sp, 1, (int)(rem > 5000 ? 5000 : rem));
      if (pr < 0) {
        if (errno == EINTR) continue;
        return 0;
      }
      if (pr > 0) {
        if (sp.revents & POLLIN) {
          unsigned char b = 15;
          ssize_t rn = read(g_sigpipe[0], &b, 1);
          if (rn > 0 && out_sig) *out_sig = (int)b;
          else if (out_sig) *out_sig = 15;
          return -2;
        }
        if (sp.revents & (POLLERR | POLLHUP | POLLNVAL)) {
          return 0;
        }
      }
    } else {
      struct timespec req;
      req.tv_sec = rem / 1000;
      req.tv_nsec = (rem % 1000) * 1000000L;
      nanosleep(&req, NULL);
    }
  }
}

static int wait_fd_event(int fd, short events, int64_t deadline_ms, int *out_sig) {
  for (;;) {
    if (check_sigpipe(out_sig)) return -2;
    int64_t rem = deadline_ms - monotonic_ms();
    if (rem <= 0) return -3;
    struct pollfd pfds[2];
    nfds_t nfds = 1;
    pfds[0].fd = fd;
    pfds[0].events = events;
    pfds[0].revents = 0;
    if (g_sigpipe[0] >= 0) {
      pfds[1].fd = g_sigpipe[0];
      pfds[1].events = POLLIN;
      pfds[1].revents = 0;
      nfds = 2;
    }
    int pr = poll(pfds, nfds, (int)(rem > 30000 ? 30000 : rem));
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (pr == 0) return -3;
    if (nfds == 2 && (pfds[1].revents & POLLIN)) {
      unsigned char b = 15;
      ssize_t rn = read(g_sigpipe[0], &b, 1);
      if (rn > 0 && out_sig) *out_sig = (int)b;
      else if (out_sig) *out_sig = 15;
      return -2;
    }
    if (pfds[0].revents & (POLLERR | POLLNVAL)) return -1;
    if (pfds[0].revents & (events | POLLHUP)) return 0;
  }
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

static int write_all_timeout(int fd, const void *buf, size_t len, int64_t deadline_ms, int *out_sig) {
  const unsigned char *p = (const unsigned char *)buf;
  while (len > 0) {
    int wr = wait_fd_event(fd, POLLOUT, deadline_ms, out_sig);
    if (wr != 0) return wr;
    ssize_t n = write(fd, p, len);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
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

/* Returns connected non-blocking sock >= 0, -2 on signal, -3 on timeout, -1 on error. */
static int connect_tcp_timeout(const char *host, const char *port, int64_t deadline_ms, int *out_sig) {
  if (check_sigpipe(out_sig)) return -2;

  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;

  struct addrinfo *res = NULL;
  int rc = getaddrinfo(host, port, &hints, &res);
  if (rc != 0) {
    return -1;
  }

  int sock = -1;
  int last_rc = -1;
  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    if (check_sigpipe(out_sig)) {
      last_rc = -2;
      break;
    }
    if (monotonic_ms() >= deadline_ms) {
      last_rc = -3;
      break;
    }
    sock = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (sock < 0) continue;
    int flags = fcntl(sock, F_GETFL, 0);
    if (flags >= 0) (void)fcntl(sock, F_SETFL, flags | O_NONBLOCK);

    int cr = connect(sock, ai->ai_addr, ai->ai_addrlen);
    if (cr == 0) {
      int one = 1;
      (void)setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
      break;
    }
    if (errno == EINPROGRESS) {
      int wr = wait_fd_event(sock, POLLOUT, deadline_ms, out_sig);
      if (wr == 0) {
        int so_err = 0;
        socklen_t so_len = sizeof(so_err);
        if (getsockopt(sock, SOL_SOCKET, SO_ERROR, &so_err, &so_len) == 0 && so_err == 0) {
          int one = 1;
          (void)setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
          break;
        }
        last_rc = -1;
      } else {
        last_rc = wr;
        close(sock);
        sock = -1;
        if (wr == -2) break;
        continue;
      }
    }
    close(sock);
    sock = -1;
  }
  freeaddrinfo(res);
  return (sock >= 0) ? sock : last_rc;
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

static int has_crlf_or_ctl(const char *s) {
  if (!s) return 1;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p <= 0x20 || *p == 0x7f) return 1;
  }
  return 0;
}

static int is_valid_port(const char *p) {
  if (!p || !*p) return 0;
  size_t len = strlen(p);
  if (len == 0 || len > 5) return 0;
  long val = 0;
  for (size_t i = 0; i < len; i++) {
    if (p[i] < '0' || p[i] > '9') return 0;
    val = val * 10 + (p[i] - '0');
  }
  return (val >= 1 && val <= 65535) ? 1 : 0;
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

#define MAX_ENDPOINTS 16

typedef struct {
  char host[256];
  char port[16];
} SandboxEndpoint;

static int parse_endpoint_token(const char *tok, SandboxEndpoint *out) {
  if (!tok) return -1;
  while (*tok == ' ' || *tok == '\t') tok++;
  size_t tlen = strlen(tok);
  while (tlen > 0 && (tok[tlen - 1] == ' ' || tok[tlen - 1] == '\t')) tlen--;
  if (tlen == 0) return -1;

  const char *colon = NULL;
  if (tok[0] == '[') {
    const char *rb = (const char *)memchr(tok, ']', tlen);
    if (!rb || (size_t)(rb - tok) + 1 >= tlen || rb[1] != ':') return -1;
    size_t hlen = (size_t)(rb - (tok + 1));
    if (hlen == 0 || hlen >= sizeof(out->host)) return -1;
    memcpy(out->host, tok + 1, hlen);
    out->host[hlen] = '\0';
    colon = rb + 1;
  } else {
    for (size_t i = tlen; i > 0; i--) {
      if (tok[i - 1] == ':') {
        colon = tok + (i - 1);
        break;
      }
    }
    if (!colon) return -1;
    size_t hlen = (size_t)(colon - tok);
    if (hlen == 0 || hlen >= sizeof(out->host)) return -1;
    memcpy(out->host, tok, hlen);
    out->host[hlen] = '\0';
  }
  const char *p = colon + 1;
  size_t plen = (size_t)((tok + tlen) - p);
  if (plen == 0 || plen >= sizeof(out->port)) return -1;
  memcpy(out->port, p, plen);
  out->port[plen] = '\0';
  if (has_crlf_or_ctl(out->host) || !is_valid_port(out->port)) return -1;
  return 0;
}

static int has_retryable_header(const unsigned char *buf, size_t header_end) {
  size_t pos = 0;
  /* Skip HTTP status line */
  while (pos < header_end && buf[pos] != '\n') pos++;
  if (pos < header_end) pos++;
  while (pos < header_end) {
    size_t line_start = pos;
    while (pos < header_end && buf[pos] != '\n') pos++;
    size_t line_end = pos;
    if (pos < header_end) pos++;
    if (line_end > line_start && buf[line_end - 1] == '\r') line_end--;
    size_t line_len = line_end - line_start;
    if (line_len == 0) break;
    if (line_len >= 16 && strncasecmp((const char *)(buf + line_start), "x-dsh-retryable:", 16) == 0) {
      size_t v = line_start + 16;
      while (v < line_end && (buf[v] == ' ' || buf[v] == '\t')) v++;
      size_t vend = line_end;
      while (vend > v && (buf[vend - 1] == ' ' || buf[vend - 1] == '\t')) vend--;
      if (vend - v == 1 && buf[v] == '1') return 1;
    }
  }
  return 0;
}

/* Bounded ASCII decimal parser for non-NUL-terminated HTTP slices (P0-2: zero over-read, zero signed overflow UB). */
static int parse_bounded_uint(const unsigned char *p, const unsigned char *end, int max_val, int *out_val) {
  int saw_digit = 0;
  int acc = 0;
  while (p < end && *p >= '0' && *p <= '9') {
    saw_digit = 1;
    int digit = (int)(*p - '0');
    if (digit > max_val || acc > (max_val - digit) / 10) {
      acc = max_val;
    } else {
      acc = acc * 10 + digit;
    }
    p++;
  }
  if (!saw_digit) return 0;
  if (out_val) *out_val = acc;
  return 1;
}

static int parse_retry_after_ms(const unsigned char *buf, size_t header_end) {
  int from_ms = 0;
  int from_sec = 0;
  size_t pos = 0;
  while (pos < header_end && buf[pos] != '\n') pos++;
  if (pos < header_end) pos++;
  while (pos < header_end) {
    size_t line_start = pos;
    while (pos < header_end && buf[pos] != '\n') pos++;
    size_t line_end = pos;
    if (pos < header_end) pos++;
    if (line_end > line_start && buf[line_end - 1] == '\r') line_end--;
    size_t line_len = line_end - line_start;
    if (line_len == 0) break;
    if (line_len >= 21 && strncasecmp((const char *)(buf + line_start), "x-dsh-retry-after-ms:", 21) == 0) {
      size_t v = line_start + 21;
      while (v < line_end && (buf[v] == ' ' || buf[v] == '\t')) v++;
      int parsed_ms = 0;
      if (parse_bounded_uint(buf + v, buf + line_end, 10000, &parsed_ms) && parsed_ms >= 50) {
        from_ms = parsed_ms;
      }
    } else if (line_len >= 12 && strncasecmp((const char *)(buf + line_start), "retry-after:", 12) == 0) {
      size_t v = line_start + 12;
      while (v < line_end && (buf[v] == ' ' || buf[v] == '\t')) v++;
      int parsed_sec = 0;
      if (parse_bounded_uint(buf + v, buf + line_end, 10, &parsed_sec) && parsed_sec > 0) {
        from_sec = parsed_sec * 1000;
      }
    }
  }
  return from_ms > 0 ? from_ms : from_sec;
}

/*
 * Attempts TCP connect + HTTP/1.1 Upgrade handshake against one sandbox endpoint
 * within `timeout_ms` while remaining cancellable by SIGINT/SIGTERM via g_sigpipe.
 * Returns:
 *   0  -> HTTP 101 succeeded (*out_sock in blocking mode, *out_rx_buf populated)
 *   1  -> Retryable rejection (connect/timeout error, HTTP 503/429/409, or X-Dsh-Retryable: 1)
 *  -1  -> Fatal non-retryable rejection (e.g. HTTP 400/401/404)
 *  -2  -> Interrupted by SIGINT/SIGTERM (*out_sig populated)
 */
static int try_upgrade_endpoint(
    const SandboxEndpoint *ep,
    const char *spec_b64,
    const char *cwd_b64,
    const char *auth_ts,
    const char *auth_sig,
    int probe_only,
    int timeout_ms,
    int *out_sock,
    unsigned char **out_rx_buf,
    size_t *out_rx_cap,
    size_t *out_rx_len,
    int *out_sig,
    int *out_status_code,
    int *out_retry_after_ms,
    char *last_err,
    size_t last_err_cap) {
  if (out_status_code) *out_status_code = 0;
  if (out_retry_after_ms) *out_retry_after_ms = 0;
  int64_t deadline_ms = monotonic_ms() + timeout_ms;
  int sock = connect_tcp_timeout(ep->host, ep->port, deadline_ms, out_sig);
  if (sock < 0) {
    if (sock == -2) return -2;
    snprintf(
        last_err,
        last_err_cap,
        "%s:%s %s",
        ep->host,
        ep->port,
        (sock == -3) ? "connect timed out" : "connect failed");
    return 1;
  }

  int is_ipv6 = (strchr(ep->host, ':') != NULL) ? 1 : 0;
  const char *probe_hdr = probe_only ? "X-Dsh-Overflow-Probe: 1\r\n" : "";
  size_t req_cap = strlen(ep->host) + strlen(ep->port) + strlen(spec_b64) + strlen(cwd_b64) +
                   strlen(auth_ts) + strlen(auth_sig) + strlen(probe_hdr) + 512;
  char *req_buf = (char *)malloc(req_cap);
  if (!req_buf) {
    close(sock);
    snprintf(last_err, last_err_cap, "out of memory");
    return -1;
  }
  int req_len = snprintf(
      req_buf,
      req_cap,
      "GET /internal/sandbox/stream HTTP/1.1\r\n"
      "Host: %s%s%s:%s\r\n"
      "Connection: Upgrade\r\n"
      "Upgrade: dsh-sandbox\r\n"
      "X-Dsh-Sandbox-Spec: %s\r\n"
      "X-Dsh-Sandbox-Cwd-B64: %s\r\n"
      "X-Dsh-Service-Ts: %s\r\n"
      "X-Dsh-Service-Sig: %s\r\n"
      "%s"
      "\r\n",
      is_ipv6 ? "[" : "",
      ep->host,
      is_ipv6 ? "]" : "",
      ep->port,
      spec_b64,
      cwd_b64,
      auth_ts,
      auth_sig,
      probe_hdr);
  if (req_len <= 0 || (size_t)req_len >= req_cap) {
    free(req_buf);
    close(sock);
    snprintf(last_err, last_err_cap, "%s:%s handshake request build failed", ep->host, ep->port);
    return -1;
  }
  int wr = write_all_timeout(sock, req_buf, (size_t)req_len, deadline_ms, out_sig);
  free(req_buf);
  if (wr != 0) {
    close(sock);
    if (wr == -2) return -2;
    snprintf(
        last_err,
        last_err_cap,
        "%s:%s %s",
        ep->host,
        ep->port,
        (wr == -3) ? "write handshake timed out" : "write handshake failed");
    return 1;
  }

  unsigned char *rx_buf = NULL;
  size_t rx_cap = 0;
  size_t rx_len = 0;
  size_t header_end = 0;
  while (header_end == 0) {
    if (rx_len > 65536) {
      free(rx_buf);
      close(sock);
      snprintf(last_err, last_err_cap, "%s:%s oversized handshake header", ep->host, ep->port);
      return -1;
    }
    if (ensure_capacity(&rx_buf, &rx_cap, rx_len + 4096) != 0) {
      free(rx_buf);
      close(sock);
      snprintf(last_err, last_err_cap, "out of memory");
      return -1;
    }
    int rr = wait_fd_event(sock, POLLIN, deadline_ms, out_sig);
    if (rr != 0) {
      free(rx_buf);
      close(sock);
      if (rr == -2) return -2;
      snprintf(
          last_err,
          last_err_cap,
          "%s:%s %s",
          ep->host,
          ep->port,
          (rr == -3) ? "handshake timed out" : "read handshake poll error");
      return 1;
    }
    ssize_t n = read(sock, rx_buf + rx_len, 4096);
    if (n < 0) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
      free(rx_buf);
      close(sock);
      snprintf(last_err, last_err_cap, "%s:%s read handshake error", ep->host, ep->port);
      return 1;
    }
    if (n == 0) {
      free(rx_buf);
      close(sock);
      snprintf(last_err, last_err_cap, "%s:%s closed during handshake", ep->host, ep->port);
      return 1;
    }
    rx_len += (size_t)n;
    for (size_t i = 0; i + 3 < rx_len; i++) {
      if (rx_buf[i] == '\r' && rx_buf[i + 1] == '\n' && rx_buf[i + 2] == '\r' && rx_buf[i + 3] == '\n') {
        header_end = i + 4;
        break;
      }
    }
  }

  if (header_end >= 13 &&
      memcmp(rx_buf, "HTTP/1.1 101", 12) == 0 &&
      (rx_buf[12] == ' ' || rx_buf[12] == '\r' || rx_buf[12] == '\n')) {
    /* Restore blocking mode for full-duplex binary frame streaming (may wait up to 60s in Pass 2 queue). */
    int flags = fcntl(sock, F_GETFL, 0);
    if (flags >= 0) (void)fcntl(sock, F_SETFL, flags & ~O_NONBLOCK);
    size_t leftover = rx_len - header_end;
    if (leftover > 0) {
      memmove(rx_buf, rx_buf + header_end, leftover);
    }
    *out_sock = sock;
    *out_rx_buf = rx_buf;
    *out_rx_cap = rx_cap;
    *out_rx_len = leftover;
    return 0;
  }

  size_t line_len = 0;
  while (line_len < header_end && rx_buf[line_len] != '\r' && rx_buf[line_len] != '\n') line_len++;
  int status_code = 0;
  if (line_len >= 12 && memcmp(rx_buf, "HTTP/1.", 7) == 0 && rx_buf[8] == ' ') {
    size_t st_pos = 9;
    while (st_pos < line_len && rx_buf[st_pos] == ' ') st_pos++;
    if (st_pos + 3 <= line_len &&
        rx_buf[st_pos] >= '0' && rx_buf[st_pos] <= '9' &&
        rx_buf[st_pos + 1] >= '0' && rx_buf[st_pos + 1] <= '9' &&
        rx_buf[st_pos + 2] >= '0' && rx_buf[st_pos + 2] <= '9' &&
        (st_pos + 3 == line_len || rx_buf[st_pos + 3] == ' ')) {
      status_code = (rx_buf[st_pos] - '0') * 100 + (rx_buf[st_pos + 1] - '0') * 10 + (rx_buf[st_pos + 2] - '0');
    }
  }
  if (out_status_code) *out_status_code = status_code;
  if (out_retry_after_ms) *out_retry_after_ms = parse_retry_after_ms(rx_buf, header_end);
  int retryable = (status_code == 503 || status_code == 429 || status_code == 409) ? 1 : 0;
  if (!retryable && has_retryable_header(rx_buf, header_end)) {
    retryable = 1;
  }

  snprintf(last_err, last_err_cap, "%s:%s rejected: %.*s", ep->host, ep->port, (int)line_len, (const char *)rx_buf);
  free(rx_buf);
  close(sock);
  return retryable ? 1 : -1;
}

int main(int argc, char **argv) {
  const char *host = NULL;
  const char *port = NULL;
  const char *endpoints_csv = NULL;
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
    } else if (strcmp(argv[i], "--endpoints") == 0 && i + 1 < argc) {
      endpoints_csv = argv[++i];
    } else if (strcmp(argv[i], "--auth-ts") == 0 && i + 1 < argc) {
      auth_ts = argv[++i];
    } else if (strcmp(argv[i], "--auth-sig") == 0 && i + 1 < argc) {
      auth_sig = argv[++i];
    } else if (strcmp(argv[i], "--spec-b64") == 0 && i + 1 < argc) {
      spec_b64 = argv[++i];
    }
  }

  SandboxEndpoint endpoints[MAX_ENDPOINTS];
  int num_endpoints = 0;

  if (endpoints_csv && *endpoints_csv) {
    char *copy = strdup(endpoints_csv);
    if (!copy) return 126;
    char *saveptr = NULL;
    for (char *tok = strtok_r(copy, ",", &saveptr); tok != NULL && num_endpoints < MAX_ENDPOINTS; tok = strtok_r(NULL, ",", &saveptr)) {
      if (parse_endpoint_token(tok, &endpoints[num_endpoints]) == 0) {
        num_endpoints++;
      }
    }
    free(copy);
  }
  if (num_endpoints == 0 && host && port) {
    size_t hlen = strlen(host);
    const char *hstart = host;
    if (hlen >= 2 && host[0] == '[' && host[hlen - 1] == ']') {
      hstart = host + 1;
      hlen -= 2;
    }
    if (hlen == 0 || hlen >= sizeof(endpoints[0].host) || !is_valid_port(port)) {
      fprintf(stderr, "dsh-sandbox-proxy: invalid --host/--port arguments\n");
      return 126;
    }
    memcpy(endpoints[0].host, hstart, hlen);
    endpoints[0].host[hlen] = '\0';
    if (has_crlf_or_ctl(endpoints[0].host)) {
      fprintf(stderr, "dsh-sandbox-proxy: invalid --host/--port arguments\n");
      return 126;
    }
    strcpy(endpoints[0].port, port);
    num_endpoints = 1;
  }

  if (num_endpoints == 0 || !auth_ts || !auth_sig || !spec_b64) {
    fprintf(stderr, "dsh-sandbox-proxy: missing required arguments (--endpoints or --host --port, --auth-ts, --auth-sig, --spec-b64)\n");
    return 126;
  }
  if (has_crlf_or_ctl(auth_ts) || has_crlf_or_ctl(auth_sig) || has_crlf_or_ctl(spec_b64)) {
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

  char cwd_buf[PATH_MAX];
  const char *cwd = getcwd(cwd_buf, sizeof(cwd_buf));
  if (!cwd) cwd = "";
  size_t cwd_len = strlen(cwd);
  size_t cwd_b64_cap = ((cwd_len + 2) / 3) * 4 + 4;
  char *cwd_b64 = (char *)malloc(cwd_b64_cap);
  if (!cwd_b64) return 126;
  base64_encode((const unsigned char *)cwd, cwd_len, cwd_b64);

  int sock = -1;
  unsigned char *rx_buf = NULL;
  size_t rx_cap = 0;
  size_t rx_len = 0;
  int sig_received = 0;
  int hs_timeout_ms = get_handshake_timeout_ms();
  int retry_budget_ms = get_retry_budget_ms();
  int64_t retry_deadline_ms = monotonic_ms() + retry_budget_ms;
  uint32_t jitter_state = (uint32_t)getpid() ^ (uint32_t)monotonic_ms() ^ 0x9e3779b9u;
  char last_err[512];
  last_err[0] = '\0';

  int last_round_all_busy = 0;
  for (int round = 0; round < 100 && sock < 0; round++) {
    int saw_transient = 0;
    int round_saw_busy = 0;
    int round_saw_non_busy = 0;
    int min_retry_after_ms = 0;

    /* Pass 1 (Fast Work-Stealing Probe): when multiple candidates exist, grab any immediately free slot first. */
    if (num_endpoints > 1) {
      for (int i = 0; i < num_endpoints; i++) {
        int st_code = 0;
        int ra_ms = 0;
        int r = try_upgrade_endpoint(
            &endpoints[i], spec_b64, cwd_b64, auth_ts, auth_sig, 1, hs_timeout_ms,
            &sock, &rx_buf, &rx_cap, &rx_len, &sig_received, &st_code, &ra_ms, last_err, sizeof(last_err));
        if (r == 0) break;
        if (r == -2) {
          free(cwd_b64);
          return 128 + (sig_received > 0 ? sig_received : 15);
        }
        if (r < 0) {
          fprintf(stderr, "dsh-sandbox-proxy: %s\n", last_err);
          free(cwd_b64);
          return 126;
        }
      }
    }

    /* Pass 2 (Global Fair Queue Admission): if all candidates were busy, queue fairly on the least-loaded non-full node. */
    if (sock < 0) {
      for (int i = 0; i < num_endpoints; i++) {
        int st_code = 0;
        int ra_ms = 0;
        int r = try_upgrade_endpoint(
            &endpoints[i], spec_b64, cwd_b64, auth_ts, auth_sig, 0, hs_timeout_ms,
            &sock, &rx_buf, &rx_cap, &rx_len, &sig_received, &st_code, &ra_ms, last_err, sizeof(last_err));
        if (r == 0) break;
        if (r == -2) {
          free(cwd_b64);
          return 128 + (sig_received > 0 ? sig_received : 15);
        }
        if (r < 0) {
          fprintf(stderr, "dsh-sandbox-proxy: %s\n", last_err);
          free(cwd_b64);
          return 126;
        }
        if (st_code == 429 || st_code == 503) {
          round_saw_busy = 1;
        } else {
          round_saw_non_busy = 1;
        }
        if (st_code != 409) {
          saw_transient = 1;
          if (ra_ms > 0 && (min_retry_after_ms == 0 || ra_ms < min_retry_after_ms)) {
            min_retry_after_ms = ra_ms;
          }
        }
      }
    }

    if (sock >= 0) break;
    last_round_all_busy = (round_saw_busy && !round_saw_non_busy) ? 1 : 0;
    int64_t rem_ms = retry_deadline_ms - monotonic_ms();
    if (!saw_transient || retry_budget_ms <= 0 || rem_ms <= 50) {
      break;
    }

    int shift = round < 4 ? round : 4;
    int exp_ms = 500 << shift;
    if (exp_ms > 6000) exp_ms = 6000;
    int base_ms = (min_retry_after_ms > exp_ms) ? min_retry_after_ms : exp_ms;
    jitter_state = jitter_state * 1664525u + 1013904223u;
    int jitter_cap = (base_ms * 3) / 10;
    if (jitter_cap < 50) jitter_cap = 50;
    int jitter_ms = (int)(jitter_state % (uint32_t)jitter_cap);
    int delay_ms = base_ms + jitter_ms;
    if ((int64_t)delay_ms > rem_ms) delay_ms = (int)rem_ms;
    if (sleep_interruptible_ms(delay_ms, &sig_received) == -2) {
      free(cwd_b64);
      return 128 + (sig_received > 0 ? sig_received : 15);
    }
  }
  free(cwd_b64);

  if (sock < 0) {
    if (last_round_all_busy) {
      /* Transient 429/503 overload: emit non-fatal prefix so DSH does NOT misreport "Install bubblewrap",
       * while preserving "Sandbox runner queue full" for honest backpressure observability. */
      fprintf(
          stderr,
          "dsh-sandbox-busy: Sandbox runner queue full / overloaded (%d candidate(s) busy; %s)\n",
          num_endpoints,
          last_err);
      return 75;
    }
    fprintf(stderr, "dsh-sandbox-proxy: all %d sandbox candidates unavailable (%s)\n", num_endpoints, last_err);
    return 126;
  }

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
