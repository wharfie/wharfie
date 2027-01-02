// SQLite out pointers, transient text and copies into Blood-owned buffers.
#include "sqlite3.h"
#include <limits.h>
#include <stdint.h>
#include <string.h>

sqlite3 *wf_db_open(const char *path, size_t n, int flags, int *rc) {
    sqlite3 *db = NULL;
    *rc = SQLITE_MISUSE;
    if (n && memchr(path, 0, n) == path + n - 1)
        *rc = sqlite3_open_v2(path, &db, flags, NULL);
    return db;
}

// Public file controls and VFS method pointers. Borrow the connection's
// actual main file; never open, dup or close another main-file descriptor.
sqlite3_file *wf_db_file(sqlite3 *db) {
    sqlite3_file *f = NULL;
    int rc = sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &f);
    return rc == SQLITE_OK && f && f->pMethods ? f : NULL;
}

int wf_db_reset(sqlite3 *db) {
    return sqlite3_file_control(db, "main", SQLITE_FCNTL_RESET_CACHE, NULL);
}

int wf_db_moved(sqlite3 *db, int *moved) {
    return sqlite3_file_control(db, "main", SQLITE_FCNTL_HAS_MOVED, moved);
}

int wf_db_shared(sqlite3_file *f) {
    return f->pMethods->xLock(f, SQLITE_LOCK_SHARED);
}

int wf_db_reserved(sqlite3_file *f, int *held) {
    return f->pMethods->xCheckReservedLock(f, held);
}

int wf_db_unlock(sqlite3_file *f) {
    return f->pMethods->xUnlock(f, SQLITE_LOCK_NONE);
}

int wf_db_read(sqlite3_file *f, void *dst, size_t n, int64_t offset) {
    if (n > INT_MAX) return SQLITE_TOOBIG;
    return f->pMethods->xRead(f, dst, (int)n, offset);
}

sqlite3_stmt *wf_db_prepare(sqlite3 *db, const char *sql, size_t n, int *rc) {
    sqlite3_stmt *s = NULL;
    *rc = n > INT_MAX ? SQLITE_TOOBIG : sqlite3_prepare_v2(db, sql, (int)n, &s, NULL);
    return s;
}

// The ledger exclusively owns this connection and its rollback hook.
// Report the actual callback separately from the step result: SQLite may
// already have rolled back by the time sqlite3_step returns to Blood.
static void rollback_seen(void *flag) { *(int *)flag = 1; }

int wf_db_commit_step(sqlite3_stmt *s, int *rolled_back) {
    sqlite3 *db = sqlite3_db_handle(s);
    *rolled_back = 0;
    sqlite3_rollback_hook(db, rollback_seen, rolled_back);
    int rc = sqlite3_step(s);
    sqlite3_rollback_hook(db, NULL, NULL);
    return rc;
}

int wf_db_bind(sqlite3_stmt *s, int i, const char *p, size_t n) {
    return sqlite3_bind_text64(s, i, n ? p : "", n, SQLITE_TRANSIENT, SQLITE_UTF8);
}

int wf_db_bind_blob(sqlite3_stmt *s, int i, const void *p, size_t n) {
    return sqlite3_bind_blob64(s, i, p, n, SQLITE_TRANSIENT);
}

int wf_db_copy(sqlite3_stmt *s, int i, void *dst, size_t capacity) {
    const void *p = sqlite3_column_type(s, i) == SQLITE_BLOB
                        ? sqlite3_column_blob(s, i) : sqlite3_column_text(s, i);
    int n = sqlite3_column_bytes(s, i);
    if (!p || n < 0 || (size_t)n != capacity) return -1;
    if (n) memcpy(dst, p, n);
    return n;
}

int64_t wf_db_image(sqlite3 *db, const char *schema, void *dst, size_t capacity) {
    sqlite3_int64 n = 0;
    unsigned char *p = sqlite3_serialize(db, schema, &n, 0);
    if (p && n > 0 && (size_t)n <= capacity) memcpy(dst, p, n);
    else n = -1;
    sqlite3_free(p);
    return n;
}
