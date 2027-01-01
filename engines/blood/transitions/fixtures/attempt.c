// Test link only. Arm on the successful write that identifies the operation,
// independent of earlier commits on the same connection. Let SQLite finish
// the actual COMMIT (or veto rollback) before suppressing the result.
#include "sqlite3.h"
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void mark(char code) {
    const char *pipe = getenv("WF_TEST_PIPE");
    if (!pipe || atoi(pipe) < 3 || write(atoi(pipe), &code, 1) != 1) _exit(81);
}

static int begins(const char *s, const char *prefix) {
    return !strncmp(s, prefix, strlen(prefix));
}

static int veto(void *unused) { return 1; }
static void rolled_back(void *seen) { *(int *)seen = 1; }

int __real_sqlite3_step(sqlite3_stmt *);
int __wrap_sqlite3_step(sqlite3_stmt *stmt) {
    static sqlite3 *armed, *lost;
    const char *test = getenv("WF_TEST_FAULT");
    const char *sql = test && stmt ? sqlite3_sql(stmt) : NULL;
    if (!sql) return __real_sqlite3_step(stmt);
    sqlite3 *db = sqlite3_db_handle(stmt);
    int start = begins(test, "start-"), spend = begins(test, "spend-");
    if (db == armed && !strcmp(sql, "COMMIT")) {
        if (lost || sqlite3_get_autocommit(db) ||
            sqlite3_txn_state(db, "main") != (spend ? SQLITE_TXN_READ : SQLITE_TXN_WRITE) ||
            ((start || spend) && sqlite3_txn_state(db, "temp") != SQLITE_TXN_WRITE)) _exit(82);
        int rollback = strstr(test, "-veto") != NULL, seen = 0;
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
        armed = NULL;
        lost = db;
        mark(rollback ? 'V' : 'L');
        struct pollfd input = {.fd = 0, .events = POLLIN};
        char command;
        if (poll(&input, 1, 10000) != 1 || read(0, &command, 1) != 1 || command != 'G') _exit(84);
        return SQLITE_IOERR;
    }
    if (db == lost && strstr(test, "-unreadable") && !strcmp(sql, "PRAGMA integrity_check")) {
        mark('E');
        return SQLITE_IOERR;
    }
    int rc = __real_sqlite3_step(stmt);
    if (rc == SQLITE_DONE &&
        ((start && begins(sql, "INSERT OR REPLACE INTO temp.permission ")) ||
         (spend && begins(sql, "DELETE FROM temp.permission ")) ||
         (begins(test, "settle-") && begins(sql, "INSERT INTO settlements ")))) {
        if (armed || lost || sqlite3_changes(db) != 1) _exit(85);
        armed = db;
    }
    if (db == lost && rc == SQLITE_ROW &&
        !strcmp(sql, "SELECT count(*) FROM events WHERE run=?1 AND seq=?2 AND seal=?3")) {
        if (sqlite3_txn_state(db, "main") != SQLITE_TXN_READ) _exit(86);
        mark(sqlite3_column_int(stmt, 0) == 1 ? '1' : '0');
    }
    return rc;
}
