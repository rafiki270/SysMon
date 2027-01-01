/*
 * sysmon-daemon.c — Ultra-lightweight native telemetry daemon for SysMon.
 *
 * Zero external dependencies. Compiles natively on macOS, Linux, and Windows.
 * - Binds strictly to 127.0.0.1:<SYSMON_DAEMON_PORT|7737> (loopback only).
 * - Serves GET /health, GET /accounts (Origin-checked, on-demand collector),
 *   and RFC 6455 WebSocket on / (Origin-checked, slow-reader capped).
 * - Uses direct OS kernel APIs (no ps/vm_stat/ioreg/powershell forks).
 */

#if defined(_WIN32)
#  define WIN32_LEAN_AND_MEAN
#  ifndef _WIN32_WINNT
#    define _WIN32_WINNT 0x0601
#  endif
#  include <winsock2.h>
#  include <ws2tcpip.h>
#  include <windows.h>
#  include <tlhelp32.h>
#  include <pdh.h>
#  include <pdhmsg.h>
#  include <psapi.h>
#  ifdef _MSC_VER
#    pragma comment(lib, "ws2_32.lib")
#    pragma comment(lib, "pdh.lib")
#    pragma comment(lib, "advapi32.lib")
#    pragma comment(lib, "psapi.lib")
#  endif
typedef SOCKET sock_t;
#  define INVALID_SOCK INVALID_SOCKET
#  define close_sock closesocket
#  define poll_fds WSAPoll
#else
#  if defined(__linux__)
#    ifndef _GNU_SOURCE
#      define _GNU_SOURCE
#    endif
#  endif
#  include <unistd.h>
#  include <fcntl.h>
#  include <errno.h>
#  include <signal.h>
#  include <poll.h>
#  include <dirent.h>
#  include <sys/types.h>
#  include <sys/socket.h>
#  include <sys/stat.h>
#  include <sys/statvfs.h>
#  include <sys/time.h>
#  include <sys/wait.h>
#  include <netinet/in.h>
#  include <netinet/tcp.h>
#  include <arpa/inet.h>
#  if defined(__APPLE__)
#    include <sys/sysctl.h>
#    include <mach/mach.h>
#    include <mach/mach_time.h>
#    include <mach/processor_info.h>
#    include <mach/vm_map.h>
#    include <libproc.h>
#    include <CoreFoundation/CoreFoundation.h>
#    include <IOKit/IOKitLib.h>
#    include <mach-o/dyld.h>
#  endif
typedef int sock_t;
#  define INVALID_SOCK (-1)
#  define close_sock close
#  define poll_fds poll
#endif

#include <ctype.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define DEFAULT_PORT 7737
#define DEFAULT_INTERVAL_MS 2500
#define MIN_INTERVAL_MS 200
#define HISTORY_WINDOW_MS 60000
#define HISTORY_CAP 64
#define MAX_CLIENTS 16
#define CLIENT_RBUF_CAP 4096
#define CLIENT_WBUF_CAP 32768
#define SNAPSHOT_CAP 16384
#define PROC_TRACK_CAP 1024

static volatile int g_stop = 0;

#if defined(_WIN32)
static BOOL WINAPI win_ctrl_handler(DWORD type) {
  (void)type;
  g_stop = 1;
  return TRUE;
}
#else
static void unix_sig_handler(int sig) {
  (void)sig;
  g_stop = 1;
}
#endif

/* ---------- Time helpers ---------- */

static int64_t now_epoch_ms(void) {
#if defined(_WIN32)
  FILETIME ft;
  GetSystemTimeAsFileTime(&ft);
  uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
  return (int64_t)((t - 116444736000000000ULL) / 10000ULL);
#else
  struct timeval tv;
  gettimeofday(&tv, NULL);
  return (int64_t)tv.tv_sec * 1000LL + (int64_t)(tv.tv_usec / 1000);
#endif
}

static uint64_t now_mono_ms(void) {
#if defined(_WIN32)
  return (uint64_t)GetTickCount64();
#elif defined(__APPLE__)
  static mach_timebase_info_data_t tb = {0, 0};
  if (tb.denom == 0) mach_timebase_info(&tb);
  uint64_t t = mach_absolute_time();
  return (t / 1000000ULL) * tb.numer / tb.denom +
         ((t % 1000000ULL) * tb.numer / tb.denom) / 1000000ULL;
#else
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
#endif
}

/* ---------- Minimal SHA-1 & Base64 (RFC 6455 handshake) ---------- */

static uint32_t rol32(uint32_t v, unsigned n) { return (v << n) | (v >> (32 - n)); }

static void sha1_compute(const uint8_t *msg, size_t len, uint8_t out[20]) {
  uint32_t h0 = 0x67452301U, h1 = 0xEFCDAB89U, h2 = 0x98BADCFEU, h3 = 0x10325476U, h4 = 0xC3D2E1F0U;
  uint64_t bit_len = (uint64_t)len * 8ULL;
  size_t total = ((len + 9 + 63) / 64) * 64;
  uint8_t buf[256];
  uint8_t *data = total <= sizeof(buf) ? buf : (uint8_t *)malloc(total);
  if (!data) { memset(out, 0, 20); return; }
  memcpy(data, msg, len);
  data[len] = 0x80;
  memset(data + len + 1, 0, total - len - 9);
  for (int i = 0; i < 8; i++) data[total - 8 + i] = (uint8_t)(bit_len >> (56 - i * 8));

  for (size_t off = 0; off < total; off += 64) {
    uint32_t w[80];
    for (int i = 0; i < 16; i++) {
      w[i] = ((uint32_t)data[off + i * 4] << 24) |
             ((uint32_t)data[off + i * 4 + 1] << 16) |
             ((uint32_t)data[off + i * 4 + 2] << 8) |
             ((uint32_t)data[off + i * 4 + 3]);
    }
    for (int i = 16; i < 80; i++) w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = h0, b = h1, c = h2, d = h3, e = h4;
    for (int i = 0; i < 80; i++) {
      uint32_t f, k;
      if (i < 20)      { f = (b & c) | ((~b) & d); k = 0x5A827999U; }
      else if (i < 40) { f = b ^ c ^ d;            k = 0x6ED9EBA1U; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDCU; }
      else             { f = b ^ c ^ d;            k = 0xCA62C1D6U; }
      uint32_t tmp = rol32(a, 5) + f + e + k + w[i];
      e = d; d = c; c = rol32(b, 30); b = a; a = tmp;
    }
    h0 += a; h1 += b; h2 += c; h3 += d; h4 += e;
  }
  if (data != buf) free(data);
  uint32_t hs[5] = { h0, h1, h2, h3, h4 };
  for (int i = 0; i < 5; i++) {
    out[i * 4]     = (uint8_t)(hs[i] >> 24);
    out[i * 4 + 1] = (uint8_t)(hs[i] >> 16);
    out[i * 4 + 2] = (uint8_t)(hs[i] >> 8);
    out[i * 4 + 3] = (uint8_t)(hs[i]);
  }
}

static void base64_encode(const uint8_t *in, size_t len, char *out) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t j = 0;
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = ((uint32_t)in[i] << 16) |
                 (i + 1 < len ? ((uint32_t)in[i + 1] << 8) : 0) |
                 (i + 2 < len ? (uint32_t)in[i + 2] : 0);
    out[j++] = tbl[(v >> 18) & 63];
    out[j++] = tbl[(v >> 12) & 63];
    out[j++] = (i + 1 < len) ? tbl[(v >> 6) & 63] : '=';
    out[j++] = (i + 2 < len) ? tbl[v & 63] : '=';
  }
  out[j] = '\0';
}

/* ---------- Small string / JSON helpers ---------- */

static double clamp_pct(double v) {
  if (!isfinite(v)) return -1.0;
  if (v < 0.0) return 0.0;
  if (v > 100.0) return 100.0;
  return v;
}

typedef struct {
  char *buf;
  size_t cap;
  size_t len;
} sbuf_t;

static void sb_append(sbuf_t *sb, const char *s, size_t n) {
  if (sb->len + n + 1 > sb->cap) return;
  memcpy(sb->buf + sb->len, s, n);
  sb->len += n;
  sb->buf[sb->len] = '\0';
}

static void sb_puts(sbuf_t *sb, const char *s) { sb_append(sb, s, strlen(s)); }

static void sb_json_str(sbuf_t *sb, const char *s) {
  sb_append(sb, "\"", 1);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p == '"' || *p == '\\') {
      char esc[2] = { '\\', (char)*p };
      sb_append(sb, esc, 2);
    } else if (*p < 0x20) {
      char esc[8];
      int n = snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)*p);
      if (n > 0) sb_append(sb, esc, (size_t)n);
    } else {
      sb_append(sb, (const char *)p, 1);
    }
  }
  sb_append(sb, "\"", 1);
}

static void sb_json_num_or_null(sbuf_t *sb, bool valid, double v, int prec) {
  if (!valid || !isfinite(v)) { sb_puts(sb, "null"); return; }
  char tmp[64];
  int n = snprintf(tmp, sizeof(tmp), "%.*f", prec, v);
  if (n > 0) sb_append(sb, tmp, (size_t)n);
}

static void sb_json_i64(sbuf_t *sb, int64_t v) {
  char tmp[32];
  int n = snprintf(tmp, sizeof(tmp), "%lld", (long long)v);
  if (n > 0) sb_append(sb, tmp, (size_t)n);
}

static const char *base_name_of(const char *p) {
  const char *s = p;
  for (const char *c = p; *c; c++) {
    if (*c == '/' || *c == '\\') s = c + 1;
  }
  return s;
}

static int ci_starts_with(const char *s, const char *prefix) {
  while (*prefix) {
    if (tolower((unsigned char)*s) != tolower((unsigned char)*prefix)) return 0;
    s++; prefix++;
  }
  return 1;
}

static int ci_contains(const char *hay, const char *needle) {
  size_t nlen = strlen(needle);
  if (!nlen) return 1;
  for (; *hay; hay++) {
    size_t i = 0;
    while (i < nlen && hay[i] && tolower((unsigned char)hay[i]) == tolower((unsigned char)needle[i])) i++;
    if (i == nlen) return 1;
  }
  return 0;
}

/* ---------- Executable directory (for on-demand collector.cjs) ---------- */

static char g_exe_dir[1024];

static void init_exe_dir(const char *argv0) {
  g_exe_dir[0] = '\0';
#if defined(_WIN32)
  DWORD n = GetModuleFileNameA(NULL, g_exe_dir, (DWORD)sizeof(g_exe_dir) - 1);
  if (n > 0 && n < sizeof(g_exe_dir)) {
    g_exe_dir[n] = '\0';
    char *sep = strrchr(g_exe_dir, '\\');
    if (sep) *sep = '\0';
  }
  (void)argv0;
#elif defined(__APPLE__)
  uint32_t sz = (uint32_t)sizeof(g_exe_dir);
  if (_NSGetExecutablePath(g_exe_dir, &sz) == 0) {
    char real[1024];
    if (realpath(g_exe_dir, real)) strncpy(g_exe_dir, real, sizeof(g_exe_dir) - 1);
    char *sep = strrchr(g_exe_dir, '/');
    if (sep) *sep = '\0';
  }
  (void)argv0;
#else
  ssize_t n = readlink("/proc/self/exe", g_exe_dir, sizeof(g_exe_dir) - 1);
  if (n > 0) {
    g_exe_dir[n] = '\0';
    char *sep = strrchr(g_exe_dir, '/');
    if (sep) *sep = '\0';
  } else if (argv0) {
    strncpy(g_exe_dir, argv0, sizeof(g_exe_dir) - 1);
    char *sep = strrchr(g_exe_dir, '/');
    if (sep) *sep = '\0';
    else strcpy(g_exe_dir, ".");
  }
#endif
}

/* ---------- Optional NVIDIA probe (only if nvidia-smi exists) ---------- */

typedef struct {
  bool has_gpu;
  double gpu;
  bool has_vram;
  double vram;
  double vram_used;
  double vram_total;
} gpu_sample_t;

#if defined(_WIN32) || defined(__linux__)
/* A failed probe (driver still loading at boot, GPU reset) is retried after this many samples: 30 s by default. */
#define NVIDIA_RETRY_SAMPLES 12
static int g_nvidia_state = -1; /* -1 unknown, 0 absent, 1 present */
static int g_nvidia_skip = 0;   /* samples left before the next attempt */
static char g_nvidia_path[512];

static int find_nvidia_smi(void) {
  if (g_nvidia_state >= 0) return g_nvidia_state;
  g_nvidia_state = 0;
#if defined(_WIN32)
  DWORD n = SearchPathA(NULL, "nvidia-smi.exe", NULL, (DWORD)sizeof(g_nvidia_path), g_nvidia_path, NULL);
  if (n > 0 && n < sizeof(g_nvidia_path)) { g_nvidia_state = 1; return 1; }
  const char *cands[] = {
    "C:\\Windows\\System32\\nvidia-smi.exe",
    "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe"
  };
  for (size_t i = 0; i < 2; i++) {
    DWORD attr = GetFileAttributesA(cands[i]);
    if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
      strncpy(g_nvidia_path, cands[i], sizeof(g_nvidia_path) - 1);
      g_nvidia_state = 1;
      return 1;
    }
  }
#elif defined(__linux__)
  const char *cands[] = { "/usr/bin/nvidia-smi", "/usr/local/bin/nvidia-smi" };
  for (size_t i = 0; i < 2; i++) {
    if (access(cands[i], X_OK) == 0) {
      strncpy(g_nvidia_path, cands[i], sizeof(g_nvidia_path) - 1);
      g_nvidia_state = 1;
      return 1;
    }
  }
#endif
  return 0;
}

static bool parse_nvidia_csv(const char *out, gpu_sample_t *g) {
  double max_u = -1.0, sum_used = 0.0, sum_total = 0.0;
  int rows = 0;
  const char *p = out;
  while (*p) {
    char line[256];
    size_t i = 0;
    while (*p && *p != '\n' && *p != '\r' && i + 1 < sizeof(line)) line[i++] = *p++;
    line[i] = '\0';
    while (*p == '\n' || *p == '\r') p++;
    double u = 0, used = 0, total = 0;
    if (sscanf(line, " %lf , %lf , %lf", &u, &used, &total) == 3 &&
        isfinite(u) && isfinite(used) && isfinite(total) && total > 0.0) {
      if (u > max_u) max_u = u;
      sum_used += used;
      sum_total += total;
      rows++;
    }
  }
  if (!rows) return false;
  g->has_gpu = true;
  g->gpu = clamp_pct(max_u);
  g->has_vram = true;
  g->vram = clamp_pct(100.0 * sum_used / sum_total);
  g->vram_used = sum_used / 1024.0;
  g->vram_total = sum_total / 1024.0;
  return true;
}

static bool run_nvidia_smi(gpu_sample_t *g) {
  if (!find_nvidia_smi()) return false;
  char out[4096];
  size_t out_len = 0;
  out[0] = '\0';
#if defined(_WIN32)
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE rpipe = NULL, wpipe = NULL;
  if (!CreatePipe(&rpipe, &wpipe, &sa, 0)) return false;
  SetHandleInformation(rpipe, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOA si;
  PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof(si));
  ZeroMemory(&pi, sizeof(pi));
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  si.hStdOutput = wpipe;
  si.hStdError = wpipe;
  si.hStdInput = INVALID_HANDLE_VALUE;
  char cmd[768];
  snprintf(cmd, sizeof(cmd), "\"%s\" --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits", g_nvidia_path);
  BOOL ok = CreateProcessA(NULL, cmd, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
  CloseHandle(wpipe);
  if (!ok) { CloseHandle(rpipe); return false; }
  DWORD nread = 0;
  while (out_len + 1 < sizeof(out) && ReadFile(rpipe, out + out_len, (DWORD)(sizeof(out) - 1 - out_len), &nread, NULL) && nread > 0) {
    out_len += nread;
  }
  out[out_len] = '\0';
  CloseHandle(rpipe);
  if (WaitForSingleObject(pi.hProcess, 3000) == WAIT_TIMEOUT) TerminateProcess(pi.hProcess, 1);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  if (code != 0) { return false; }
#elif defined(__linux__)
  int pfd[2];
  if (pipe(pfd) != 0) return false;
  pid_t pid = fork();
  if (pid < 0) { close(pfd[0]); close(pfd[1]); return false; }
  if (pid == 0) {
    close(pfd[0]);
    dup2(pfd[1], STDOUT_FILENO);
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDERR_FILENO); close(devnull); }
    close(pfd[1]);
    char *argv[] = { g_nvidia_path, "--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits", NULL };
    execv(g_nvidia_path, argv);
    _exit(127);
  }
  close(pfd[1]);
  ssize_t nr;
  while (out_len + 1 < sizeof(out) && (nr = read(pfd[0], out + out_len, sizeof(out) - 1 - out_len)) > 0) {
    out_len += (size_t)nr;
  }
  out[out_len] = '\0';
  close(pfd[0]);
  int status = 0;
  waitpid(pid, &status, 0);
  if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) { return false; }
#else
  return false;
#endif
  return parse_nvidia_csv(out, g);
}

static bool probe_nvidia(gpu_sample_t *g) {
  if (g_nvidia_skip > 0) { g_nvidia_skip--; return false; }
  if (run_nvidia_smi(g)) return true;
  g_nvidia_state = -1; /* look the binary up again too */
  g_nvidia_skip = NVIDIA_RETRY_SAMPLES - 1;
  return false;
}
#endif

/* ---------- Process tracking for native topProc (no /bin/ps or PowerShell) ---------- */

typedef struct {
  uint64_t pid;
  uint64_t ticks;
} proc_entry_t;

static proc_entry_t g_prev_procs[PROC_TRACK_CAP];
static proc_entry_t g_cur_procs[PROC_TRACK_CAP];
static size_t g_prev_proc_count = 0;
static uint64_t g_prev_proc_at_ms = 0;

static int proc_cmp(const void *a, const void *b) {
  uint64_t pa = ((const proc_entry_t *)a)->pid;
  uint64_t pb = ((const proc_entry_t *)b)->pid;
  return (pa > pb) - (pa < pb);
}

static bool find_prev_proc(uint64_t pid, uint64_t *ticks_out) {
  size_t lo = 0, hi = g_prev_proc_count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    if (g_prev_procs[mid].pid == pid) { *ticks_out = g_prev_procs[mid].ticks; return true; }
    if (g_prev_procs[mid].pid < pid) lo = mid + 1;
    else hi = mid;
  }
  return false;
}

/* ---------- Platform telemetry samplers ---------- */

typedef struct {
  char hostname[256];
  char distro[64];
  int cores;
  bool has_cpu;   double cpu;
  gpu_sample_t gpu;
  bool has_mem;   double mem_pct, mem_used, mem_total;
  bool has_disk;  double disk_pct, disk_free;
  double uptime;
  bool has_load;  double load;
  bool has_top;   char top_proc[128]; double top_pct;
  int64_t sampled_at;
} metrics_t;

static bool g_has_prev_cpu = false;
static uint64_t g_prev_cpu_idle = 0;
static uint64_t g_prev_cpu_total = 0;

#if defined(__linux__)

static bool g_has_prev_rc6 = false;
static uint64_t g_prev_rc6_at = 0;
static double g_prev_rc6_ms = 0.0;

static void read_linux_distro(char *out, size_t cap) {
  out[0] = '\0';
  const char *files[] = { "/etc/os-release", "/usr/lib/os-release" };
  for (size_t i = 0; i < 2; i++) {
    FILE *f = fopen(files[i], "r");
    if (!f) continue;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
      if (strncmp(line, "ID=", 3) == 0) {
        char *v = line + 3;
        while (*v == '"' || *v == '\'') v++;
        size_t j = 0;
        while (*v && *v != '"' && *v != '\'' && *v != '\n' && *v != '\r' && j + 1 < cap) {
          out[j++] = *v++;
        }
        out[j] = '\0';
        fclose(f);
        return;
      }
    }
    fclose(f);
  }
}

static bool sample_linux_cpu(uint64_t *idle_out, uint64_t *total_out) {
  FILE *f = fopen("/proc/stat", "r");
  if (!f) return false;
  char line[256];
  bool ok = false;
  if (fgets(line, sizeof(line), f) && strncmp(line, "cpu ", 4) == 0) {
    unsigned long long u=0, n=0, s=0, id=0, io=0, irq=0, sirq=0, st=0;
    int got = sscanf(line + 4, "%llu %llu %llu %llu %llu %llu %llu %llu", &u, &n, &s, &id, &io, &irq, &sirq, &st);
    if (got >= 4) {
      *idle_out = (uint64_t)(id + io);
      *total_out = (uint64_t)(u + n + s + id + io + irq + sirq + st);
      ok = true;
    }
  }
  fclose(f);
  return ok;
}

static bool sample_linux_mem(double *used_out, double *total_out) {
  FILE *f = fopen("/proc/meminfo", "r");
  if (!f) return false;
  unsigned long long total = 0, avail = 0, free_kb = 0;
  char line[256];
  while (fgets(line, sizeof(line), f)) {
    if (strncmp(line, "MemTotal:", 9) == 0) sscanf(line + 9, "%llu", &total);
    else if (strncmp(line, "MemAvailable:", 13) == 0) sscanf(line + 13, "%llu", &avail);
    else if (strncmp(line, "MemFree:", 8) == 0) sscanf(line + 8, "%llu", &free_kb);
  }
  fclose(f);
  if (!total) return false;
  unsigned long long eff = avail ? avail : free_kb;
  *total_out = (double)total * 1024.0;
  *used_out = (double)(total > eff ? (total - eff) : 0) * 1024.0;
  return true;
}

static void sample_linux_gpu(gpu_sample_t *g) {
  if (probe_nvidia(g)) return;
  DIR *dir = opendir("/sys/class/drm");
  if (!dir) return;
  struct dirent *de;
  double sysfs_val = -1.0;
  bool got_rc6 = false;
  double rc6_ms = 0.0;
  while ((de = readdir(dir)) != NULL) {
    if (strncmp(de->d_name, "card", 4) != 0) continue;
    const char *p = de->d_name + 4;
    if (!*p) continue;
    bool digits = true;
    while (*p) { if (!isdigit((unsigned char)*p)) { digits = false; break; } p++; }
    if (!digits) continue;
    char path[256];
    if (sysfs_val < 0.0) {
      snprintf(path, sizeof(path), "/sys/class/drm/%s/device/gpu_busy_percent", de->d_name);
      FILE *f = fopen(path, "r");
      if (f) {
        double v = 0;
        if (fscanf(f, "%lf", &v) == 1 && isfinite(v)) sysfs_val = clamp_pct(v);
        fclose(f);
      }
    }
    if (sysfs_val < 0.0 && !got_rc6) {
      const char *sub[2] = { "gt/gt0/rc6_residency_ms", "power/rc6_residency_ms" };
      for (int i = 0; i < 2 && !got_rc6; i++) {
        snprintf(path, sizeof(path), "/sys/class/drm/%s/%s", de->d_name, sub[i]);
        FILE *f = fopen(path, "r");
        if (f) {
          double v = 0;
          if (fscanf(f, "%lf", &v) == 1 && isfinite(v)) { rc6_ms = v; got_rc6 = true; }
          fclose(f);
        }
      }
    }
  }
  closedir(dir);
  if (sysfs_val >= 0.0) {
    g->has_gpu = true;
    g->gpu = sysfs_val;
  } else if (got_rc6) {
    uint64_t now = now_mono_ms();
    if (g_has_prev_rc6 && now > g_prev_rc6_at) {
      double busy = 100.0 * (1.0 - (rc6_ms - g_prev_rc6_ms) / (double)(now - g_prev_rc6_at));
      g->has_gpu = true;
      g->gpu = clamp_pct(busy);
    }
    g_has_prev_rc6 = true;
    g_prev_rc6_at = now;
    g_prev_rc6_ms = rc6_ms;
  }
}

static void sample_linux_top(metrics_t *m) {
  DIR *dir = opendir("/proc");
  if (!dir) return;
  uint64_t now = now_mono_ms();
  long clk = sysconf(_SC_CLK_TCK);
  if (clk <= 0) clk = 100;
  double dt_s = (g_prev_proc_at_ms > 0 && now > g_prev_proc_at_ms) ? ((double)(now - g_prev_proc_at_ms) / 1000.0) : 0.0;

  proc_entry_t *cur = g_cur_procs;
  size_t count = 0;
  double best_pct = -1.0;
  char best_name[128] = {0};

  struct dirent *de;
  while ((de = readdir(dir)) != NULL && count < PROC_TRACK_CAP) {
    if (!isdigit((unsigned char)de->d_name[0])) continue;
    char *end = NULL;
    unsigned long pid = strtoul(de->d_name, &end, 10);
    if (!end || *end != '\0') continue;
    char pbuf[64];
    snprintf(pbuf, sizeof(pbuf), "/proc/%lu/stat", pid);
    int fd = open(pbuf, O_RDONLY);
    if (fd < 0) continue;
    char sbuf[512];
    ssize_t n = read(fd, sbuf, sizeof(sbuf) - 1);
    close(fd);
    if (n <= 0) continue;
    sbuf[n] = '\0';
    char *lp = strchr(sbuf, '(');
    char *rp = strrchr(sbuf, ')');
    if (!lp || !rp || rp <= lp) continue;
    /* Fields after ') ': state(3) ppid(4) pgrp(5) session(6) tty(7) tpgid(8) flags(9)
       minflt(10) cminflt(11) majflt(12) cmajflt(13) utime(14) stime(15) */
    const char *p = rp + 1;
    unsigned long long ut = 0, st = 0;
    int field = 3;
    while (*p && field <= 15) {
      while (*p == ' ') p++;
      if (!*p) break;
      if (field == 14) ut = strtoull(p, NULL, 10);
      else if (field == 15) st = strtoull(p, NULL, 10);
      while (*p && *p != ' ') p++;
      field++;
    }
    uint64_t ticks = (uint64_t)(ut + st);
    cur[count].pid = (uint64_t)pid;
    cur[count].ticks = ticks;
    count++;

    if (dt_s > 0.05) {
      uint64_t prev_ticks = 0;
      if (find_prev_proc((uint64_t)pid, &prev_ticks) && ticks >= prev_ticks) {
        double pct = 100.0 * (double)(ticks - prev_ticks) / ((double)clk * dt_s);
        if (pct > best_pct) {
          best_pct = pct;
          size_t nlen = (size_t)(rp - lp - 1);
          if (nlen >= sizeof(best_name)) nlen = sizeof(best_name) - 1;
          memcpy(best_name, lp + 1, nlen);
          best_name[nlen] = '\0';
        }
      }
    }
  }
  closedir(dir);

  qsort(cur, count, sizeof(cur[0]), proc_cmp);
  memcpy(g_prev_procs, cur, count * sizeof(cur[0]));
  g_prev_proc_count = count;
  g_prev_proc_at_ms = now;

  if (best_pct >= 0.0 && best_name[0]) {
    m->has_top = true;
    strncpy(m->top_proc, base_name_of(best_name), sizeof(m->top_proc) - 1);
    m->top_pct = best_pct;
  }
}

#elif defined(__APPLE__)

static bool sample_darwin_cpu(uint64_t *idle_out, uint64_t *total_out) {
  natural_t ncpu = 0;
  processor_info_array_t info = NULL;
  mach_msg_type_number_t count = 0;
  if (host_processor_info(mach_host_self(), PROCESSOR_CPU_LOAD_INFO, &ncpu, &info, &count) != KERN_SUCCESS) return false;
  uint64_t idle = 0, total = 0;
  for (natural_t i = 0; i < ncpu; i++) {
    uint64_t u = (uint32_t)info[i * CPU_STATE_MAX + CPU_STATE_USER];
    uint64_t s = (uint32_t)info[i * CPU_STATE_MAX + CPU_STATE_SYSTEM];
    uint64_t n = (uint32_t)info[i * CPU_STATE_MAX + CPU_STATE_NICE];
    uint64_t d = (uint32_t)info[i * CPU_STATE_MAX + CPU_STATE_IDLE];
    idle += d;
    total += u + s + n + d;
  }
  vm_deallocate(mach_task_self(), (vm_address_t)info, count * sizeof(integer_t));
  *idle_out = idle;
  *total_out = total;
  return true;
}

static bool sample_darwin_mem(double *used_out, double *total_out) {
  uint64_t total = 0;
  size_t len = sizeof(total);
  if (sysctlbyname("hw.memsize", &total, &len, NULL, 0) != 0 || !total) return false;
  vm_size_t page_size = 16384;
  host_page_size(mach_host_self(), &page_size);
  vm_statistics64_data_t vm;
  mach_msg_type_number_t cnt = HOST_VM_INFO64_COUNT;
  if (host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&vm, &cnt) != KERN_SUCCESS) return false;
  uint64_t used = ((uint64_t)vm.active_count + (uint64_t)vm.wire_count + (uint64_t)vm.compressor_page_count) * (uint64_t)page_size;
  *total_out = (double)total;
  *used_out = (double)used;
  return true;
}

static bool cf_number(CFTypeRef val, double *out) {
  return val && CFGetTypeID(val) == CFNumberGetTypeID() && CFNumberGetValue((CFNumberRef)val, kCFNumberDoubleType, out);
}

/* GPU memory in bytes. Apple silicon shares system RAM, so the total is all of it; "Alloc" still counts a
 * loaded but idle AI model, which "In use" does not. Discrete cards in Intel Macs report their own VRAM. */
static bool darwin_gpu_mem(io_registry_entry_t svc, CFDictionaryRef stats, double *used, double *total) {
  if (cf_number(CFDictionaryGetValue(stats, CFSTR("Alloc system memory")), used)) {
    uint64_t ram = 0;
    size_t len = sizeof(ram);
    if (sysctlbyname("hw.memsize", &ram, &len, NULL, 0) != 0 || !ram) return false;
    *total = (double)ram;
    return true;
  }
  if (IOObjectConformsTo(svc, "IntelAccelerator")) return false; /* integrated: no memory of its own */
  if (!cf_number(CFDictionaryGetValue(stats, CFSTR("inUseVidMemoryBytes")), used)) return false;
  CFTypeRef mb = IORegistryEntrySearchCFProperty(svc, kIOServicePlane, CFSTR("VRAM,totalMB"), kCFAllocatorDefault,
                                                 kIORegistryIterateRecursively | kIORegistryIterateParents);
  bool ok = cf_number(mb, total) && *total > 0.0;
  if (mb) CFRelease(mb);
  *total *= 1048576.0;
  return ok;
}

static void sample_darwin_gpu(gpu_sample_t *g) {
  io_iterator_t iter = IO_OBJECT_NULL;
  CFMutableDictionaryRef match = IOServiceMatching("IOAccelerator");
  if (!match) return;
  if (IOServiceGetMatchingServices(MACH_PORT_NULL, match, &iter) != KERN_SUCCESS) return;
  double max_u = -1.0, sum_used = 0.0, sum_total = 0.0;
  io_registry_entry_t svc;
  while ((svc = IOIteratorNext(iter)) != IO_OBJECT_NULL) {
    CFTypeRef props = IORegistryEntryCreateCFProperty(svc, CFSTR("PerformanceStatistics"), kCFAllocatorDefault, 0);
    if (props) {
      if (CFGetTypeID(props) == CFDictionaryGetTypeID()) {
        CFTypeRef val = CFDictionaryGetValue((CFDictionaryRef)props, CFSTR("Device Utilization %"));
        if (val && CFGetTypeID(val) == CFNumberGetTypeID()) {
          int64_t num = 0;
          if (CFNumberGetValue((CFNumberRef)val, kCFNumberSInt64Type, &num)) {
            double u = clamp_pct((double)num);
            if (u > max_u) max_u = u;
          }
        }
        double used = 0.0, total = 0.0;
        if (darwin_gpu_mem(svc, (CFDictionaryRef)props, &used, &total)) {
          sum_used += used;
          sum_total += total;
        }
      }
      CFRelease(props);
    }
    IOObjectRelease(svc);
  }
  IOObjectRelease(iter);
  if (max_u >= 0.0) {
    g->has_gpu = true;
    g->gpu = max_u;
  }
  if (sum_total > 0.0) {
    g->has_vram = true;
    g->vram = clamp_pct(100.0 * sum_used / sum_total);
    g->vram_used = sum_used / 1073741824.0;
    g->vram_total = sum_total / 1073741824.0;
  }
}

static void sample_darwin_top(metrics_t *m) {
  static mach_timebase_info_data_t tb = {0, 0};
  if (tb.denom == 0) mach_timebase_info(&tb);

  pid_t pids[PROC_TRACK_CAP];
  int bytes = proc_listallpids(pids, (int)sizeof(pids));
  if (bytes <= 0) return;
  int npids = bytes / (int)sizeof(pid_t);
  if (npids > PROC_TRACK_CAP) npids = PROC_TRACK_CAP;

  uint64_t now = now_mono_ms();
  double dt_ns = (g_prev_proc_at_ms > 0 && now > g_prev_proc_at_ms) ? ((double)(now - g_prev_proc_at_ms) * 1e6) : 0.0;

  proc_entry_t *cur = g_cur_procs;
  size_t count = 0;
  double best_pct = -1.0;
  pid_t best_pid = -1;

  for (int i = 0; i < npids; i++) {
    if (pids[i] <= 0) continue;
    struct proc_taskinfo ti;
    int r = proc_pidinfo(pids[i], PROC_PIDTASKINFO, 0, &ti, (int)sizeof(ti));
    if (r != (int)sizeof(ti)) continue;
    uint64_t ticks = ti.pti_total_user + ti.pti_total_system;
    cur[count].pid = (uint64_t)pids[i];
    cur[count].ticks = ticks;
    count++;
    if (dt_ns > 5e7) {
      uint64_t prev_ticks = 0;
      if (find_prev_proc((uint64_t)pids[i], &prev_ticks) && ticks >= prev_ticks) {
        double used_ns = (double)(ticks - prev_ticks) * (double)tb.numer / (double)tb.denom;
        double pct = 100.0 * used_ns / dt_ns;
        if (pct > best_pct) {
          best_pct = pct;
          best_pid = pids[i];
        }
      }
    }
  }

  qsort(cur, count, sizeof(cur[0]), proc_cmp);
  memcpy(g_prev_procs, cur, count * sizeof(cur[0]));
  g_prev_proc_count = count;
  g_prev_proc_at_ms = now;

  if (best_pid > 0 && best_pct >= 0.0) {
    char name[128] = {0};
    if (proc_name(best_pid, name, (uint32_t)sizeof(name)) > 0 && name[0]) {
      m->has_top = true;
      strncpy(m->top_proc, base_name_of(name), sizeof(m->top_proc) - 1);
      m->top_pct = best_pct;
    }
  }
}

#elif defined(_WIN32)

static PDH_HQUERY g_pdh_query = NULL;
static PDH_HCOUNTER g_pdh_gpu = NULL;
static bool g_pdh_ready = false;

static void init_win_gpu_pdh(void) {
  if (g_pdh_ready) return;
  if (PdhOpenQueryW(NULL, 0, &g_pdh_query) != ERROR_SUCCESS) { g_pdh_query = NULL; return; }
  if (PdhAddEnglishCounterW(g_pdh_query, L"\\GPU Engine(*)\\Utilization Percentage", 0, &g_pdh_gpu) != ERROR_SUCCESS) {
    PdhCloseQuery(g_pdh_query);
    g_pdh_query = NULL;
    return;
  }
  PdhCollectQueryData(g_pdh_query); /* prime baseline */
  g_pdh_ready = true;
}

typedef struct {
  wchar_t key[96];
  double sum;
} gpu_eng_t;

static void sample_win_gpu(gpu_sample_t *g) {
  if (probe_nvidia(g)) return;
  init_win_gpu_pdh();
  if (!g_pdh_ready) return;
  if (PdhCollectQueryData(g_pdh_query) != ERROR_SUCCESS) return;

  DWORD buf_size = 0, item_count = 0;
  PDH_STATUS st = PdhGetFormattedCounterArrayW(g_pdh_gpu, PDH_FMT_DOUBLE, &buf_size, &item_count, NULL);
  if (st != (PDH_STATUS)PDH_MORE_DATA || buf_size == 0 || buf_size > 2 * 1024 * 1024) return;

  PDH_FMT_COUNTERVALUE_ITEM_W *items = (PDH_FMT_COUNTERVALUE_ITEM_W *)malloc(buf_size);
  if (!items) return;
  st = PdhGetFormattedCounterArrayW(g_pdh_gpu, PDH_FMT_DOUBLE, &buf_size, &item_count, items);
  if (st == ERROR_SUCCESS && item_count > 0) {
    gpu_eng_t engs[64];
    size_t neng = 0;
    for (DWORD i = 0; i < item_count; i++) {
      if (items[i].FmtValue.CStatus != ERROR_SUCCESS && items[i].FmtValue.CStatus != PDH_CSTATUS_NEW_DATA) continue;
      double v = items[i].FmtValue.doubleValue;
      if (!isfinite(v) || v < 0.0) continue;
      const wchar_t *name = items[i].szName ? items[i].szName : L"";
      /* Strip leading "pid_<digits>_" to group by GPU engine (matches collector.cjs) */
      if (wcsncmp(name, L"pid_", 4) == 0) {
        const wchar_t *p = name + 4;
        while (*p >= L'0' && *p <= L'9') p++;
        if (*p == L'_') name = p + 1;
      }
      size_t idx = neng;
      for (size_t j = 0; j < neng; j++) {
        if (wcscmp(engs[j].key, name) == 0) { idx = j; break; }
      }
      if (idx == neng) {
        if (neng < 64) {
          wcsncpy(engs[neng].key, name, 95);
          engs[neng].key[95] = L'\0';
          engs[neng].sum = v;
          neng++;
        }
      } else {
        engs[idx].sum += v;
      }
    }
    if (neng > 0) {
      double max_u = 0.0;
      for (size_t j = 0; j < neng; j++) if (engs[j].sum > max_u) max_u = engs[j].sum;
      g->has_gpu = true;
      g->gpu = clamp_pct(max_u);
    }
  }
  free(items);
}

static uint64_t ft_to_u64(FILETIME ft) {
  return ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
}

static bool sample_win_cpu(uint64_t *idle_out, uint64_t *total_out) {
  FILETIME idle, kernel, user;
  if (!GetSystemTimes(&idle, &kernel, &user)) return false;
  uint64_t id = ft_to_u64(idle);
  uint64_t kn = ft_to_u64(kernel);
  uint64_t us = ft_to_u64(user);
  *idle_out = id;
  *total_out = kn + us; /* kernel already includes idle */
  return true;
}

static void sample_win_top(metrics_t *m) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return;

  uint64_t now = now_mono_ms();
  double dt_100ns = (g_prev_proc_at_ms > 0 && now > g_prev_proc_at_ms) ? ((double)(now - g_prev_proc_at_ms) * 10000.0) : 0.0;

  proc_entry_t *cur = g_cur_procs;
  size_t count = 0;
  double best_pct = -1.0;
  char best_name[128] = {0};

  PROCESSENTRY32 pe;
  pe.dwSize = sizeof(pe);
  if (Process32First(snap, &pe)) {
    do {
      if (pe.th32ProcessID == 0 || count >= PROC_TRACK_CAP) continue;
      HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
      if (!h) continue;
      FILETIME c, e, k, u;
      BOOL ok = GetProcessTimes(h, &c, &e, &k, &u);
      CloseHandle(h);
      if (!ok) continue;
      uint64_t ticks = ft_to_u64(k) + ft_to_u64(u);
      cur[count].pid = (uint64_t)pe.th32ProcessID;
      cur[count].ticks = ticks;
      count++;
      if (dt_100ns > 500000.0) {
        uint64_t prev_ticks = 0;
        if (find_prev_proc((uint64_t)pe.th32ProcessID, &prev_ticks) && ticks >= prev_ticks) {
          double pct = 100.0 * (double)(ticks - prev_ticks) / dt_100ns;
          if (pct > best_pct) {
            best_pct = pct;
            strncpy(best_name, base_name_of(pe.szExeFile), sizeof(best_name) - 1);
            best_name[sizeof(best_name) - 1] = '\0';
          }
        }
      }
    } while (Process32Next(snap, &pe));
  }
  CloseHandle(snap);

  qsort(cur, count, sizeof(cur[0]), proc_cmp);
  memcpy(g_prev_procs, cur, count * sizeof(cur[0]));
  g_prev_proc_count = count;
  g_prev_proc_at_ms = now;

  if (best_pct >= 0.0 && best_name[0]) {
    m->has_top = true;
    strncpy(m->top_proc, best_name, sizeof(m->top_proc) - 1);
    m->top_pct = best_pct;
  }
}

#endif

/* ---------- History ring + Snapshot serializer ---------- */

typedef struct {
  int64_t at;
  bool has_cpu; double cpu;
  bool has_gpu; double gpu;
} hist_pt_t;

static hist_pt_t g_hist[HISTORY_CAP];
static size_t g_hist_len = 0;
static char g_last_json[SNAPSHOT_CAP];
static size_t g_last_json_len = 0;
static int64_t g_last_sampled_at = 0;
#if defined(__linux__)
static char g_distro[64] = {0};
#endif

static void sample_all(void) {
  metrics_t m;
  memset(&m, 0, sizeof(m));
  m.sampled_at = now_epoch_ms();

#if defined(_WIN32)
  DWORD hlen = (DWORD)sizeof(m.hostname) - 1;
  if (!GetComputerNameA(m.hostname, &hlen)) strcpy(m.hostname, "windows");
  SYSTEM_INFO si;
  GetSystemInfo(&si);
  m.cores = (int)(si.dwNumberOfProcessors > 0 ? si.dwNumberOfProcessors : 1);
  uint64_t idle = 0, total = 0;
  if (sample_win_cpu(&idle, &total)) {
    if (g_has_prev_cpu && total > g_prev_cpu_total) {
      double pct = 100.0 * (1.0 - (double)(idle - g_prev_cpu_idle) / (double)(total - g_prev_cpu_total));
      m.has_cpu = true;
      m.cpu = clamp_pct(pct);
    }
    g_has_prev_cpu = true;
    g_prev_cpu_idle = idle;
    g_prev_cpu_total = total;
  }
  MEMORYSTATUSEX ms;
  ms.dwLength = sizeof(ms);
  if (GlobalMemoryStatusEx(&ms) && ms.ullTotalPhys > 0) {
    double mt = (double)ms.ullTotalPhys;
    double mu = (double)(ms.ullTotalPhys - ms.ullAvailPhys);
    m.has_mem = true;
    m.mem_total = mt / 1e9;
    m.mem_used = mu / 1e9;
    m.mem_pct = clamp_pct(100.0 * mu / mt);
  }
  ULARGE_INTEGER free_avail, total_bytes;
  if (GetDiskFreeSpaceExW(L"C:\\", &free_avail, &total_bytes, NULL) && total_bytes.QuadPart > 0) {
    double dt = (double)total_bytes.QuadPart;
    double df = (double)free_avail.QuadPart;
    m.has_disk = true;
    m.disk_free = df / 1e9;
    m.disk_pct = clamp_pct(100.0 * (dt - df) / dt);
  }
  m.uptime = (double)GetTickCount64() / 1000.0;
  m.has_load = false;
  sample_win_top(&m);
  sample_win_gpu(&m.gpu);
#elif defined(__APPLE__)
  if (gethostname(m.hostname, sizeof(m.hostname) - 1) != 0) strcpy(m.hostname, "mac");
  int ncpu = 1;
  size_t len = sizeof(ncpu);
  if (sysctlbyname("hw.ncpu", &ncpu, &len, NULL, 0) == 0 && ncpu > 0) m.cores = ncpu;
  else m.cores = 1;
  uint64_t idle = 0, total = 0;
  if (sample_darwin_cpu(&idle, &total)) {
    if (g_has_prev_cpu && total > g_prev_cpu_total) {
      double pct = 100.0 * (1.0 - (double)(idle - g_prev_cpu_idle) / (double)(total - g_prev_cpu_total));
      m.has_cpu = true;
      m.cpu = clamp_pct(pct);
    }
    g_has_prev_cpu = true;
    g_prev_cpu_idle = idle;
    g_prev_cpu_total = total;
  }
  double mu = 0, mt = 0;
  if (sample_darwin_mem(&mu, &mt) && mt > 0.0) {
    m.has_mem = true;
    m.mem_total = mt / 1e9;
    m.mem_used = mu / 1e9;
    m.mem_pct = clamp_pct(100.0 * mu / mt);
  }
  struct statvfs sv;
  if (statvfs("/", &sv) == 0 && sv.f_blocks > 0) {
    double dt = (double)sv.f_blocks * (double)sv.f_frsize;
    double df = (double)sv.f_bavail * (double)sv.f_frsize;
    m.has_disk = true;
    m.disk_free = df / 1e9;
    m.disk_pct = clamp_pct(100.0 * (dt - df) / dt);
  }
  struct timeval bt;
  len = sizeof(bt);
  if (sysctlbyname("kern.boottime", &bt, &len, NULL, 0) == 0) {
    double now_s = (double)m.sampled_at / 1000.0;
    m.uptime = now_s - ((double)bt.tv_sec + (double)bt.tv_usec / 1e6);
    if (m.uptime < 0.0) m.uptime = 0.0;
  }
  double la = 0.0;
  if (getloadavg(&la, 1) == 1) { m.has_load = true; m.load = la; }
  sample_darwin_top(&m);
  sample_darwin_gpu(&m.gpu);
#else
  if (gethostname(m.hostname, sizeof(m.hostname) - 1) != 0) strcpy(m.hostname, "linux");
  strncpy(m.distro, g_distro, sizeof(m.distro) - 1);
  long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
  m.cores = (int)(ncpu > 0 ? ncpu : 1);
  uint64_t idle = 0, total = 0;
  if (sample_linux_cpu(&idle, &total)) {
    if (g_has_prev_cpu && total > g_prev_cpu_total) {
      double pct = 100.0 * (1.0 - (double)(idle - g_prev_cpu_idle) / (double)(total - g_prev_cpu_total));
      m.has_cpu = true;
      m.cpu = clamp_pct(pct);
    }
    g_has_prev_cpu = true;
    g_prev_cpu_idle = idle;
    g_prev_cpu_total = total;
  }
  double mu = 0, mt = 0;
  if (sample_linux_mem(&mu, &mt) && mt > 0.0) {
    m.has_mem = true;
    m.mem_total = mt / 1e9;
    m.mem_used = mu / 1e9;
    m.mem_pct = clamp_pct(100.0 * mu / mt);
  }
  struct statvfs sv;
  if (statvfs("/", &sv) == 0 && sv.f_blocks > 0) {
    double dt = (double)sv.f_blocks * (double)sv.f_frsize;
    double df = (double)sv.f_bavail * (double)sv.f_frsize;
    m.has_disk = true;
    m.disk_free = df / 1e9;
    m.disk_pct = clamp_pct(100.0 * (dt - df) / dt);
  }
  FILE *fu = fopen("/proc/uptime", "r");
  if (fu) { if (fscanf(fu, "%lf", &m.uptime) != 1) m.uptime = 0.0; fclose(fu); }
  FILE *fl = fopen("/proc/loadavg", "r");
  if (fl) { if (fscanf(fl, "%lf", &m.load) == 1) m.has_load = true; fclose(fl); }
  sample_linux_top(&m);
  sample_linux_gpu(&m.gpu);
#endif

  /* Update 60s history ring */
  int64_t cutoff = m.sampled_at - HISTORY_WINDOW_MS;
  size_t dst = 0;
  for (size_t i = 0; i < g_hist_len; i++) {
    if (g_hist[i].at > cutoff) g_hist[dst++] = g_hist[i];
  }
  if (dst == HISTORY_CAP) {
    memmove(g_hist, g_hist + 1, (HISTORY_CAP - 1) * sizeof(g_hist[0]));
    dst = HISTORY_CAP - 1;
  }
  g_hist[dst].at = m.sampled_at;
  g_hist[dst].has_cpu = m.has_cpu;
  g_hist[dst].cpu = m.cpu;
  g_hist[dst].has_gpu = m.gpu.has_gpu;
  g_hist[dst].gpu = m.gpu.gpu;
  g_hist_len = dst + 1;
  g_last_sampled_at = m.sampled_at;

  /* Serialize JSON snapshot */
  sbuf_t sb = { g_last_json, sizeof(g_last_json), 0 };
  sb_puts(&sb, "{\"type\":\"metrics\",\"hostname\":");
  sb_json_str(&sb, m.hostname);
  if (m.distro[0]) {
    sb_puts(&sb, ",\"distro\":");
    sb_json_str(&sb, m.distro);
  }
#if defined(_WIN32)
  sb_puts(&sb, ",\"os\":\"WINDOWS\",\"cores\":");
#elif defined(__APPLE__)
  sb_puts(&sb, ",\"os\":\"MAC\",\"cores\":");
#else
  sb_puts(&sb, ",\"os\":\"LINUX\",\"cores\":");
#endif
  sb_json_i64(&sb, m.cores);
  sb_puts(&sb, ",\"cpu\":");       sb_json_num_or_null(&sb, m.has_cpu, m.cpu, 2);
  sb_puts(&sb, ",\"gpu\":");       sb_json_num_or_null(&sb, m.gpu.has_gpu, m.gpu.gpu, 2);
  sb_puts(&sb, ",\"vram\":");      sb_json_num_or_null(&sb, m.gpu.has_vram, m.gpu.vram, 2);
  sb_puts(&sb, ",\"vramUsed\":");  sb_json_num_or_null(&sb, m.gpu.has_vram, m.gpu.vram_used, 3);
  sb_puts(&sb, ",\"vramTotal\":"); sb_json_num_or_null(&sb, m.gpu.has_vram, m.gpu.vram_total, 3);
  sb_puts(&sb, ",\"mem\":");       sb_json_num_or_null(&sb, m.has_mem, m.mem_pct, 2);
  sb_puts(&sb, ",\"memUsed\":");   sb_json_num_or_null(&sb, m.has_mem, m.mem_used, 3);
  sb_puts(&sb, ",\"memTotal\":");  sb_json_num_or_null(&sb, m.has_mem, m.mem_total, 3);
  sb_puts(&sb, ",\"disk\":");      sb_json_num_or_null(&sb, m.has_disk, m.disk_pct, 2);
  sb_puts(&sb, ",\"diskFree\":");  sb_json_num_or_null(&sb, m.has_disk, m.disk_free, 3);
  sb_puts(&sb, ",\"uptime\":");    sb_json_num_or_null(&sb, true, m.uptime, 2);
  sb_puts(&sb, ",\"load\":");      sb_json_num_or_null(&sb, m.has_load, m.load, 2);
  sb_puts(&sb, ",\"topProc\":");
  if (m.has_top) sb_json_str(&sb, m.top_proc);
  else sb_puts(&sb, "null");
  sb_puts(&sb, ",\"topPct\":");    sb_json_num_or_null(&sb, m.has_top, m.top_pct, 1);
  sb_puts(&sb, ",\"history\":[");
  for (size_t i = 0; i < g_hist_len; i++) {
    if (i > 0) sb_puts(&sb, ",");
    sb_puts(&sb, "{\"at\":");
    sb_json_i64(&sb, g_hist[i].at);
    sb_puts(&sb, ",\"cpu\":");
    sb_json_num_or_null(&sb, g_hist[i].has_cpu, g_hist[i].cpu, 2);
    sb_puts(&sb, ",\"gpu\":");
    sb_json_num_or_null(&sb, g_hist[i].has_gpu, g_hist[i].gpu, 2);
    sb_puts(&sb, "}");
  }
  sb_puts(&sb, "],\"sampledAt\":");
  sb_json_i64(&sb, m.sampled_at);
  sb_puts(&sb, "}");
  g_last_json_len = sb.len;
}

/* ---------- On-demand /accounts runner (runs collector.cjs only if requested) ---------- */

static int run_accounts_collector(const char *vendors, char **out_body, size_t *out_len) {
  *out_body = NULL;
  *out_len = 0;

  /* Check for collector.cjs next to the binary or in ../app/collector.cjs */
  char collector_path[1200];
  bool found = false;
#if defined(_WIN32)
  const char *rels[2] = { "%s\\collector.cjs", "%s\\..\\app\\collector.cjs" };
  for (int i = 0; i < 2; i++) {
    snprintf(collector_path, sizeof(collector_path), rels[i], g_exe_dir);
    DWORD attr = GetFileAttributesA(collector_path);
    if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) { found = true; break; }
  }
#else
  const char *rels[2] = { "%s/collector.cjs", "%s/../app/collector.cjs" };
  for (int i = 0; i < 2; i++) {
    snprintf(collector_path, sizeof(collector_path), rels[i], g_exe_dir);
    if (access(collector_path, R_OK) == 0) { found = true; break; }
  }
#endif
  if (!found) return 501;

  /* Sanitize vendors */
  char mode[256];
  if (vendors && vendors[0]) {
    size_t j = 0;
    strcpy(mode, "accounts:");
    j = strlen(mode);
    for (const char *p = vendors; *p && j + 1 < sizeof(mode); p++) {
      if (isalnum((unsigned char)*p) || *p == ',' || *p == '-' || *p == '_' || *p == '.') {
        mode[j++] = *p;
      }
    }
    mode[j] = '\0';
  } else {
    strcpy(mode, "accounts");
  }

  size_t cap = 65536;
  char *buf = (char *)malloc(cap);
  if (!buf) return 500;
  size_t len = 0;

#if defined(_WIN32)
  char node_path[512];
  DWORD nn = SearchPathA(NULL, "node.exe", NULL, (DWORD)sizeof(node_path), node_path, NULL);
  if (nn == 0 || nn >= sizeof(node_path)) { free(buf); return 501; }
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE rpipe = NULL, wpipe = NULL;
  if (!CreatePipe(&rpipe, &wpipe, &sa, 0)) { free(buf); return 500; }
  SetHandleInformation(rpipe, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOA si;
  PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof(si));
  ZeroMemory(&pi, sizeof(pi));
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  si.hStdOutput = wpipe;
  si.hStdError = INVALID_HANDLE_VALUE;
  si.hStdInput = INVALID_HANDLE_VALUE;
  char cmd[2048];
  snprintf(cmd, sizeof(cmd), "\"%s\" \"%s\" %s", node_path, collector_path, mode);
  BOOL ok = CreateProcessA(NULL, cmd, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
  CloseHandle(wpipe);
  if (!ok) { CloseHandle(rpipe); free(buf); return 501; }
  DWORD nread = 0;
  while (ReadFile(rpipe, buf + len, (DWORD)(cap - len - 1), &nread, NULL) && nread > 0) {
    len += nread;
    if (len + 4096 >= cap && cap < 1024 * 1024) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) break;
      buf = nb;
    }
  }
  CloseHandle(rpipe);
  if (WaitForSingleObject(pi.hProcess, 25000) == WAIT_TIMEOUT) TerminateProcess(pi.hProcess, 1);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  if (code != 0 || len == 0) { free(buf); return 500; }
#else
  char node_path[512] = {0};
  const char *env_node = getenv("SYSMON_NODE_BIN");
  if (env_node && *env_node && access(env_node, X_OK) == 0) {
    strncpy(node_path, env_node, sizeof(node_path) - 1);
  }
  const char *home = getenv("HOME");
  char home_node[512] = {0};
  if (home) snprintf(home_node, sizeof(home_node), "%s/.local/node/bin/node", home);
  char hb_node[512] = {0};
  if (home) snprintf(hb_node, sizeof(hb_node), "%s/.homebrew/bin/node", home);
  const char *cands[5] = {
    home_node[0] ? home_node : NULL,
    hb_node[0] ? hb_node : NULL,
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node"
  };
  for (int i = 0; i < 5 && !node_path[0]; i++) {
    if (cands[i] && access(cands[i], X_OK) == 0) {
      strncpy(node_path, cands[i], sizeof(node_path) - 1);
      break;
    }
  }
  if (!node_path[0]) { free(buf); return 501; }

  int pfd[2];
  if (pipe(pfd) != 0) { free(buf); return 500; }
  pid_t pid = fork();
  if (pid < 0) { close(pfd[0]); close(pfd[1]); free(buf); return 500; }
  if (pid == 0) {
    close(pfd[0]);
    dup2(pfd[1], STDOUT_FILENO);
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDERR_FILENO); close(devnull); }
    close(pfd[1]);
    char *argv[] = { node_path, collector_path, mode, NULL };
    execv(node_path, argv);
    _exit(127);
  }
  close(pfd[1]);
  ssize_t nr;
  while ((nr = read(pfd[0], buf + len, cap - len - 1)) > 0) {
    len += (size_t)nr;
    if (len + 4096 >= cap && cap < 1024 * 1024) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) break;
      buf = nb;
    }
  }
  close(pfd[0]);
  int status = 0;
  waitpid(pid, &status, 0);
  if (!WIFEXITED(status) || WEXITSTATUS(status) != 0 || len == 0) { free(buf); return 500; }
#endif

  buf[len] = '\0';
  *out_body = buf;
  *out_len = len;
  return 200;
}

/* ---------- Socket & WebSocket server ---------- */

static void set_nonblock(sock_t fd) {
#if defined(_WIN32)
  u_long mode = 1;
  ioctlsocket(fd, FIONBIO, &mode);
#else
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
#endif
}

typedef enum { ST_HTTP = 0, ST_WS = 1, ST_CLOSING = 2 } conn_state_t;

typedef struct {
  sock_t fd;
  conn_state_t state;
  uint8_t rbuf[CLIENT_RBUF_CAP];
  size_t rlen;
  uint8_t wbuf[CLIENT_WBUF_CAP];
  size_t wlen;
  size_t woff;
} client_t;

static client_t g_clients[MAX_CLIENTS];

static void client_close(client_t *c) {
  if (c->fd != INVALID_SOCK) {
    close_sock(c->fd);
    c->fd = INVALID_SOCK;
  }
  c->state = ST_HTTP;
  c->rlen = 0;
  c->wlen = 0;
  c->woff = 0;
}

static bool client_queue(client_t *c, const void *data, size_t len) {
  if (c->fd == INVALID_SOCK) return false;
  if (c->woff > 0) {
    size_t rem = c->wlen - c->woff;
    if (rem > 0) memmove(c->wbuf, c->wbuf + c->woff, rem);
    c->wlen = rem;
    c->woff = 0;
  }
  /* Slow-reader protection: drop client instead of growing memory. */
  if (c->wlen + len > sizeof(c->wbuf)) {
    client_close(c);
    return false;
  }
  memcpy(c->wbuf + c->wlen, data, len);
  c->wlen += len;
  return true;
}

static void client_flush(client_t *c) {
  if (c->fd == INVALID_SOCK || c->woff >= c->wlen) return;
  while (c->woff < c->wlen) {
    int n = (int)send(c->fd, (const char *)(c->wbuf + c->woff), (int)(c->wlen - c->woff),
#if defined(MSG_NOSIGNAL)
                      MSG_NOSIGNAL
#else
                      0
#endif
    );
    if (n > 0) {
      c->woff += (size_t)n;
    } else {
#if defined(_WIN32)
      int err = WSAGetLastError();
      if (err == WSAEWOULDBLOCK) break;
#else
      if (errno == EAGAIN || errno == EWOULDBLOCK) break;
#endif
      client_close(c);
      return;
    }
  }
  if (c->woff >= c->wlen) {
    c->woff = 0;
    c->wlen = 0;
    if (c->state == ST_CLOSING) client_close(c);
  }
}

static void ws_send_frame(client_t *c, uint8_t opcode, const void *payload, size_t len) {
  uint8_t hdr[10];
  size_t hlen = 0;
  hdr[0] = (uint8_t)(0x80 | (opcode & 0x0f));
  if (len < 126) {
    hdr[1] = (uint8_t)len;
    hlen = 2;
  } else if (len < 65536) {
    hdr[1] = 126;
    hdr[2] = (uint8_t)(len >> 8);
    hdr[3] = (uint8_t)(len & 0xff);
    hlen = 4;
  } else {
    hdr[1] = 127;
    memset(hdr + 2, 0, 4);
    hdr[6] = (uint8_t)(len >> 24);
    hdr[7] = (uint8_t)(len >> 16);
    hdr[8] = (uint8_t)(len >> 8);
    hdr[9] = (uint8_t)(len & 0xff);
    hlen = 10;
  }
  if (!client_queue(c, hdr, hlen)) return;
  if (len > 0 && !client_queue(c, payload, len)) return;
  client_flush(c);
}

static void send_http_json(client_t *c, int code, const char *status_text, const char *body, size_t body_len) {
  char hdr[256];
  int hlen = snprintf(hdr, sizeof(hdr),
    "HTTP/1.1 %d %s\r\nContent-Type: application/json\r\nContent-Length: %zu\r\nConnection: close\r\n\r\n",
    code, status_text, body_len);
  c->state = ST_CLOSING;
  if (hlen > 0 && client_queue(c, hdr, (size_t)hlen)) {
    if (body_len > 0) client_queue(c, body, body_len);
    client_flush(c);
  }
}

static void handle_http(client_t *c) {
  /* Look for \r\n\r\n */
  size_t hdr_end = 0;
  for (size_t i = 0; i + 3 < c->rlen; i++) {
    if (c->rbuf[i] == '\r' && c->rbuf[i + 1] == '\n' && c->rbuf[i + 2] == '\r' && c->rbuf[i + 3] == '\n') {
      hdr_end = i + 4;
      break;
    }
  }
  if (!hdr_end) {
    if (c->rlen >= sizeof(c->rbuf)) client_close(c);
    return;
  }

  char req[CLIENT_RBUF_CAP + 1];
  memcpy(req, c->rbuf, hdr_end);
  req[hdr_end] = '\0';

  /* Parse request line */
  char method[16] = {0}, target[512] = {0};
  if (sscanf(req, "%15s %511s", method, target) != 2) { client_close(c); return; }

  /* Parse headers */
  bool has_origin = false;
  bool is_ws_upgrade = false;
  char ws_key[128] = {0};

  char *line = strstr(req, "\r\n");
  while (line) {
    line += 2;
    if (*line == '\r' || *line == '\0') break;
    char *eol = strstr(line, "\r\n");
    if (!eol) break;
    *eol = '\0';
    char *colon = strchr(line, ':');
    if (colon) {
      *colon = '\0';
      char *val = colon + 1;
      while (*val == ' ' || *val == '\t') val++;
      if (ci_starts_with(line, "origin") && strlen(line) == 6) {
        has_origin = true;
      } else if (ci_starts_with(line, "upgrade") && strlen(line) == 7) {
        if (ci_contains(val, "websocket")) is_ws_upgrade = true;
      } else if (ci_starts_with(line, "sec-websocket-key") && strlen(line) == 17) {
        strncpy(ws_key, val, sizeof(ws_key) - 1);
      }
    }
    line = eol;
  }

  /* Split path & query */
  char *q = strchr(target, '?');
  const char *query = NULL;
  if (q) { *q = '\0'; query = q + 1; }

  /* WebSocket upgrade */
  if (is_ws_upgrade) {
    if (has_origin || !ws_key[0] || target[0] != '/') {
      client_close(c);
      return;
    }
    char concat[256];
    snprintf(concat, sizeof(concat), "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", ws_key);
    uint8_t digest[20];
    sha1_compute((const uint8_t *)concat, strlen(concat), digest);
    char accept[64];
    base64_encode(digest, 20, accept);

    char resp[256];
    int rlen = snprintf(resp, sizeof(resp),
      "HTTP/1.1 101 Switching Protocols\r\n"
      "Upgrade: websocket\r\n"
      "Connection: Upgrade\r\n"
      "Sec-WebSocket-Accept: %s\r\n\r\n", accept);
    int one = 1;
    setsockopt(c->fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
    c->state = ST_WS;
    /* Keep any trailing bytes after HTTP headers for WS parser */
    size_t rem = c->rlen - hdr_end;
    if (rem > 0) memmove(c->rbuf, c->rbuf + hdr_end, rem);
    c->rlen = rem;
    if (rlen > 0 && client_queue(c, resp, (size_t)rlen)) {
      client_flush(c);
      if (g_last_json_len > 0) ws_send_frame(c, 1, g_last_json, g_last_json_len);
    }
    return;
  }

  if (strcmp(method, "GET") == 0 && strcmp(target, "/health") == 0) {
    char body[128];
    int blen;
    if (g_last_sampled_at > 0) {
      blen = snprintf(body, sizeof(body), "{\"ok\":true,\"sampledAt\":%lld}", (long long)g_last_sampled_at);
    } else {
      blen = snprintf(body, sizeof(body), "{\"ok\":true,\"sampledAt\":null}");
    }
    send_http_json(c, 200, "OK", body, (size_t)blen);
    return;
  }

  if (strcmp(method, "GET") == 0 && strcmp(target, "/accounts") == 0) {
    if (has_origin) {
      const char *err = "{\"error\":\"origin not allowed\"}";
      send_http_json(c, 403, "Forbidden", err, strlen(err));
      return;
    }
    char vendors[256] = {0};
    if (query) {
      const char *v = strstr(query, "vendors=");
      if (v) {
        v += 8;
        size_t j = 0;
        while (*v && *v != '&' && j + 1 < sizeof(vendors)) {
          if (*v == '%' && v[1] == '2' && (v[2] == 'C' || v[2] == 'c')) {
            vendors[j++] = ',';
            v += 3;
          } else {
            vendors[j++] = *v++;
          }
        }
        vendors[j] = '\0';
      }
    }
    char *body = NULL;
    size_t blen = 0;
    int status = run_accounts_collector(vendors, &body, &blen);
    if (status == 200 && body) {
      send_http_json(c, 200, "OK", body, blen);
      free(body);
    } else if (status == 501) {
      const char *err = "{\"error\":\"collector unavailable\"}";
      send_http_json(c, 501, "Not Implemented", err, strlen(err));
    } else {
      const char *err = "{\"error\":\"accounts failed\"}";
      send_http_json(c, 500, "Internal Server Error", err, strlen(err));
    }
    return;
  }

  send_http_json(c, 404, "Not Found", "", 0);
}

static void handle_ws(client_t *c) {
  for (;;) {
    if (c->rlen < 2) return;
    uint8_t opcode = c->rbuf[0] & 0x0f;
    bool masked = (c->rbuf[1] & 0x80) != 0;
    uint64_t plen = c->rbuf[1] & 0x7f;
    size_t off = 2;
    if (plen == 126) {
      if (c->rlen < 4) return;
      plen = ((uint64_t)c->rbuf[2] << 8) | c->rbuf[3];
      off = 4;
    } else if (plen == 127) {
      if (c->rlen < 10) return;
      plen = 0;
      for (int i = 0; i < 8; i++) plen = (plen << 8) | c->rbuf[2 + i];
      off = 10;
    }
    if (plen > 4096) { client_close(c); return; }
    size_t mask_off = off;
    if (masked) off += 4;
    if (c->rlen < off + (size_t)plen) return;

    uint8_t payload[4096];
    if (plen > 0) {
      memcpy(payload, c->rbuf + off, (size_t)plen);
      if (masked) {
        for (size_t i = 0; i < (size_t)plen; i++) payload[i] ^= c->rbuf[mask_off + (i & 3)];
      }
    }
    size_t consumed = off + (size_t)plen;
    size_t rem = c->rlen - consumed;
    if (rem > 0) memmove(c->rbuf, c->rbuf + consumed, rem);
    c->rlen = rem;

    if (opcode == 8) {
      ws_send_frame(c, 8, "", 0);
      client_close(c);
      return;
    } else if (opcode == 9) {
      ws_send_frame(c, 10, payload, (size_t)plen);
    }
  }
}

static void broadcast_snapshot(void) {
  if (g_last_json_len == 0) return;
  for (int i = 0; i < MAX_CLIENTS; i++) {
    if (g_clients[i].fd != INVALID_SOCK && g_clients[i].state == ST_WS) {
      ws_send_frame(&g_clients[i], 1, g_last_json, g_last_json_len);
    }
  }
}

int main(int argc, char **argv) {
  (void)argc;
  init_exe_dir(argv[0]);

#if defined(_WIN32)
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    fprintf(stderr, "sysmon-daemon failed: WSAStartup error\n");
    return 1;
  }
  SetConsoleCtrlHandler(win_ctrl_handler, TRUE);
#else
  signal(SIGPIPE, SIG_IGN);
  signal(SIGTERM, unix_sig_handler);
  signal(SIGINT, unix_sig_handler);
#  if defined(__linux__)
  read_linux_distro(g_distro, sizeof(g_distro));
#  endif
#endif

  int port = DEFAULT_PORT;
  const char *env_port = getenv("SYSMON_DAEMON_PORT");
  if (env_port && *env_port) {
    int p = atoi(env_port);
    if (p > 0 && p <= 65535) port = p;
  }

  int interval_ms = DEFAULT_INTERVAL_MS;
  const char *env_iv = getenv("SYSMON_DAEMON_INTERVAL");
  if (env_iv && *env_iv) {
    int iv = atoi(env_iv);
    if (iv >= MIN_INTERVAL_MS && iv <= 60000) interval_ms = iv;
  }

  for (int i = 0; i < MAX_CLIENTS; i++) g_clients[i].fd = INVALID_SOCK;

  sock_t listen_fd = socket(AF_INET, SOCK_STREAM, 0);
  if (listen_fd == INVALID_SOCK) {
    fprintf(stderr, "sysmon-daemon failed: socket()\n");
    return 1;
  }
  int reuse = 1;
  setsockopt(listen_fd, SOL_SOCKET, SO_REUSEADDR, (const char *)&reuse, sizeof(reuse));
  set_nonblock(listen_fd);

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK); /* Loopback only, always */
  addr.sin_port = htons((uint16_t)port);

  if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    fprintf(stderr, "sysmon-daemon failed: bind 127.0.0.1:%d\n", port);
    close_sock(listen_fd);
    return 1;
  }
  if (listen(listen_fd, 16) != 0) {
    fprintf(stderr, "sysmon-daemon failed: listen()\n");
    close_sock(listen_fd);
    return 1;
  }

  fprintf(stdout, "sysmon-daemon listening on 127.0.0.1:%d (loopback only)\n", port);
  fflush(stdout);

  /* Prime initial sample immediately */
  sample_all();
  uint64_t next_sample = now_mono_ms() + (uint64_t)interval_ms;

#if defined(_WIN32)
  /* Trim initial startup working set pages once initialized */
  SetProcessWorkingSetSizeEx(GetCurrentProcess(), (SIZE_T)-1, (SIZE_T)-1, 0);
#endif

  while (!g_stop) {
    uint64_t now = now_mono_ms();
    int timeout = (now >= next_sample) ? 0 : (int)(next_sample - now);
    if (timeout > interval_ms) timeout = interval_ms;

    struct pollfd pfds[1 + MAX_CLIENTS];
    int pmap[1 + MAX_CLIENTS];
    int nfds = 0;

    pfds[nfds].fd = listen_fd;
    pfds[nfds].events = POLLIN;
    pfds[nfds].revents = 0;
    pmap[nfds] = -1;
    nfds++;

    for (int i = 0; i < MAX_CLIENTS; i++) {
      if (g_clients[i].fd == INVALID_SOCK) continue;
      pfds[nfds].fd = g_clients[i].fd;
      pfds[nfds].events = POLLIN | (g_clients[i].woff < g_clients[i].wlen ? POLLOUT : 0);
      pfds[nfds].revents = 0;
      pmap[nfds] = i;
      nfds++;
    }

    int ready = poll_fds(pfds, (unsigned)nfds, timeout);
    if (ready > 0) {
      if (pfds[0].revents & POLLIN) {
        for (;;) {
          sock_t cfd = accept(listen_fd, NULL, NULL);
          if (cfd == INVALID_SOCK) break;
          set_nonblock(cfd);
          int slot = -1;
          for (int i = 0; i < MAX_CLIENTS; i++) {
            if (g_clients[i].fd == INVALID_SOCK) { slot = i; break; }
          }
          if (slot < 0) {
            close_sock(cfd);
          } else {
            g_clients[slot].fd = cfd;
            g_clients[slot].state = ST_HTTP;
            g_clients[slot].rlen = 0;
            g_clients[slot].wlen = 0;
            g_clients[slot].woff = 0;
          }
        }
      }
      for (int k = 1; k < nfds; k++) {
        int idx = pmap[k];
        client_t *c = &g_clients[idx];
        if (c->fd == INVALID_SOCK) continue;
        if (pfds[k].revents & (POLLERR | POLLHUP | POLLNVAL)) {
          client_close(c);
          continue;
        }
        if (pfds[k].revents & POLLOUT) {
          client_flush(c);
          if (c->fd == INVALID_SOCK) continue;
        }
        if (pfds[k].revents & POLLIN) {
          int n = (int)recv(c->fd, (char *)(c->rbuf + c->rlen), (int)(sizeof(c->rbuf) - c->rlen), 0);
          if (n <= 0) {
            client_close(c);
            continue;
          }
          c->rlen += (size_t)n;
          if (c->state == ST_HTTP) handle_http(c);
          if (c->fd != INVALID_SOCK && c->state == ST_WS) handle_ws(c);
        }
      }
    }

    now = now_mono_ms();
    if (now >= next_sample) {
      sample_all();
      broadcast_snapshot();
      next_sample = now + (uint64_t)interval_ms;
    }
  }

  for (int i = 0; i < MAX_CLIENTS; i++) client_close(&g_clients[i]);
  close_sock(listen_fd);
#if defined(_WIN32)
  if (g_pdh_query) PdhCloseQuery(g_pdh_query);
  WSACleanup();
#endif
  return 0;
}
