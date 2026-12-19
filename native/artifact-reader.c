// Read only the two immutable artifact columns. SQLite owns the connection,
// snapshot and page cache. No second SQLite library or filesystem handle.
// Access the host API directly, without the sqlite3_* macro aliases.
#ifndef _WIN32
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif
#define SQLITE_CORE
#include <sqlite3ext.h>
#include <string.h>
#include <stdatomic.h>
static _Atomic(const sqlite3_api_routines *) host_api;

typedef struct {
  int snapshot;
  sqlite3_blob *blob;
} CachedBlob;

static void close_blob(void *ptr) {
  const sqlite3_api_routines *api = atomic_load(&host_api);
  CachedBlob *cached = (CachedBlob *)ptr;
  if (!cached) return;
  if (cached->blob) api->blob_close(cached->blob);
  api->free(cached);
}

// The first two arguments are constant for one cursor. SQLite may discard
// auxdata at any time, so a cache miss must always be able to reopen the blob.
// Track the snapshot flag alongside the blob handle to prevent cross-table reuse.
static void chunk(sqlite3_context *ctx, int argc, sqlite3_value **args) {
  (void)argc;
  const sqlite3_api_routines *api = atomic_load(&host_api);
  int snapshot = api->value_int(args[0]) ? 1 : 0;
  sqlite3_int64 offset = api->value_int64(args[2]);
  sqlite3_int64 raw_length = api->value_int64(args[3]);
  if (offset < 0 || raw_length < 1 || raw_length > 524288) {
    api->result_error(ctx, "Invalid artifact range", -1);
    return;
  }
  int length = (int)raw_length;
  CachedBlob *cached = api->get_auxdata(ctx, 1);
  int opened = !cached || cached->snapshot != snapshot;
  sqlite3_blob *blob = opened ? NULL : cached->blob;
  if (opened) {
    int rc = api->blob_open(api->context_db_handle(ctx), "main",
        snapshot ? "file_snapshots" : "events", snapshot ? "diff_text" : "payload_json",
        api->value_int64(args[1]), 0, &blob);
    if (rc != SQLITE_OK) {
      api->result_error_code(ctx, rc);
      return;
    }
  }
  int size = api->blob_bytes(blob);
  if (offset >= size) {
    api->result_null(ctx);
  } else {
    if (length > size - offset) length = size - offset;
    void *buf = api->malloc(length);
    if (!buf) {
      api->result_error_nomem(ctx);
    } else {
      int rc = api->blob_read(blob, buf, length, (int)offset);
      if (rc == SQLITE_OK) api->result_blob(ctx, buf, length, api->free);
      else {
        api->free(buf);
        api->result_error_code(ctx, rc);
      }
    }
  }
  if (opened) {
    CachedBlob *entry = api->malloc(sizeof(CachedBlob));
    if (entry) {
      entry->snapshot = snapshot;
      entry->blob = blob;
      api->set_auxdata(ctx, 1, entry, close_blob);
    } else {
      api->blob_close(blob);
    }
  }
}

// Return a one-based byte position inside the verified body, or zero.
static void find_text(sqlite3_context *ctx, int argc, sqlite3_value **args) {
  (void)argc;
  const sqlite3_api_routines *api = atomic_load(&host_api);
  const unsigned char *body = api->value_text(args[0]);
  int size = api->value_bytes(args[0]);
  sqlite3_int64 start = api->value_int64(args[1]);
  sqlite3_int64 length = api->value_int64(args[2]);
  const void *term = api->value_text(args[3]);
  if (!body || !term || start < 1 || start > size || length < 1 || length > size - (start - 1)) {
    api->result_int(ctx, 0);
    return;
  }
  const unsigned char *base = body + (start - 1);
  int width = api->value_bytes(args[3]);
  if (width < 1 || width > length) {
    api->result_int(ctx, 0);
    return;
  }
  const unsigned char *hit = NULL;
#ifdef _WIN32
  // The Windows CRT has no memmem. Work with byte lengths, including embedded NULs.
  const unsigned char *last = base + (length - width);
  const unsigned char *p = base;
  while (p <= last) {
    p = memchr(p, *(const unsigned char *)term, (size_t)(last - p) + 1);
    if (!p) break;
    if (memcmp(p, term, width) == 0) { hit = p; break; }
    p++;
  }
#else
  hit = memmem(base, length, term, width);
#endif
  api->result_int64(ctx, hit ? (hit - base) + 1 : 0);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *host) {
  const sqlite3_api_routines *api = host;
  atomic_store(&host_api, host);
  (void)error;
  int rc = api->create_function(db, "creaone_find", 4, SQLITE_UTF8 | SQLITE_DIRECTONLY | SQLITE_DETERMINISTIC,
      0, find_text, 0, 0);
  if (rc != SQLITE_OK) return rc;
  return api->create_function(db, "creaone_chunk", 4, SQLITE_UTF8 | SQLITE_DIRECTONLY,
      0, chunk, 0, 0);
}
