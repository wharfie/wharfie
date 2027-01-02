// Linux glibc x64 ABI: raw argv/envp, slices, varargs, structs and errno.
// No role, path, environment key, signal choice, deadline or retry here.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// glibc supplies these to .init_array before main. Keep the kernel strings
// intact, including empty and non-text arguments. The caller is single-use.
static char **args, **env;
static size_t nargs, nenv;
__attribute__((constructor))
static void remember(int argc, char **argv, char **envp) {
    args = argv + 1;
    nargs = argc > 0 ? (size_t)argc - 1 : 0;
    env = envp;
    while (env[nenv]) ++nenv;
}

size_t wf_roles_argc(void) { return nargs; }
const char *wf_roles_arg(size_t i) { return i < nargs ? args[i] : NULL; }
int wf_roles_equal(size_t i, const char *s, size_t n) {
    return i < nargs && strlen(args[i]) == n && !memcmp(args[i], s, n);
}
size_t wf_roles_envc(void) { return nenv; }
int wf_roles_prefix(size_t i, const char *s) {
    return i < nenv && !strncmp(env[i], s, strlen(s));
}

static char *terminated(char *dst, const char *data, size_t len) {
    if (len >= PATH_MAX || (len && memchr(data, 0, len))) return NULL;
    if (len) memcpy(dst, data, len);
    dst[len] = 0;
    return dst;
}

int wf_roles_exec(int fd, const char *name, size_t len, size_t first,
                  char *entry, const unsigned char *keep, size_t count, int flags) {
    char path[PATH_MAX];
    if (first > nargs || count > nenv || !terminated(path, name, len)) return -1;
    size_t n = nargs - first;
    char **argv = calloc(n + count + 4, sizeof(char *));
    if (!argv) return -1;
    argv[0] = path;
    for (size_t i = 0; i < n; ++i) argv[i + 1] = args[first + i];
    char **envp = argv + n + 2;
    envp[0] = entry;
    for (size_t i = 0, j = 1; i < count; ++i)
        if (keep[i]) envp[j++] = env[i];
    int rc = execveat(fd, "", argv, envp, flags);
    free(argv);
    return rc;
}

int wf_roles_fcntl(int fd, int op, int arg) { return fcntl(fd, op, arg); }
int wf_roles_pipe(int *reader, int *writer, int flags) {
    int ends[2];
    if (pipe2(ends, flags) < 0) return -errno;
    *reader = ends[0];
    *writer = ends[1];
    return 0;
}
int64_t wf_roles_read(int fd, unsigned char *dst, size_t len, size_t offset) {
    if (offset >= len) return -EINVAL;
    ssize_t n = read(fd, dst + offset, len - offset);
    return n < 0 ? -errno : n;
}
int64_t wf_roles_write(int fd, const unsigned char *data, size_t len) {
    ssize_t n = write(fd, data, len);
    return n < 0 ? -errno : n;
}
int wf_roles_default(int sig) { return signal(sig, SIG_DFL) == SIG_ERR ? -errno : 0; }
int wf_roles_subreaper(int on) {
    return prctl(PR_SET_CHILD_SUBREAPER, (unsigned long)on, 0UL, 0UL, 0UL);
}
int wf_roles_wait(int pid, int *status, int options) {
    int rc = waitpid(pid, status, options);
    return rc < 0 ? -errno : rc;
}
int wf_roles_waitid(int pid, int options) {
    siginfo_t info = {0};
    return waitid(P_PID, pid, &info, options) < 0 ? -errno : info.si_pid;
}
int wf_roles_signal(int pid, int sig) { return kill(pid, sig) < 0 ? -errno : 0; }
int64_t wf_roles_ns(int clock) {
    struct timespec t;
    if (clock_gettime(clock, &t)) return -errno;
    return (int64_t)t.tv_sec * 1000000000 + t.tv_nsec;
}
int64_t wf_roles_random(unsigned char *data, size_t len) { return getrandom(data, len, 0); }

int wf_roles_mkdir(int dir, const char *data, size_t len, unsigned mode) {
    char path[PATH_MAX];
    return terminated(path, data, len) ? mkdirat(dir, path, mode) : -1;
}
int wf_roles_open(int dir, const char *data, size_t len, int flags) {
    char path[PATH_MAX];
    return terminated(path, data, len) ? openat(dir, path, flags) : -1;
}
int wf_roles_unlink(int dir, const char *data, size_t len, int flags) {
    char path[PATH_MAX];
    return terminated(path, data, len) ? unlinkat(dir, path, flags) : -1;
}
int wf_roles_stat(int dir, const char *data, size_t len, int flags,
                  uint64_t *dev, uint64_t *ino) {
    char path[PATH_MAX];
    struct stat s;
    if (!terminated(path, data, len) || fstatat(dir, path, &s, flags)) return -1;
    *dev = s.st_dev;
    *ino = s.st_ino;
    return 0;
}
int64_t wf_roles_next(DIR *dir, unsigned char *dst, size_t len) {
    errno = 0;
    struct dirent *entry = readdir(dir);
    if (!entry) return -errno;
    size_t n = strlen(entry->d_name);
    if (!n || n > len) return -ENAMETOOLONG;
    memcpy(dst, entry->d_name, n);
    return n;
}
