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

sqlite3_stmt *wf_db_prepare(sqlite3 *db, const char *sql, size_t n, int *rc) {
    sqlite3_stmt *s = NULL;
    *rc = n > INT_MAX ? SQLITE_TOOBIG : sqlite3_prepare_v2(db, sql, (int)n, &s, NULL);
    return s;
}

int wf_db_bind(sqlite3_stmt *s, int i, const char *p, size_t n) {
    return sqlite3_bind_text64(s, i, n ? p : "", n, SQLITE_TRANSIENT, SQLITE_UTF8);
}

int wf_db_copy(sqlite3_stmt *s, int i, void *dst, size_t capacity) {
    const unsigned char *p = sqlite3_column_text(s, i);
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
