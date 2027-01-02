// Separate additional test executable. The locked Go witness owns all M1
// cases. These controls deliberately violate its role and cleanup guarantees.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <fcntl.h>
#include <libgen.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void send_bytes(const void *data, size_t len) {
    const char *p = data;
    while (len) {
        ssize_t n = write(1, p, len);
        if (n <= 0) _exit(31);
        p += n;
        len -= n;
    }
}

static void stay(void) {
    signal(SIGTERM, SIG_IGN);
    for (;;) pause();
}

static void helper(void) {
    int ack[2];
    if (pipe(ack)) _exit(32);
    pid_t p = fork();
    if (p < 0) _exit(33);
    if (!p) {
        close(ack[0]);
        close(1);
        signal(SIGTERM, SIG_IGN);
        if (write(ack[1], "!", 1) != 1) _exit(34);
        stay();
    }
    close(ack[1]);
    char b;
    if (read(ack[0], &b, 1) != 1 || b != '!') _exit(35);
}

int main(int argc, char **argv) {
    const char *mode = getenv("WHARFIE_NATIVE_MODE");
    if (mode && !strcmp(mode, "cli")) {
        if (argc == 2 && !strcmp(argv[1], "signal")) raise(SIGTERM);
        if (argc == 3 && !strcmp(argv[2], "private-operand-sentinel")) {
            dprintf(1, "%s\n", argv[2]);
            dprintf(2, "%s\n", argv[0]);
            stay();
        }
        if (argc == 3 && !strcmp(argv[1], "\xff") && !*argv[2] &&
            !strcmp(getenv("RAW"), "\xfe") && !getenv("WHARFIE_SETTING_RAW")) return 17;
        return 36;
    }
    // Echo the first of two arguments too. Only the engine can refuse that.
    if (!mode || strcmp(mode, "mapper") || argc < 2 || argc > 3) return 37;
    const char *p = argv[1];
#define IS(k) (!strcmp(p, "/" k))
    dprintf(2, "private-application-diagnostic\n");
    // Deliberately violate the no-lookup rule at both accepted lengths.
    // Both syscalls fail; the external observer must still catch each one.
    struct stat info;
    if (strlen(p) == 4095 && !stat(p, &info)) return 40;
    if (strlen(p) == 4096 && open(p, O_RDONLY) >= 0) return 41;
    if (IS("before-limit")) usleep(4700000);
    if (IS("after-limit")) {
        // A valid response just after expiry, even if both readers paused.
        signal(SIGTERM, SIG_IGN);
        usleep(5040000);
    }
    if (IS("zero")) send_bytes("\0\0\0\0", 4);
    else if (IS("oversize")) send_bytes("\0\x10\0\1", 4);
    else if (IS("short-header")) send_bytes("\0\0", 2);
    else if (IS("short-body")) send_bytes("\0\0\0\2{", 5);
    else if (IS("oversize-live")) {
        send_bytes("\0\x10\0\1", 4);
        stay();
    } else if (IS("invalid-live")) {
        send_bytes("\0\0\0\1{", 5);
        stay();
    } else if (IS("stall")) {
        send_bytes("\0", 1);
        usleep(600000);
        send_bytes("\0\0\x20{", 4);
        stay();
    } else {
        if (IS("cleanup")) {
            if (mkdir("nested", 0700) || symlink(dirname(argv[0]), "nested/stage") ||
                symlink("missing", "dangling") || mkfifo("fifo", 0600) ||
                close(open("nested/\xff", O_CREAT | O_EXCL | O_WRONLY, 0600))) return 38;
        }
        if (IS("helper")) helper();
        char body[8192];
        const char *pattern = "{\"input\":{\"path\":\"%s\"},\"processVersion\":1}";
        if (IS("version")) pattern = "{\"input\":{\"path\":\"%s\"},\"processVersion\":true}";
        if (IS("wrong")) pattern = "{\"input\":{\"path\":\"%s\"},\"processVersion\":2}";
        if (IS("unversioned")) pattern = "{\"input\":{\"path\":\"%s\"}}";
        if (IS("duplicate")) pattern = "{\"input\":{\"path\":\"%s\",\"p\\u0061th\":\"/duplicate\"},\"processVersion\":1}";
        if (IS("extra")) pattern = "{\"input\":{\"path\":\"%s\"},\"x\":0,\"processVersion\":1}";
        if (IS("nested")) pattern = "{\"input\":{\"path\":\"%s\",\"x\":0},\"processVersion\":1}";
        if (IS("invalid")) pattern = "{\"input\":{\"path\":\"%s\xff\"},\"processVersion\":1}";
        if (IS("nul")) pattern = "{\"input\":{\"path\":\"%s\\u0000\"},\"processVersion\":1}";
        if (IS("changed")) p = "/different";
        int n = snprintf(body, sizeof(body), pattern, p);
        if (n <= 0 || (size_t)n >= sizeof(body)) return 39;
        unsigned length = IS("split-max") ? 1048576 : (unsigned)n;
        uint32_t prefix = htonl(length);
        if (IS("split-max")) {
            send_bytes(&prefix, 1);
            usleep(30000);
            send_bytes((char *)&prefix + 1, 3);
            send_bytes(body, 1);
            usleep(30000);
            char *spaces = malloc(length - n);
            if (!spaces) return 40;
            memset(spaces, ' ', length - n);
            send_bytes(spaces, length - n);
            free(spaces);
            send_bytes(body + 1, n - 1);
        } else {
            send_bytes(&prefix, 4);
            send_bytes(body, n);
        }
        if (IS("second")) {
            send_bytes(&prefix, 4);
            send_bytes(body, n);
        }
        if (IS("late")) {
            usleep(60000);
            send_bytes("\0", 1);
        }
        if (IS("trailing-live")) {
            send_bytes("!", 1);
            stay();
        }
        if (IS("closed-hang")) {
            close(1);
            stay();
        }
        if (IS("signalled")) raise(SIGTERM);
    }
    return 0;
}
