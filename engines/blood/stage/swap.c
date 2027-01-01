// Hosted test only. Forward the real fstat unchanged, but exchange the
// selected name with a prepared FIFO before returning the O_PATH metadata.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

int fstat(int fd, struct stat *info) {
    static int swapped;
    int rc = syscall(SYS_fstat, fd, info);
    if (rc != 0 || swapped || !S_ISREG(info->st_mode)) return rc;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) _exit(101);
    if (!(flags & O_PATH)) return rc;

    const char *target = getenv("SWAP_TARGET");
    const char *fifo = getenv("SWAP_FIFO");
    struct stat before;
    if (!target || !fifo || fstatat(AT_FDCWD, target, &before, AT_SYMLINK_NOFOLLOW)) _exit(102);
    if (info->st_dev == before.st_dev && info->st_ino == before.st_ino) {
        if (renameat2(AT_FDCWD, target, AT_FDCWD, fifo, RENAME_EXCHANGE)) _exit(103);
        swapped = 1;
    }
    return rc;
}
