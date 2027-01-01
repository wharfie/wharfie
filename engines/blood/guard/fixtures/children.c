// A single-threaded pressure fixture. No runtime threads or second exec:
// every fork is a distinct helper in the original activity group.
#include <stdint.h>
#include <unistd.h>

int main(void) {
    uint8_t frame[4096];
    ssize_t n = read(0, frame, sizeof(frame));
    if (n < 5 || frame[0] || frame[1] || frame[2] * 256 + frame[3] != n - 4) return 2;
    for (int i = 0; i < 129; i++) {
        pid_t pid = fork();
        if (pid == -1) return 3;
        if (pid == 0) {
            for (;;) pause();  // retain stdout until direct shutdown
        }
    }
    return 0;
}
