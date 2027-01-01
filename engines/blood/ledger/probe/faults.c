// Test-only linker wrappers for holds.py. Neither the ledger nor the normal
// probe links this file. Report only syscall/SQLite outcomes over a private fd.
#define _GNU_SOURCE
#include "sqlite3.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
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

int __real_wf_dir_open(int, const char *, size_t, int, int, int);
int __wrap_wf_dir_open(int dir, const char *path, size_t n, int flags, int mode, int resolve) {
    if ((fault("main-open") && !strcmp(path, "blood.sqlite3")) ||
        (fault("root-open") && dir == AT_FDCWD)) {
        report('E');
        return -EIO;
    }
    return __real_wf_dir_open(dir, path, n, flags, mode, resolve);
}

ssize_t __real_pread(int, void *, size_t, off_t);
ssize_t __wrap_pread(int fd, void *dst, size_t n, off_t at) {
    if ((fault("prefix") && n == 8192 && at == 0) ||
        (fault("tail") && n == 1 && at == 86015)) {
        report('E');
        errno = EIO;
        return -1;
    }
    return __real_pread(fd, dst, n, at);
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
    if (n == strlen("PRAGMA integrity_check") && !memcmp(sql, "PRAGMA integrity_check", n) &&
        (fault("prepare-11") || fault("prepare-26") || fault("prepare-10")) && file_db(db)) {
        *rc = fault("prepare-11") ? SQLITE_CORRUPT : fault("prepare-26") ? SQLITE_NOTADB : SQLITE_IOERR;
        report(*rc == SQLITE_CORRUPT ? 'C' : *rc == SQLITE_NOTADB ? 'N' : 'E');
        return NULL;
    }
    return __real_wf_db_prepare(db, sql, n, rc);
}

static int veto(void *unused) { return 1; }

int __real_sqlite3_step(sqlite3_stmt *);
int __wrap_sqlite3_step(sqlite3_stmt *stmt) {
    static int busy, lost, aborted;
    int vetoed = fault("veto") || fault("veto-lost");
    if (!stmt || !(fault("busy") || vetoed || fault("lost") || fault("lost-read-error")))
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
        int rc = __real_sqlite3_step(stmt);
        int ended = sqlite3_get_autocommit(db) && sqlite3_txn_state(db, "main") == SQLITE_TXN_NONE;
        if (fault("busy")) {
            if (rc != SQLITE_BUSY || sqlite3_get_autocommit(db) ||
                sqlite3_txn_state(db, "main") != SQLITE_TXN_WRITE) _exit(95);
            busy = 1;
            report('B');
        } else if (vetoed) {
            if (rc != SQLITE_CONSTRAINT || !ended) _exit(96);
            aborted = 1;
            pause_at('V'); // SQLite itself rolled back before returning.
            // Same apparent error and autocommit state as the lost-success
            // control. The rollback observation must still distinguish them.
            if (fault("veto-lost")) return SQLITE_IOERR;
        } else if (fault("lost") || fault("lost-read-error")) {
            if (rc != SQLITE_DONE || !ended || lost) _exit(97);
            lost = 1;
            report('L');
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
    return rc;
}
