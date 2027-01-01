// Hosted stage tests only. The driver arms one inode with a link outside
// the stage, either before load or while the consumer waits at ready.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

ssize_t read(int fd, void *buf, size_t size) {
    static int exchanged;
    ssize_t n = syscall(SYS_read, fd, buf, size);
    if (n <= 0 || fd < 3 || exchanged) return n;

    int saved = errno;
    struct stat armed, current;
    if (stat(getenv("READ_ARM"), &armed)) {
        if (errno != ENOENT) _exit(111);
        errno = saved;
        return n;
    }
    if (fstat(fd, &current)) _exit(112);
    if (current.st_dev != armed.st_dev || current.st_ino != armed.st_ino) return n;

    const char *prior = getenv("READ_EXCHANGE");
    if (prior) {
        // The previous file already passed its EOF and stamp checks.
        if (renameat2(AT_FDCWD, prior, AT_FDCWD, getenv("READ_SPARE"), RENAME_EXCHANGE))
            _exit(113);
        exchanged = 1;
    } else {
        // Mirror exactly what the consumer receives into a private test fd.
        // No staged file or stat result changes, including the running ELF.
        if (getenv("READ_FLIP") && lseek(fd, 0, SEEK_CUR) == current.st_size)
            ((unsigned char *)buf)[n - 1] ^= 3;
        if (write(atoi(getenv("READ_COPY")), buf, n) != n) _exit(114);
    }
    errno = saved;
    return n;
}
