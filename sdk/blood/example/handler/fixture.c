// What the SDK kit asks of a fixture and Blood has no words for. An application needs neither.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// Blood has no module initializers, so the activity module's `init` marker is a constructor.
// Without the setting it lands in the working directory, where the kit looks for misplaced ones.
__attribute__((constructor)) static void activities_init(void) {
    const char *mode = getenv("WHARFIE_NATIVE_MODE");
    if (!mode || strcmp(mode, "activity")) return;
    const char *witness = getenv("WHARFIE_SETTING_WITNESS");
    int dir = open(witness ? witness : ".", O_DIRECTORY | O_CLOEXEC);
    int fd = openat(dir, "init", O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    if (fd < 0 || dprintf(fd, "{\"pid\":%d}\n", (int)getpid()) < 0 || fsync(fd)) _exit(1);
    close(fd);
    close(dir);
}

// A live process in the activity's group, for the host to clean up.
int example_helper(void) {
    pid_t pid = fork();
    while (pid == 0) pause();
    return pid;
}
