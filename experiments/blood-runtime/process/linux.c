// Linux x86-64 ABI adapters. No retained buffers, retries or process policy.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

int probe_open(const char *path, int flags, unsigned mode) {
    return open(path, flags, mode);
}

int probe_pipe(int *reader, int *writer, int flags) {
    int fd[2];
    if (pipe2(fd, flags) < 0) return -errno;
    *reader = fd[0];
    *writer = fd[1];
    return 0;
}

int probe_fcntl(int fd, int op, int arg) { return fcntl(fd, op, arg); }

int64_t probe_read(int fd, unsigned char *dst, size_t n) {
    ssize_t rc = read(fd, dst, n);
    return rc < 0 ? -errno : rc;
}

int64_t probe_write(int fd, const unsigned char *src, size_t n) {
    ssize_t rc = write(fd, src, n);
    return rc < 0 ? -errno : rc;
}

int64_t probe_ms(int clock) {
    struct timespec t;
    if (clock_gettime(clock, &t) < 0) return -errno;
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

int probe_ignore(int sig) { return signal(sig, SIG_IGN) == SIG_ERR ? -errno : 0; }
int probe_default_signal(int sig) { return signal(sig, SIG_DFL) == SIG_ERR ? -errno : 0; }
int probe_subreaper(int on) {
    return prctl(PR_SET_CHILD_SUBREAPER, (unsigned long)on, 0UL, 0UL, 0UL);
}

int probe_signal(int pid, int sig) {
    return kill(pid, sig) < 0 ? -errno : 0;
}

int probe_wait(int pid, int *status, int options) {
    int rc = waitpid(pid, status, options);
    return rc < 0 ? -errno : rc;
}

int probe_waitid(int pid, int options) {
    siginfo_t info = {0};
    return waitid(P_PID, pid, &info, options) < 0 ? -errno : info.si_pid;
}

int probe_limit(int resource, uint64_t max) {
    struct rlimit limit = { max, max };
    return setrlimit(resource, &limit);
}

int probe_exec_empty(const char *path) {
    char *const args[] = { (char *)path, NULL };
    char *const env[] = { NULL };
    return execve(path, args, env);
}

int probe_exec(const char *path, const char *flag, const char *script, const char *setting) {
    char *const args[] = { (char *)path, (char *)flag, (char *)script, NULL };
    char *const env[] = { (char *)setting, NULL };
    return execve(path, args, env);
}
