// Linux x64 test process only. Run the negative calls on a real second
// pthread without exporting Blood handles or substituting a TLS check.
// Park the owner on a separate stack until the borrower has exited. Only
// one thread executes Blood at a time; the process runs this cut once.
#define _GNU_SOURCE
#include <pthread.h>
#include <ucontext.h>
#include <unistd.h>

static ucontext_t park, enter, leave, worker;
static unsigned char parking_stack[128 * 1024];
static pid_t owner, borrower;

static void *borrow(void *unused) {
    borrower = gettid();
    if (borrower == owner || swapcontext(&worker, &enter)) _exit(81);
    return NULL;
}

static void join_borrower(void) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, borrow, NULL) || pthread_join(thread, NULL)) _exit(82);
    setcontext(&leave);
    _exit(83);
}

int wf_probe_thread(int start) {
    if (start) {
        owner = gettid();
        if (borrower || owner != getpid() || getcontext(&park)) _exit(84);
        park.uc_stack.ss_sp = parking_stack;
        park.uc_stack.ss_size = sizeof parking_stack;
        park.uc_stack.ss_flags = 0;
        park.uc_link = NULL;
        makecontext(&park, join_borrower, 0);
        if (swapcontext(&enter, &park) || gettid() != borrower) _exit(85);
    } else {
        if (gettid() != borrower || swapcontext(&leave, &worker) || gettid() != owner) _exit(86);
    }
    return 0;
}
