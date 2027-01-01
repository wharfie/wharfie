// Adapt pointer-to-pointer results, a function-pointer sentinel and borrowed
// memory to Blood's typed handles, scalar out parameters and bounded slices.
#include "sqlite3.h"
#include <string.h>

sqlite3 *probe_open(const char *path, int flags, int *rc) {
    sqlite3 *db = NULL;
    *rc = sqlite3_open_v2(path, &db, flags, NULL);
    return db;
}

sqlite3_stmt *probe_prepare(sqlite3 *db, const char *sql, int *rc) {
    sqlite3_stmt *stmt = NULL;
    *rc = sqlite3_prepare_v2(db, sql, -1, &stmt, NULL);
    return stmt;
}

int probe_bind(sqlite3_stmt *stmt, int index, const void *data, size_t size) {
    // Even a zero-length blob needs a non-NULL pointer.
    return sqlite3_bind_blob64(stmt, index, size ? data : "", size, SQLITE_TRANSIENT);
}

int probe_copy(sqlite3_stmt *stmt, int column, void *dst, size_t capacity) {
    const void *src = sqlite3_column_blob(stmt, column);
    int size = sqlite3_column_bytes(stmt, column);
    if (size < 0 || (size_t)size > capacity || (size && !src)) return -1;
    if (size) memcpy(dst, src, (size_t)size);
    return size;
}
