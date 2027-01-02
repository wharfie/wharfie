// Test link only. Arm on the successful write that identifies the operation,
// independent of earlier commits on the same connection. Let SQLite finish
// the actual COMMIT (or veto rollback) before suppressing the result.
#define _GNU_SOURCE
#include "sqlite3.h"
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static void mark(char code) {
    const char *pipe = getenv("WF_TEST_PIPE");
    if (!pipe || atoi(pipe) < 3 || write(atoi(pipe), &code, 1) != 1) _exit(81);
}

static void stop_at(char code) {
    mark(code);
    struct pollfd input = {.fd = 0, .events = POLLIN};
    char command;
    if (poll(&input, 1, 10000) != 1 || read(0, &command, 1) != 1 || command != 'G') _exit(84);
}

static int begins(const char *s, const char *prefix) {
    return !strncmp(s, prefix, strlen(prefix));
}

static int veto(void *unused) { return 1; }
static void rolled_back(void *seen) { *(int *)seen = 1; }

// Duplicate the in-memory claim or collected report at the next *idle*
// entry, before the writer deadline, lock, verification and fresh event ID.
// The single-threaded peer waits for the veto. It runs the same Blood code
// on a new connection, then exits inside COMMIT before any launch or cleanup.
static sqlite3 *split, *inherited, *peer;
static pid_t child;
static int gate;
enum { PEER_COMMITTED = 42 };

static void split_writer(sqlite3 *db) {
    split = NULL;
    if (!sqlite3_get_autocommit(db) || sqlite3_txn_state(db, NULL) != SQLITE_TXN_NONE ||
        sqlite3_next_stmt(db, NULL)) _exit(87);
    const char *file = sqlite3_db_filename(db, "main");
    int fds[2];
    if (!file || !*file || pipe(fds)) _exit(88);
    char *path = strdup(file);
    if (!path || (child = fork()) < 0) _exit(89);
    if (child) {
        free(path);
        close(fds[0]);
        gate = fds[1];
        return;
    }
    close(fds[1]);
    char ch;
    if (read(fds[0], &ch, 1) != 1 || ch != 'G') _exit(90);
    // Drop the gate, test channel, guard and original database descriptors
    // before opening the peer's sole file. No SQLite calls on inherited db.
    if (close_range(3, ~0U, 0)) _exit(90);
    inherited = db;
    if (sqlite3_open_v2(path, &peer, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, NULL) ||
        sqlite3_exec(peer, "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY", NULL, NULL, NULL)) _exit(91);
    free(path);
}

// In the child only, route Store's opaque Db argument to the new handle.
// Never use or close the inherited SQLite connection. Statements and VFS
// files come from the new handle directly. The caller keeps its original.
static sqlite3 *connection(sqlite3 *db) { return db == inherited ? peer : db; }

sqlite3_file *__real_wf_db_file(sqlite3 *);
sqlite3_file *__wrap_wf_db_file(sqlite3 *db) {
    if (split && db == split) split_writer(db);
    return __real_wf_db_file(connection(db));
}

sqlite3_stmt *__real_wf_db_prepare(sqlite3 *, const char *, size_t, int *);
sqlite3_stmt *__wrap_wf_db_prepare(sqlite3 *db, const char *sql, size_t n, int *rc) {
    return __real_wf_db_prepare(connection(db), sql, n, rc);
}

#define ROUTE(fn) \
    int __real_##fn(sqlite3 *); \
    int __wrap_##fn(sqlite3 *db) { return __real_##fn(connection(db)); }
#define ROUTE_ARG(fn, type) \
    int __real_##fn(sqlite3 *, type); \
    int __wrap_##fn(sqlite3 *db, type arg) { return __real_##fn(connection(db), arg); }
ROUTE(wf_db_reset)
ROUTE(sqlite3_changes)
ROUTE(sqlite3_get_autocommit)
ROUTE(sqlite3_close)
ROUTE_ARG(wf_db_moved, int *)
ROUTE_ARG(sqlite3_busy_timeout, int)
ROUTE_ARG(sqlite3_txn_state, const char *)

// Compare the proposed and committed events in Blood's own two folds.
// Copy before converting so the probe cannot affect SQLite column types.
// Keep all values private; report only an exact match except for the seal.
static char *expected_lookup;

static void compare_event(sqlite3_stmt *stmt, int readback) {
    static char *fields[10];
    if (sqlite3_column_count(stmt) != 10) _exit(92);
    for (int i = 0; i < 10; i++) {
        sqlite3_value *copy = sqlite3_value_dup(sqlite3_column_value(stmt, i));
        const char *value = copy ? (const char *)sqlite3_value_text(copy) : NULL;
        if (!value) _exit(93);
        if (!readback) {
            if (fields[i] || !(fields[i] = strdup(value))) _exit(94);
        } else {
            if (!fields[i]) _exit(95);
            if (i < 9) {
                if (strcmp(fields[i], value)) _exit(96);
            } else if (strlen(fields[i]) != 129 || strlen(value) != 129 ||
                       !memcmp(fields[i], value, 64) || !strcmp(fields[i] + 65, value + 65)) _exit(97);
            free(fields[i]);
            fields[i] = NULL;
        }
        sqlite3_value_free(copy);
    }
    if (readback) {
        mark('D');
        return;
    }
    // A zero count for an unrelated run, sequence or seal proves nothing.
    // Preserve the bound run predicate from the proposed history itself.
    char *sql = sqlite3_expanded_sql(stmt);
    char *where = sql ? strstr(sql, " WHERE run=") : NULL;
    char *end = where ? strstr(where, " ORDER BY rowid") : NULL;
    if (!end) _exit(100);
    *end = 0;
    expected_lookup = sqlite3_mprintf("SELECT count(*) FROM events%s AND seq=%s AND seal=%Q",
                                      where, fields[0], fields[9]);
    sqlite3_free(sql);
}

int __real_sqlite3_step(sqlite3_stmt *);
int __wrap_sqlite3_step(sqlite3_stmt *stmt) {
    static sqlite3 *armed, *lost, *releasing;
    const char *test = getenv("WF_TEST_FAULT");
    const char *sql = test && stmt ? sqlite3_sql(stmt) : NULL;
    if (!sql) return __real_sqlite3_step(stmt);
    sqlite3 *db = sqlite3_db_handle(stmt);
    int start = begins(test, "start-"), spend = begins(test, "spend-");
    if (db == armed && !strcmp(sql, "COMMIT")) {
        if (lost || sqlite3_get_autocommit(db) ||
            sqlite3_txn_state(db, "main") != (spend ? SQLITE_TXN_READ : SQLITE_TXN_WRITE) ||
            ((start || spend) && sqlite3_txn_state(db, "temp") != SQLITE_TXN_WRITE)) _exit(82);
        int rollback = !peer && strstr(test, "-veto") != NULL, seen = 0;
        if (rollback) {
            sqlite3_commit_hook(db, veto, NULL);
            // Observe the real rollback privately. Both outcomes must reach
            // Blood with the same ambiguous IOERR and autocommit state.
            sqlite3_rollback_hook(db, rolled_back, &seen);
        }
        int rc = __real_sqlite3_step(stmt);
        if (rollback) {
            sqlite3_commit_hook(db, NULL, NULL);
            sqlite3_rollback_hook(db, NULL, NULL);
        }
        if (rc != (rollback ? SQLITE_CONSTRAINT : SQLITE_DONE) || seen != rollback ||
            !sqlite3_get_autocommit(db) || sqlite3_txn_state(db, NULL) != SQLITE_TXN_NONE) _exit(83);
        if (peer) _exit(db == peer ? PEER_COMMITTED : 98);
        armed = NULL;
        lost = db;
        stop_at(rollback ? 'V' : 'L');
        if (child) {
            int status;
            if (!rollback || write(gate, "G", 1) != 1 || close(gate) || waitpid(child, &status, 0) != child ||
                !WIFEXITED(status) || WEXITSTATUS(status) != PEER_COMMITTED) _exit(99);
            stop_at('C');
        }
        return SQLITE_IOERR;
    }
    if (db == lost && strstr(test, "-unreadable") && !strcmp(sql, "PRAGMA integrity_check")) {
        mark('E');
        return SQLITE_IOERR;
    }
    int rc = __real_sqlite3_step(stmt);
    if (rc == SQLITE_DONE && !strcmp(test, "start-veto-peer") && begins(sql, "INSERT INTO attempts "))
        split = db;
    if (rc == SQLITE_DONE && !strcmp(test, "settle-veto-peer")) {
        if (begins(sql, "DELETE FROM temp.permission ")) releasing = db;
        // release_once rolls back its writer before collecting the report.
        if (db == releasing && !strcmp(sql, "ROLLBACK")) {
            releasing = NULL;
            split = db;
        }
    }
    if (rc == SQLITE_DONE &&
        ((start && begins(sql, "INSERT OR REPLACE INTO temp.permission ")) ||
         (spend && begins(sql, "DELETE FROM temp.permission ")) ||
         (begins(test, "abandon-") && begins(sql, "UPDATE attempts SET status=?8,settlement=")) ||
         (begins(test, "settle-") && begins(sql, "INSERT INTO settlements ")))) {
        if (armed || lost || sqlite3_changes(db) != 1) _exit(85);
        armed = db;
    }
    if (child && (db == armed || db == lost) && rc == SQLITE_ROW &&
        begins(sql, "SELECT seq,txn,kind,observed,epoch,session,step,ordinal,body,seal FROM events ") &&
        sqlite3_column_int(stmt, 0) == (start ? 3 : 4)) compare_event(stmt, db == lost);
    if (db == lost && rc == SQLITE_ROW &&
        !strcmp(sql, "SELECT count(*) FROM events WHERE run=?1 AND seq=?2 AND seal=?3")) {
        if (sqlite3_txn_state(db, "main") != SQLITE_TXN_READ) _exit(86);
        if (child) {
            char *actual = sqlite3_expanded_sql(stmt);
            if (!actual || !expected_lookup || strcmp(actual, expected_lookup)) _exit(101);
            sqlite3_free(actual);
            sqlite3_free(expected_lookup);
            expected_lookup = NULL;
        }
        mark(sqlite3_column_int(stmt, 0) == 1 ? '1' : '0');
    }
    return rc;
}
