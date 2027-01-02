// Linux glibc x64 ABI: errno, variadics, arrays and native structures.
// Blood owns descriptor lifetimes, names, flags, loops, clocks and signals.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <time.h>
#include <unistd.h>

static int cstr(const char *s, size_t n) {
    return n && memchr(s, 0, n) == s + n - 1;
}

int wf_guard_open(int dir, const char *s, size_t n, int flags, unsigned mode) {
    if (!cstr(s, n)) return -EINVAL;
    int fd = openat(dir, s, flags, mode);
    return fd < 0 ? -errno : fd;
}

// The kernel refuses any mount on the name, including a bind mount of the
// same filesystem, where st_dev cannot tell. No fallback without openat2.
int wf_guard_entry(int dir, const char *s, size_t n, int flags) {
    if (!cstr(s, n)) return -EINVAL;
    const struct open_how how = {.flags = flags, .resolve = RESOLVE_NO_XDEV};
    int fd = syscall(SYS_openat2, dir, s, &how, sizeof(how));
    return fd < 0 ? -errno : fd;
}

int wf_guard_mkdir(int dir, const char *s, size_t n, unsigned mode) {
    return cstr(s, n) ? mkdirat(dir, s, mode) : -EINVAL;
}

int wf_guard_rename(int dir, const char *src, size_t n, const char *dst, size_t m, unsigned flags) {
    if (!cstr(src, n) || !cstr(dst, m)) return -EINVAL;
    return renameat2(dir, src, dir, dst, flags) < 0 ? -errno : 0;
}

int wf_guard_unlink(int dir, const char *s, size_t n, int flags) {
    if (!cstr(s, n)) return -EINVAL;
    return unlinkat(dir, s, flags) < 0 ? -errno : 0;
}

// The exact name with its NUL, or zero at the end of the directory.
ssize_t wf_guard_next(DIR *d, char *s, size_t n) {
    errno = 0;
    struct dirent *item = readdir(d);
    if (!item) return -errno;
    size_t size = strlen(item->d_name) + 1;
    if (size > n) return -ENAMETOOLONG;
    memcpy(s, item->d_name, size);
    return size;
}

// fchmod refuses an O_PATH descriptor. Its procfs link is the same inode.
int wf_guard_chmod_pin(int pin, unsigned mode) {
    char path[32];
    snprintf(path, sizeof(path), "/proc/self/fd/%d", pin);
    return chmod(path, mode) < 0 ? -errno : 0;
}

ssize_t wf_guard_random(void *dst, size_t n) { return getrandom(dst, n, 0); }
int wf_guard_fcntl(int fd, int op, int arg) { return fcntl(fd, op, arg); }

int wf_guard_pipe(int *r, int *w, int flags) {
    int pair[2];
    if (pipe2(pair, flags) < 0) return -errno;
    *r = pair[0];
    *w = pair[1];
    return 0;
}

ssize_t wf_guard_read(int fd, void *s, size_t n) {
    ssize_t rc = read(fd, s, n);
    return rc < 0 ? -errno : rc;
}

ssize_t wf_guard_write(int fd, const void *s, size_t n) {
    ssize_t rc = write(fd, s, n);
    return rc < 0 ? -errno : rc;
}

ssize_t wf_guard_link(const char *path, char *s, size_t n) {
    return readlink(path, s, n);
}

int wf_guard_attach(int fd, const char *name, const void *s, size_t n, int flags) {
    return fsetxattr(fd, name, s, n, flags);
}

ssize_t wf_guard_attr(int fd, const char *name, void *s, size_t n) {
    return fgetxattr(fd, name, s, n);
}

int64_t wf_guard_now(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) < 0) return -errno;
    return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

// The raw call also reaches the two signals that glibc keeps for itself.
int wf_guard_disposition(int sig, int ignore) {
    const struct {
        void (*handler)(int);
        unsigned long flags, restorer, mask;
    } action = {.handler = ignore ? SIG_IGN : SIG_DFL};
    return syscall(SYS_rt_sigaction, sig, &action, NULL, sizeof(action.mask)) < 0 ? -errno : 0;
}

int wf_guard_unblock(void) {
    sigset_t mask;
    sigemptyset(&mask);
    return sigprocmask(SIG_SETMASK, &mask, NULL);
}

int wf_guard_subreaper(int on) {
    return prctl(PR_SET_CHILD_SUBREAPER, (unsigned long)on, 0UL, 0UL, 0UL);
}

int wf_guard_signal(int pid, int sig) { return kill(pid, sig) < 0 ? -errno : 0; }

int wf_guard_wait(int pid, int *status, int options) {
    int rc = waitpid(pid, status, options);
    if (rc > 0 && !WIFEXITED(*status) && !WIFSIGNALED(*status)) return 0;
    return rc < 0 ? -errno : rc;
}

int wf_guard_waitid(int pid, int options) {
    siginfo_t info = {0};
    return waitid(P_PID, pid, &info, options) < 0 ? -errno : info.si_pid;
}

const char *wf_guard_argv0(void) { return program_invocation_name; }

int wf_guard_exec(const char *path, const char *role) {
    char *const args[] = {(char *)role, NULL};
    char *const env[] = {NULL};
    return execve(path, args, env);
}

int wf_guard_image(int fd, char *name, size_t n, char *mode, size_t m,
                   char *setting, size_t k, int flags) {
    if (!cstr(name, n) || !cstr(mode, m) || !cstr(setting, k)) return -EINVAL;
    char *const args[] = {name, NULL};
    char *const env[] = {mode, setting, NULL};
    return execveat(fd, "", args, env, flags);
}
