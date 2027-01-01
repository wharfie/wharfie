// Linux x64 ABI adapters only. Paths from slices include their final NUL.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

int wf_dir_open(int dir, const char *path, size_t n, int flags, int mode, int resolve) {
    struct open_how how = {.flags = flags, .mode = mode, .resolve = resolve};
    if (!n || memchr(path, 0, n) != path + n - 1) return -EINVAL;
    int fd = syscall(SYS_openat2, dir, path, &how, sizeof how);
    return fd < 0 ? -errno : fd;
}

int wf_dir_stat(int dir, const char *path, int flags, uint64_t *dev, uint64_t *ino,
                uint32_t *mode, uint32_t *uid, uint64_t *links) {
    struct stat st;
    if (fstatat(dir, path, &st, flags)) return -errno;
    *dev = st.st_dev;
    *ino = st.st_ino;
    *mode = st.st_mode;
    *uid = st.st_uid;
    *links = st.st_nlink;
    return 0;
}

const char *wf_dir_next(DIR *stream, int *error) {
    errno = 0;
    struct dirent *item = readdir(stream);
    *error = errno;
    return item ? item->d_name : NULL;
}

int wf_dir_link(int from, const char *src, size_t n, int to, const char *dst, int flags) {
    if (!n || memchr(src, 0, n) != src + n - 1) return -EINVAL;
    return linkat(from, src, to, dst, flags);
}

ssize_t wf_dir_write(int fd, const void *data, size_t n) {
    ssize_t written = write(fd, data, n);
    return written < 0 ? -errno : written;
}

ssize_t wf_dir_pread(int fd, unsigned char *dst, size_t size, uint64_t used, int64_t offset) {
    if (used >= size) return -EINVAL;
    ssize_t n = pread(fd, dst + used, size - used, offset);
    return n < 0 ? -errno : n;
}

ssize_t wf_dir_random(void *dst, size_t n) {
    return getrandom(dst, n, 0);
}
