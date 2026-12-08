#include <stdio.h>
#include <string.h>

#include "check.h"

/* alloc_hook.cpp */
void test_fail_allocation(long index, int every_later);
long test_allocation_refused(void);
long test_live_allocations(void);
long test_nothrow_allocations(void);

/* Single mode fails one allocation; persistent mode fails it and every one after it, as under real out-of-memory. */
static int persistent;

static const char hello[] =
    "{\"plugin\":{\"dataDir\":\"/opt/data\",\"id\":\"boundary\"},\"proto\":1,"
    "\"services\":{\"core\":1},\"t\":\"hello\"}";

/* Denser than the one value per 6 bytes yyjson's reader first allocates for, so the reader grows its buffer with the
 * allocator's realloc. */
static const char dense_hello[] =
    "{\"plugin\":{\"dataDir\":\"/opt/data\",\"id\":\"boundary\"},\"proto\":1,"
    "\"services\":{\"core\":1},\"t\":\"hello\","
    "\"x\":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}";

/* Feeds one frame of `header` whose payload is `payload_len` bytes long, but only up to its separator: a payload
 * of 0 makes a whole frame, a longer one leaves the frame open or drains it unstored. */
static mndw_status feed(const char *header, size_t payload_len) {
  unsigned char bytes[256];
  const size_t header_len = strlen(header);
  const size_t body = header_len + 1 + payload_len;
  CHECK(4 + header_len + 1 <= sizeof bytes);
  bytes[0] = (unsigned char)(body >> 24);
  bytes[1] = (unsigned char)(body >> 16);
  bytes[2] = (unsigned char)(body >> 8);
  bytes[3] = (unsigned char)body;
  memcpy(bytes + 4, header, header_len);
  bytes[4 + header_len] = '\n';
  return mndw_core_received(test_core, bytes, 4 + header_len + 1);
}

static void drain(void) {
  const void *out = NULL;
  size_t len = 0;
  CHECK(mndw_core_pending_output(test_core, &out, &len) == MNDW_OK);
  while (len > 0) {
    CHECK(mndw_core_written(test_core, len) == MNDW_OK);
    CHECK(mndw_core_pending_output(test_core, &out, &len) == MNDW_OK);
  }
}

/* ---- States the rows start from, each on a fresh handle ---- */

static void hello_queued(void) { CHECK(feed(hello, 0) == MNDW_OK); }

static void hello_pulled(void) {
  mndw_event event;
  hello_queued();
  CHECK(mndw_core_next_event(test_core, &event) == MNDW_OK && event.kind == MNDW_EV_HELLO);
}

static void greeted(void) {
  hello_pulled();
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  drain();
}

static void hello_and_shutdown(void) {
  greeted();
  CHECK(feed("{\"deadlineMs\":5000,\"t\":\"shutdown\"}", 0) == MNDW_OK);
}

static void answer_queued(void) {
  greeted();
  CHECK(feed("{\"id\":1,\"op\":\"ping\",\"t\":\"call\"}", 0) == MNDW_OK);
}

static void answer_pending(void) {
  const void *out = NULL;
  size_t len = 0;
  answer_queued();
  CHECK(mndw_core_pending_output(test_core, &out, &len) == MNDW_OK && len > 0);
}

/* ---- The calls the sweep makes ---- */

static mndw_status received_hello(void) { return feed(hello, 0); }
static mndw_status received_dense_hello(void) { return feed(dense_hello, 0); }
static mndw_status received_ping(void) { return feed("{\"id\":1,\"op\":\"ping\",\"t\":\"call\"}", 0); }
static mndw_status received_unknown_op(void) { return feed("{\"id\":1,\"op\":\"diagnostics\",\"t\":\"call\"}", 0); }
static mndw_status received_open_frame(void) { return feed("{\"id\":1,\"op\":\"ping\",\"t\":\"call\"}", 10); }
static mndw_status received_over_limit(void) {
  return feed("{\"id\":1,\"op\":\"storage.get\",\"t\":\"call\"}", 1024 * 1024 + 1);
}
static mndw_status received_shutdown(void) { return feed("{\"deadlineMs\":5000,\"t\":\"shutdown\"}", 0); }
static mndw_status received_cancel(void) { return feed("{\"id\":1,\"t\":\"cancel\"}", 0); }
static mndw_status received_invalid_json(void) { return feed("{\"id\":1,\"t\":\"cancel\"", 0); }
static mndw_status received_unknown_type(void) { return feed("{\"t\":\"trace.debug\"}", 0); }
static mndw_status received_call_without_id(void) { return feed("{\"op\":\"ping\",\"t\":\"call\"}", 0); }
static mndw_status end(void) { return mndw_core_end(test_core); }
static mndw_status ready(void) { return mndw_core_ready(test_core); }

static mndw_status next_event(void) {
  mndw_event event;
  return mndw_core_next_event(test_core, &event);
}

static mndw_status event_int(void) {
  int64_t value = 0;
  return mndw_core_event_int(test_core, "/proto", &value);
}

static mndw_status event_str(void) {
  mndw_str value;
  return mndw_core_event_str(test_core, "/plugin/dataDir", &value);
}

static mndw_status event_str_bad_pointer(void) {
  mndw_str value;
  return mndw_core_event_str(test_core, "plugin/dataDir", &value);
}

static mndw_status pending_output(void) {
  const void *out = NULL;
  size_t len = 0;
  return mndw_core_pending_output(test_core, &out, &len);
}

static mndw_status written(void) {
  size_t queued = 0;
  CHECK(mndw_core_output_queued(test_core, &queued) == MNDW_OK);
  return mndw_core_written(test_core, queued);
}

static mndw_status output_queued(void) {
  size_t queued = 0;
  return mndw_core_output_queued(test_core, &queued);
}

/* One row per export and state. `want` is the result when no allocation fails; T2 to T5 add rows for their
 * exports. A row whose `want` is an error covers the guard's own allocations for the error text. */
static const struct row {
  const char *name;
  void (*setup)(void);
  mndw_status (*call)(void);
  mndw_status want;
} ROWS[] = {
    {"received: hello", NULL, received_hello, MNDW_OK},
    {"received: dense hello", NULL, received_dense_hello, MNDW_OK},
    {"received: ping", greeted, received_ping, MNDW_OK},
    {"received: unknown operation", greeted, received_unknown_op, MNDW_OK},
    {"received: header of an open frame", greeted, received_open_frame, MNDW_OK},
    {"received: call payload over the limit", greeted, received_over_limit, MNDW_OK},
    {"received: shutdown", greeted, received_shutdown, MNDW_OK},
    {"received: host cancel", greeted, received_cancel, MNDW_OK},
    {"received: invalid JSON", greeted, received_invalid_json, MNDW_E_PROTOCOL},
    {"received: unknown type", greeted, received_unknown_type, MNDW_E_PROTOCOL},
    {"received: call without id", greeted, received_call_without_id, MNDW_E_PROTOCOL},
    {"end", greeted, end, MNDW_OK},
    {"ready", hello_pulled, ready, MNDW_OK},
    {"ready: a second time", greeted, ready, MNDW_E_STATE},
    {"next_event: HELLO", hello_queued, next_event, MNDW_OK},
    {"next_event: SHUTDOWN after HELLO", hello_and_shutdown, next_event, MNDW_OK},
    {"next_event: none", greeted, next_event, MNDW_OK},
    {"event_int", hello_pulled, event_int, MNDW_OK},
    {"event_str", hello_pulled, event_str, MNDW_OK},
    {"event_str: invalid pointer", hello_pulled, event_str_bad_pointer, MNDW_E_ARGUMENT},
    {"pending_output", answer_queued, pending_output, MNDW_OK},
    {"written", answer_pending, written, MNDW_OK},
    {"output_queued", answer_queued, output_queued, MNDW_OK},
};

/* Every export that takes a handle returns `want`, whatever its arguments: the code is final. */
static void final_code(mndw_status want) {
  mndw_event event;
  const void *out = NULL;
  size_t len = 0;
  int64_t number = 0;
  mndw_str text;
  CHECK(feed("{\"id\":2,\"op\":\"ping\",\"t\":\"call\"}", 0) == want);
  CHECK(mndw_core_received(test_core, NULL, 1) == want);
  CHECK(mndw_core_end(test_core) == want);
  CHECK(mndw_core_ready(test_core) == want);
  CHECK(mndw_core_next_event(test_core, &event) == want);
  CHECK(mndw_core_event_int(test_core, "/proto", &number) == want);
  CHECK(mndw_core_event_str(test_core, "/t", &text) == want);
  CHECK(mndw_core_pending_output(test_core, &out, &len) == want);
  CHECK(mndw_core_written(test_core, 0) == want);
  CHECK(mndw_core_output_queued(test_core, &len) == want);
}

/* Fails allocation k inside the call, for k = 0, 1, 2 and on until the call succeeds with none refused. Any refused
 * allocation gives exactly MNDW_E_MEMORY, never the call's own result, and destroy frees everything for every k.
 * Returns the count of refused allocations. */
static long sweep(const struct row *row) {
  long refused_total = 0;
  for (long k = 0;; k++) {
    CHECK(k < 100000);
    const long live = test_live_allocations();
    CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
    if (row->setup != NULL) { row->setup(); }
    test_fail_allocation(k, persistent);
    const mndw_status status = row->call();
    const long refused = test_allocation_refused();
    if (refused == 0) {
      CHECK(status == row->want);
    } else {
      CHECK(status == MNDW_E_MEMORY);
      final_code(MNDW_E_MEMORY);
    }
    mndw_core_destroy(test_core);
    test_core = NULL;
    CHECK(test_live_allocations() == live);
    if (refused == 0) { return refused_total; }
    refused_total += refused;
  }
}

static long sweep_create(void) {
  long refused_total = 0;
  for (long k = 0;; k++) {
    mndw_core *made = (mndw_core *)&made; /* create must clear it on failure */
    CHECK(k < 100);
    const long live = test_live_allocations();
    test_fail_allocation(k, persistent);
    const mndw_status status = mndw_core_create(MNDW_CORE_ABI, &made);
    const long refused = test_allocation_refused();
    if (refused == 0) {
      CHECK(status == MNDW_OK && made != NULL);
      mndw_core_destroy(made);
    } else {
      CHECK(status == MNDW_E_MEMORY && made == NULL);
    }
    CHECK(test_live_allocations() == live);
    if (refused == 0) { return refused_total; }
    refused_total += refused;
  }
}

/* The exports that return no status cannot report a failure, so they must not allocate: the two lookups never do,
 * and destroy frees everything with every allocation failing. */
static void no_status_exports(void) {
  test_name = "status_name, error_text";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  test_fail_allocation(0, 1);
  CHECK(strcmp(mndw_status_name(MNDW_E_MEMORY), "memory") == 0);
  CHECK(mndw_core_error_text(test_core) != NULL);
  CHECK(test_allocation_refused() == 0);
  mndw_core_destroy(test_core);
  test_core = NULL;

  /* The handle holds the current event (HELLO), a queued event, queued output and the header of an open frame. */
  test_name = "destroy";
  const long live = test_live_allocations();
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  answer_queued();
  CHECK(feed("{\"deadlineMs\":5000,\"t\":\"shutdown\"}", 0) == MNDW_OK);
  CHECK(feed("{\"id\":2,\"op\":\"ping\",\"t\":\"call\"}", 10) == MNDW_OK);
  test_fail_allocation(0, 1);
  mndw_core_destroy(test_core);
  test_core = NULL;
  CHECK(test_allocation_refused() == 0);
  CHECK(test_live_allocations() == live);
}

/* yyjson allocates through operator new like the rest of the core, so the sweep fails the JSON library's
 * allocations too: reading a host header and writing a guest header each request the nothrow form. */
static void json_allocations(void) {
  mndw_event event;
  test_name = "JSON allocations go through operator new";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  long before = test_nothrow_allocations();
  hello_queued();
  CHECK(test_nothrow_allocations() > before);
  CHECK(mndw_core_next_event(test_core, &event) == MNDW_OK);
  before = test_nothrow_allocations();
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  CHECK(test_nothrow_allocations() > before);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

/* Invalid JSON from the host is the host's fault: MNDW_E_PROTOCOL, final. */
static void invalid_host_json(void) {
  static const char *const headers[] = {
      "{\"id\":1,\"t\":\"cancel\"",
      "{\"id\":1,\"t\":\"cancel\"}}",
      "{\"id\":1,\"t\":\"cancel\",}",
      "{\"id\":1,\"t\":\"cancel\",\"x\":NaN}",
      "{\"id\":1,\"t\":\"cancel\",\"x\":\"\\ud800\"}",
      "{'id':1,'t':'cancel'}",
  };
  for (size_t at = 0; at < sizeof headers / sizeof headers[0]; at++) {
    test_name = headers[at];
    CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
    greeted();
    CHECK(feed(headers[at], 0) == MNDW_E_PROTOCOL);
    final_code(MNDW_E_PROTOCOL);
    mndw_core_destroy(test_core);
    test_core = NULL;
  }
}

/* A JSON pointer the caller got wrong is the caller's fault: MNDW_E_ARGUMENT, and the handle keeps working. */
static void invalid_caller_pointer(void) {
  static const char *const pointers[] = {"proto", "/plugin/~2", "/plugin~"};
  test_name = "invalid JSON pointer";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  hello_pulled();
  for (size_t at = 0; at < sizeof pointers / sizeof pointers[0]; at++) {
    int64_t number = 0;
    mndw_str text;
    CHECK(mndw_core_event_int(test_core, pointers[at], &number) == MNDW_E_ARGUMENT);
    CHECK(mndw_core_event_str(test_core, pointers[at], &text) == MNDW_E_ARGUMENT);
  }
  int64_t proto = 0;
  CHECK(mndw_core_event_int(test_core, "/proto", &proto) == MNDW_OK && proto == MNDW_CORE_PROTO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

void boundary_test(void) {
  chunk = 0;
  invalid_host_json();
  invalid_caller_pointer();
  no_status_exports();
  json_allocations();

  const size_t rows = sizeof ROWS / sizeof ROWS[0];
  for (persistent = 0; persistent <= 1; persistent++) {
    test_name = "create";
    long refused = sweep_create();
    for (size_t at = 0; at < rows; at++) {
      test_name = ROWS[at].name;
      refused += sweep(&ROWS[at]);
    }
    printf("sweep, %s mode: %zu rows, %ld refused allocations\n", persistent ? "persistent" : "single", rows + 1,
           refused);
  }
}
