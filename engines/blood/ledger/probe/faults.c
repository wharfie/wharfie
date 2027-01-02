// Test-only linker wrappers for holds.py. Neither the ledger nor the normal
// probe links this file. Report only syscall/SQLite outcomes over a private fd.
#define _GNU_SOURCE
#include "sqlite3.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static int fault(const char *kind) {
    const char *name = getenv("WF_TEST_FAULT");
    return name && !strcmp(name, kind);
}

static void report(char code) {
    int saved = errno;
    const char *pipe = getenv("WF_TEST_PIPE");
    if (!pipe || atoi(pipe) < 3 || write(atoi(pipe), &code, 1) != 1) _exit(90);
    errno = saved;
}

static void pause_at(char code) {
    report(code);
    struct pollfd input = {.fd = 0, .events = POLLIN};
    char command;
    if (poll(&input, 1, 10000) != 1 || read(0, &command, 1) != 1 || command != 'G') _exit(91);
}

// A separate fixture process using the very same SQLite object. Interrupt a
// real DELETE-mode commit after the DB sync and before the journal unlink.
// No ledger operation runs here. In the spill cases the first synced journal
// segment covers only an unrelated page; the identity changes come later.
static int before_delete(const char *path) {
    const char *name = strrchr(path, '/');
    if (!name || strcmp(name, "/blood.sqlite3-journal")) _exit(71);
    pause_at('K');
    _exit(72); // the driver must kill this process
}

int __real_main(int, char **, char **);
int __wrap_main(int argc, char **argv, char **envp) {
    if (!fault("rewrite") && !fault("rewrite-spill") && !fault("rewrite-more") &&
        !fault("rewrite-back") && !fault("spill-only"))
        return __real_main(argc, argv, envp);
    char *path = sqlite3_mprintf("%s/blood.sqlite3", getenv("WHARFIE_DATA_ROOT"));
    sqlite3 *db = NULL;
    sqlite3_vfs *v = sqlite3_vfs_find(NULL);
    if (!path || !v || !v->xSetSystemCall ||
        sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, NULL) ||
        sqlite3_exec(db, "PRAGMA synchronous=FULL; BEGIN IMMEDIATE", NULL, NULL, NULL)) _exit(73);
    if (fault("rewrite-back")) {
        // Spill the binding page, then restore its exact bytes in the next
        // spill. Three synced headers; only the first record equals main.
        if (sqlite3_exec(db, "UPDATE binding SET schema_id='blood.m1.3'", NULL, NULL, NULL) ||
            sqlite3_db_cacheflush(db) ||
            sqlite3_exec(db, "UPDATE binding SET schema_id='blood.m1.2'", NULL, NULL, NULL)) _exit(74);
    }
    if (!fault("rewrite") && sqlite3_exec(db, "UPDATE authority SET state='FROZEN'", NULL, NULL, NULL)) _exit(74);
    if (fault("rewrite-back") && sqlite3_db_cacheflush(db)) _exit(74);
    if (fault("rewrite-spill") || fault("spill-only")) {
        const char *sql = fault("spill-only") ? "UPDATE binding SET schema_id='pending'"
                                             : "UPDATE binding SET schema_id='blood.m1.2'";
        if (sqlite3_db_cacheflush(db) || sqlite3_exec(db, sql, NULL, NULL, NULL)) _exit(74);
    }
    if (fault("spill-only")) {
        pause_at('K'); // synced authority, unsynced suffix, no page 1
        _exit(76);
    }
    if (v->xSetSystemCall(v, "unlink", (sqlite3_syscall_ptr)before_delete)) _exit(75);
    sqlite3_exec(db, "PRAGMA user_version=2; COMMIT", NULL, NULL, NULL);
    _exit(76);
}

// Start takes independent storage slots for preflight, initialize, open.
// Let the driver change the store after mapping and detect a late refusal.
static int scopes;
uint64_t __real_wf_dir_claim(void);
uint64_t __wrap_wf_dir_claim(void) {
    uint64_t key = __real_wf_dir_claim();
    if (key) scopes++;
    if (key && fault("initialize")) {
        if (scopes == 2) pause_at('I');
        if (scopes > 2) report('O');
    }
    return key;
}

// Observe actual lock results and stop after the first real monotonic wait.
// Once resumed, distinguish a new physical proof from a later SQL refusal.
static char denial;
static int resumed;
int __real_wf_db_shared(sqlite3_file *);
int __wrap_wf_db_shared(sqlite3_file *f) {
    int rc = __real_wf_db_shared(f);
    if (resumed) report('S');
    if (rc == SQLITE_BUSY) denial = 'S';
    return rc;
}

int __real_wf_db_reserved(sqlite3_file *, int *);
int __wrap_wf_db_reserved(sqlite3_file *f, int *held) {
    if (fault("journal-deadline") && resumed) report('R'); // the expired read returned success
    static int asked;
    if (fault("rollback-first") && !asked) {
        asked = 1;
        pause_at('W'); // header read while the writer still holds RESERVED
    }
    return __real_wf_db_reserved(f, held);
}

int __real_wf_db_read(sqlite3_file *, void *, size_t, int64_t);
int __wrap_wf_db_read(sqlite3_file *f, void *p, size_t n, int64_t at) {
    int rc = __real_wf_db_read(f, p, n, at);
    if (resumed && !rc && n == 8192 && !at) report('P');
    return rc;
}

int __real_wf_dir_wait(int64_t);
int __wrap_wf_dir_wait(int64_t ms) {
    int rc = __real_wf_dir_wait(ms);
    if (!resumed && (fault("retry") || fault("deadline"))) {
        if (rc || !denial) _exit(77);
        if (fault("deadline")) {
            report(denial);
            raise(SIGSTOP);
        } else pause_at(denial);
        resumed = 1;
    }
    return rc;
}

int __real_wf_dir_open(int, const char *, size_t, int, int, int);
int __wrap_wf_dir_open(int dir, const char *path, size_t n, int flags, int mode, int resolve) {
    if ((fault("main-open") && !strcmp(path, "blood.sqlite3")) ||
        (fault("root-open") && dir == AT_FDCWD)) {
        report('E');
        return -EIO;
    }
    int fd = __real_wf_dir_open(dir, path, n, flags, mode, resolve);
    if (fd >= 0 && (flags & O_TMPFILE) == O_TMPFILE && fault("journal-temp")) pause_at('T');
    return fd;
}

// A commit and the next writer's link can put one name in a stream twice.
// Repeat the actual entry; every lookup of it still reaches the kernel.
const char *__real_wf_dir_next(DIR *, int *);
const char *__wrap_wf_dir_next(DIR *stream, int *error) {
    static const char journal[] = "blood.sqlite3-journal";
    static int again, seen, changed;
    if (changed) report('N'); // the lookup of the repeat must already refuse
    if (again) {
        again--;
        *error = 0;
        if (fault("repeat-changed")) {
            pause_at('C');
            changed = 1;
        }
        return journal;
    }
    const char *name = __real_wf_dir_next(stream, error);
    if ((fault("repeat") || fault("repeat-more") || fault("repeat-changed")) && name && !strcmp(name, journal)) {
        again = fault("repeat-more") ? 4 : 1; // that kind gives five in all
        if (!seen++) report('D');
    }
    return name;
}

// Stop after the raw scope check has returned the directory lock, before
// SQLite resolves the path. Or fail there with every name still intact.
// Report whether SQLite itself refused the name: a later check would too.
sqlite3 *__real_wf_db_open(const char *, size_t, int, int *);
sqlite3 *__wrap_wf_db_open(const char *path, size_t n, int flags, int *rc) {
    static int seen;
    if (strcmp(path, ":memory:") && !seen &&
        (fault("open-path") || fault("open-error") || (fault("initialize-proof") && scopes == 2))) {
        seen = 1;
        pause_at('M');
        if (fault("open-error")) {
            *rc = SQLITE_CANTOPEN;
            return NULL;
        }
        if (fault("open-path")) {
            sqlite3 *db = __real_wf_db_open(path, n, flags, rc);
            report((*rc & 255) == SQLITE_CANTOPEN ? 'C' : 'O');
            return db;
        }
    }
    return __real_wf_db_open(path, n, flags, rc);
}

int __real_wf_dir_link(int, const char *, size_t, int, const char *, int);
int __wrap_wf_dir_link(int from, const char *path, size_t n, int to, const char *name, int flags) {
    int rc = __real_wf_dir_link(from, path, n, to, name, flags);
    if (!rc && fault("journal-link") && !strcmp(name, "blood.sqlite3-journal")) pause_at('P');
    return rc;
}

ssize_t __real_pread(int, void *, size_t, off_t);
ssize_t __wrap_pread(int fd, void *dst, size_t n, off_t at) {
    // Past the deadline a completed read must fail, and an interrupted one
    // must not start again. Neither may rely on the other or on entry.
    int expire = fault("journal-deadline") || fault("journal-retry");
    if (expire && resumed) report('Q');
    else if (expire && n == 28 && !at) {
        ssize_t got = __real_pread(fd, dst, n, at);
        if (got != 28 || memcmp(dst, "\xd9\xd5\x05\xf9\x20\xa1\x63\xd7", 8)) _exit(85);
        pause_at('H');
        resumed = 1;
        if (fault("journal-deadline")) return got;
        errno = EINTR;
        return -1;
    }
    static int record, trailer;
    if (fault("reuse-trailer") && n == 8 && !trailer) {
        trailer = 1;
        pause_at('E'); // header, reservation and size taken, last bytes unread
    }
    if (fault("reuse-record") && n == 4104 && !record) {
        record = 1;
        pause_at('C'); // header and reservation checked, first record unread
    }
    if ((fault("short") || fault("short-eof") || fault("short-error")) && at + n == 8192) {
        // Split across both the header and the page boundary. The driver
        // requires each next call to request exactly the remaining span.
        if (at == 0 || at == 19) {
            size_t part = at == 0 ? 19 : 4096;
            ssize_t got = __real_pread(fd, dst, part, at);
            if (got != (ssize_t)part) _exit(80);
            report(at == 0 ? '1' : '2');
            return got;
        }
        if (at != 4115) _exit(81);
        if (fault("short-eof")) {
            report('F');
            return 0;
        }
        if (fault("short-error")) {
            report('E');
            errno = EIO;
            return -1;
        }
        report('3');
    }
    if ((fault("prefix") && n == 8192 && at == 0) ||
        (fault("tail") && n == 1 && at == 86015)) {
        report('E');
        errno = EIO;
        return -1;
    }
    return __real_pread(fd, dst, n, at);
}

// SQLite's own reads, and the ledger's through the same handle. A page the
// disk cannot read: fail SQLite's read of exactly that page, then every read
// that reaches it. Like the kernel, return the bytes before it first.
ssize_t __real_pread64(int, void *, size_t, off_t);
ssize_t __wrap_pread64(int fd, void *dst, size_t n, off_t at) {
    static off_t lost;
    static int again;
    const char *name = getenv("WF_TEST_FAULT");
    if (name && !strncmp(name, "page-", 5)) {
        off_t page = (atoi(name + 5) - 1) * 4096;
        if (page < 4096) _exit(86);
        if (!lost && n == 4096 && at == page) {
            lost = page;
            report('E');
        } else if (lost && at < lost && at + (off_t)n > lost) {
            return __real_pread64(fd, dst, lost - at, at);
        } else if (lost && at == lost && n > 4096 && !again) {
            again = 1;
            report('R');
        }
        if (lost && at == lost) {
            errno = EIO;
            return -1;
        }
    }
    if (fault("reread-slow") && n == 65536 && !at) {
        report('W');
        struct timespec wait = {.tv_sec = 1, .tv_nsec = 600000000};
        if (nanosleep(&wait, NULL)) _exit(87);
    }
    return __real_pread64(fd, dst, n, at);
}

int __real_wf_dir_stat(int, const char *, int, uint64_t *, uint64_t *, uint32_t *, uint32_t *, uint64_t *);
int __wrap_wf_dir_stat(int dir, const char *path, int flags, uint64_t *dev, uint64_t *ino,
                       uint32_t *mode, uint32_t *uid, uint64_t *links) {
    static int captured;
    if (!captured && fault("unlink") && !strcmp(path, "blood.sqlite3-journal")) {
        // Split lookup from getattr. Obtain the real nlink *after* another
        // process commits and removes this entry; never synthesize a stat.
        captured = 1;
        int ref = openat(dir, path, O_PATH | O_NOFOLLOW | O_CLOEXEC);
        if (ref < 0) _exit(92);
        pause_at('J');
        int rc = __real_wf_dir_stat(ref, "", AT_EMPTY_PATH, dev, ino, mode, uid, links);
        if (close(ref) || rc || *links != 0) _exit(93);
        report('Z');
        return rc;
    }
    if (fault("main-stat") && !strcmp(path, "blood.sqlite3")) {
        report('E');
        return -EIO;
    }
    return __real_wf_dir_stat(dir, path, flags, dev, ino, mode, uid, links);
}

static int file_db(sqlite3 *db) {
    const char *file = sqlite3_db_filename(db, "main");
    return file && *file;
}

sqlite3_stmt *__real_wf_db_prepare(sqlite3 *, const char *, size_t, int *);
sqlite3_stmt *__wrap_wf_db_prepare(sqlite3 *db, const char *sql, size_t n, int *rc) {
    if (resumed && file_db(db) && n >= 5 && !memcmp(sql, "BEGIN", 5)) report('B');
    if (n == strlen("PRAGMA integrity_check") && !memcmp(sql, "PRAGMA integrity_check", n) &&
        (fault("prepare-11") || fault("prepare-26") || fault("prepare-10")) && file_db(db)) {
        *rc = fault("prepare-11") ? SQLITE_CORRUPT : fault("prepare-26") ? SQLITE_NOTADB : SQLITE_IOERR;
        report(*rc == SQLITE_CORRUPT ? 'C' : *rc == SQLITE_NOTADB ? 'N' : 'E');
        return NULL;
    }
    return __real_wf_db_prepare(db, sql, n, rc);
}

static int veto(void *unused) { return 1; }

// Give two live submissions the same observed millisecond. Leave monotonic
// time (including all lock and harness deadlines) alone.
int __real_clock_gettime(clockid_t, struct timespec *);
int __wrap_clock_gettime(clockid_t clock, struct timespec *out) {
    int rc = __real_clock_gettime(clock, out);
    if (!rc && clock == CLOCK_REALTIME && (fault("frozen-veto") || fault("frozen"))) {
        out->tv_sec = 1700000000;
        out->tv_nsec = 0;
    }
    return rc;
}

int __real_sqlite3_bind_int64(sqlite3_stmt *, int, sqlite3_int64);
int __wrap_sqlite3_bind_int64(sqlite3_stmt *stmt, int index, sqlite3_int64 n) {
    int rc = __real_sqlite3_bind_int64(stmt, index, n);
    if (!rc && index == 2 && (fault("frozen-veto") || fault("frozen"))) {
        const char *sql = sqlite3_sql(stmt);
        if (sql && !strncmp(sql, "INSERT INTO events ", strlen("INSERT INTO events "))) {
            if (n != 1700000000000LL) _exit(84);
            report('F');
        }
    }
    return rc;
}

// Pause at return from the Unix VFS's actual open syscall, before SQLite
// has a chance to fix permissions or write a single byte to the journal.
static int (*original_open)(const char *, int, int);
static int journal_open(const char *path, int flags, int mode) {
    int fd = original_open(path, flags, mode);
    const char *name = strrchr(path, '/');
    if (fd >= 0 && (flags & O_CREAT) && name && !strcmp(name, "/blood.sqlite3-journal"))
        pause_at('J');
    return fd;
}

int __real_sqlite3_step(sqlite3_stmt *);
int __wrap_sqlite3_step(sqlite3_stmt *stmt) {
    static int busy, lost, aborted;
    if (fault("step-11") && sqlite3_sql(stmt) && !strcmp(sqlite3_sql(stmt), "PRAGMA integrity_check") &&
        file_db(sqlite3_db_handle(stmt))) {
        report('C');
        return SQLITE_CORRUPT;
    }
    if (fault("reuse") && sqlite3_sql(stmt) && !strcmp(sqlite3_sql(stmt), "COMMIT") &&
        file_db(sqlite3_db_handle(stmt))) {
        sqlite3_vfs *v = sqlite3_vfs_find(NULL);
        if (v->xSetSystemCall(v, "unlink", (sqlite3_syscall_ptr)before_delete)) _exit(75);
    }
    if (fault("retry") || fault("deadline")) {
        int rc = __real_sqlite3_step(stmt);
        if (rc == SQLITE_BUSY && sqlite3_sql(stmt) && !strcmp(sqlite3_sql(stmt), "BEGIN IMMEDIATE"))
            denial = 'R';
        return rc;
    }
    if (fault("journal-open") && !original_open) {
        sqlite3_vfs *v = sqlite3_vfs_find(NULL);
        if (!v || v->iVersion < 3 || !v->xGetSystemCall || !v->xSetSystemCall) _exit(82);
        original_open = (void *)v->xGetSystemCall(v, "open");
        if (!original_open || v->xSetSystemCall(v, "open", (sqlite3_syscall_ptr)journal_open)) _exit(83);
    }
    int blind = fault("blind-veto") || fault("frozen-veto");
    int vetoed = fault("veto") || fault("veto-lost") || blind;
    int suppress = fault("lost") || fault("lost-read-error") || fault("lost-pause");
    if (!stmt || !(fault("busy") || vetoed || suppress))
        return __real_sqlite3_step(stmt);
    // SQLite can step its own internal statements without saved SQL.
    const char *sql = sqlite3_sql(stmt);
    if (!sql || (!busy && !lost && !aborted && strcmp(sql, "COMMIT"))) return __real_sqlite3_step(stmt);
    sqlite3 *db = sqlite3_db_handle(stmt);
    if (!db || !file_db(db)) return __real_sqlite3_step(stmt);
    if (aborted && !strcmp(sql, "BEGIN")) report('U'); // unexpected readback
    if (!strcmp(sql, "COMMIT")) {
        if (sqlite3_get_autocommit(db) || sqlite3_txn_state(db, "main") != SQLITE_TXN_WRITE) _exit(94);
        if (vetoed) sqlite3_commit_hook(db, veto, NULL);
        // Deliberately hide *both* outcomes to isolate the durable evidence
        // check. The native veto and veto-lost cases retain the real hook.
        if (blind) sqlite3_rollback_hook(db, NULL, NULL);
        int rc = __real_sqlite3_step(stmt);
        int ended = sqlite3_get_autocommit(db) && sqlite3_txn_state(db, "main") == SQLITE_TXN_NONE;
        if (fault("busy")) {
            if (rc != SQLITE_BUSY || sqlite3_get_autocommit(db) ||
                sqlite3_txn_state(db, "main") != SQLITE_TXN_WRITE) _exit(95);
            busy = 1;
            report('B');
        } else if (vetoed) {
            if (rc != SQLITE_CONSTRAINT || !ended) _exit(96);
            if (blind) {
                lost = 1;
                pause_at('V');
                return SQLITE_IOERR;
            }
            aborted = 1;
            pause_at('V'); // SQLite itself rolled back before returning.
            // Same apparent error and autocommit state as the lost-success
            // control. The rollback observation must still distinguish them.
            if (fault("veto-lost")) return SQLITE_IOERR;
        } else if (suppress) {
            if (rc != SQLITE_DONE || !ended || lost) _exit(97);
            lost = 1;
            if (fault("lost-pause")) pause_at('L');
            else report('L');
            return SQLITE_IOERR; // Suppress only the successful return status.
        }
        return rc;
    }
    if (lost && !strcmp(sql, "PRAGMA integrity_check") && fault("lost-read-error")) {
        report('E');
        return SQLITE_IOERR;
    }
    int rc = __real_sqlite3_step(stmt);
    if (busy && !strcmp(sql, "ROLLBACK")) {
        if (rc != SQLITE_DONE || !sqlite3_get_autocommit(db) ||
            sqlite3_txn_state(db, "main") != SQLITE_TXN_NONE) _exit(98);
        busy = 0;
        aborted = 1;
        pause_at('R');
    }
    if (lost && !strcmp(sql, "BEGIN") && rc == SQLITE_DONE && !sqlite3_get_autocommit(db)) report('S');
    if (lost && !strcmp(sql, "PRAGMA integrity_check") && rc == SQLITE_ROW) report('I');
    if (lost && !strncmp(sql, "SELECT slot,state,", strlen("SELECT slot,state,")) && rc == SQLITE_ROW) report('A');
    if (lost && !strncmp(sql, "SELECT r.run,", strlen("SELECT r.run,")) && rc == SQLITE_ROW) report('D');
    if (lost && !strncmp(sql, "SELECT drain_id,", strlen("SELECT drain_id,")) && rc == SQLITE_ROW) report('P');
    return rc;
}
