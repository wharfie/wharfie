// Linux x64. Adapt openat2, struct stat, C strings and Blood's bounded
// mutable slices. The Blood caller owns all descriptors and read loops.
#define _GNU_SOURCE
#include <fcntl.h>
#include <limits.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

const char *wf_stage_env(const char *name) { return getenv(name); }
uint32_t wf_stage_uid(void) { return geteuid(); }
int wf_stage_close(int fd) { return close(fd); }

int wf_stage_dir(const char *data, size_t len) {
    char path[PATH_MAX];
    if (!len || len >= sizeof(path) || memchr(data, 0, len)) return -1;
    memcpy(path, data, len);
    path[len] = 0;
    const struct open_how how = {
        .flags = O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
        .resolve = RESOLVE_NO_SYMLINKS,
    };
    return syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof(how));
}

int wf_stage_lookup(int dir, const char *leaf) {
    return openat(dir, leaf, O_PATH | O_NOFOLLOW | O_CLOEXEC);
}

int wf_stage_open(int reference, const char *fd_dir) {
    // Follow only the kernel's fd link. Never resolve the stage name again
    // for data, including when the reference no longer has a directory entry.
    char path[PATH_MAX];
    int n = snprintf(path, sizeof(path), "%s/%d", fd_dir, reference);
    if (reference < 0 || n < 0 || (size_t)n >= sizeof(path)) return -1;
    return open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY);
}

int wf_stage_self(void) { return open("/proc/self/exe", O_PATH | O_CLOEXEC); }

int wf_stage_stat(int fd, uint64_t *dev, uint64_t *ino, uint64_t *size,
                  uint32_t *mode, uint32_t *uid, uint64_t *links,
                  int64_t *seconds, int64_t *nanos) {
    struct stat s;
    if (fstat(fd, &s) != 0 || s.st_size < 0) return -1;
    *dev = s.st_dev;
    *ino = s.st_ino;
    *size = s.st_size;
    *mode = s.st_mode;
    *uid = s.st_uid;
    *links = s.st_nlink;
    *seconds = s.st_ctim.tv_sec;
    *nanos = s.st_ctim.tv_nsec;
    return 0;
}

int64_t wf_stage_read(int fd, unsigned char *dst, size_t len, uint64_t offset) {
    if (offset >= len) return -1;
    return read(fd, dst + offset, len - offset);
}
