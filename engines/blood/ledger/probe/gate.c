#define _GNU_SOURCE
#include "../lib/sqlite3.h"
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <unistd.h>

int wf_probe_wait(int fd, int ms) {
    struct pollfd p = {.fd = fd, .events = POLLIN};
    return poll(&p, 1, ms);
}

// Test process only. Forward to the installed Unix VFS syscall first.
// Expose only the fd, offset and counts, never the buffer or another DB fd.
// The external driver decides which successful call to stop at.
static int channel = -1;
static ssize_t (*original_write)(int, const void *, size_t);
static ssize_t (*original_pwrite)(int, const void *, size_t, off_t);
static ssize_t (*original_pwrite64)(int, const void *, size_t, off64_t);

static ssize_t observed(int fd, off_t offset, size_t count, ssize_t rc) {
    if (channel >= 0 && rc > 0) {
        int saved = errno;
        int64_t fields[] = {fd, offset, (int64_t)count, rc};
        char command;
        if (write(channel, fields, sizeof fields) != sizeof fields ||
            wf_probe_wait(STDIN_FILENO, 10000) != 1 ||
            read(STDIN_FILENO, &command, 1) != 1) _exit(98);
        if (command == 'G') channel = -1;
        else if (command != 'N') _exit(98);
        errno = saved;
    }
    return rc;
}

static ssize_t on_write(int fd, const void *p, size_t n) {
    ssize_t rc = original_write(fd, p, n);
    off_t offset = rc > 0 && channel >= 0 ? lseek(fd, 0, SEEK_CUR) - rc : -1;
    return observed(fd, offset, n, rc);
}

static ssize_t on_pwrite(int fd, const void *p, size_t n, off_t offset) {
    return observed(fd, offset, n, original_pwrite(fd, p, n, offset));
}

static ssize_t on_pwrite64(int fd, const void *p, size_t n, off64_t offset) {
    return observed(fd, offset, n, original_pwrite64(fd, p, n, offset));
}

int wf_probe_writes(int fd) {
    sqlite3_vfs *v = sqlite3_vfs_find(NULL);
    if (fd < 3 || !v || v->iVersion < 3 || !v->xGetSystemCall || !v->xSetSystemCall) return -1;
    original_write = (void *)v->xGetSystemCall(v, "write");
    original_pwrite = (void *)v->xGetSystemCall(v, "pwrite");
    original_pwrite64 = (void *)v->xGetSystemCall(v, "pwrite64");
    if (!original_write && !original_pwrite && !original_pwrite64) return -1;
    if (original_write && v->xSetSystemCall(v, "write", (sqlite3_syscall_ptr)on_write)) return -1;
    if (original_pwrite && v->xSetSystemCall(v, "pwrite", (sqlite3_syscall_ptr)on_pwrite)) return -1;
    if (original_pwrite64 && v->xSetSystemCall(v, "pwrite64", (sqlite3_syscall_ptr)on_pwrite64)) return -1;
    channel = fd;
    return 0;
}
