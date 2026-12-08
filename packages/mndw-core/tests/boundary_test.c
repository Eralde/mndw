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

/* Twenty frames, `header` with %d set to 1..20, in one buffer: their events fill more than one block of the queue. */
static mndw_status feed_twenty(const char *header) {
  unsigned char bytes[20 * 64];
  size_t len = 0;
  for (int at = 1; at <= 20; at++) {
    char text[48];
    CHECK(snprintf(text, sizeof text, header, at) < (int)sizeof text);
    len += frame_of(text, bytes + len);
  }
  return mndw_core_received(test_core, bytes, len);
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

static const char http_request[] =
    "{\"headers\":{\"x-a\":[\"1\"]},\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"q=1\","
    "\"route\":\"state\",\"t\":\"call\"}";
static const char ws_open[] =
    "{\"headers\":{},\"id\":2,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\",\"route\":\"trace\",\"sid\":3,"
    "\"t\":\"call\"}";

static void request_queued(void) {
  greeted();
  CHECK(feed(http_request, 0) == MNDW_OK);
  CHECK(feed(ws_open, 0) == MNDW_OK);
}

static void request_pulled(void) {
  mndw_event event;
  request_queued();
  CHECK(mndw_core_next_event(test_core, &event) == MNDW_OK && event.kind == MNDW_EV_HTTP_REQUEST);
}

/* The host canceled both calls; the core has answered them, and the plugin has not yet. */
static void requests_canceled(void) {
  request_queued();
  CHECK(feed("{\"id\":1,\"t\":\"cancel\"}", 0) == MNDW_OK);
  CHECK(feed("{\"id\":2,\"t\":\"cancel\"}", 0) == MNDW_OK);
  drain();
}

static void answer_pending(void) {
  const void *out = NULL;
  size_t len = 0;
  answer_queued();
  CHECK(mndw_core_pending_output(test_core, &out, &len) == MNDW_OK && len > 0);
}

/* One call of ours pending: storage.list, id 1. */
static void call_pending(void) {
  uint64_t id = 0;
  greeted();
  CHECK(mndw_core_storage_list(test_core, &id) == MNDW_OK && id == 1);
  drain();
}

/* Twenty calls pending: their CALL_RESULTs at END fill more than one block of the event queue. */
static void calls_pending(void) {
  uint64_t id = 0;
  greeted();
  for (int at = 0; at < 20; at++) {
    CHECK(mndw_core_storage_list(test_core, &id) == MNDW_OK);
  }
  drain();
}

static void result_queued(void) {
  call_pending();
  CHECK(feed("{\"id\":1,\"t\":\"ok\"}", 0) == MNDW_OK);
}

/* Call 1 sets timer 5, repeating; the host has not answered. */
static void timer_setting(void) {
  uint64_t id = 0;
  greeted();
  CHECK(mndw_core_timer_set(test_core, 5, 0, 1000, &id) == MNDW_OK && id == 1);
  drain();
}

/* Timer 5 repeats: set by call 1, answered, the result pulled. */
static void timer_active(void) {
  mndw_event event;
  timer_setting();
  CHECK(feed("{\"id\":1,\"t\":\"ok\"}", 0) == MNDW_OK);
  CHECK(mndw_core_next_event(test_core, &event) == MNDW_OK && event.kind == MNDW_EV_CALL_RESULT);
}

static const char firing[] = "{\"atMs\":1700000000000,\"t\":\"timer\",\"timerId\":5}";

/* Two firings of timer 5 and one of timer 6 in the queue, so a cancel of 5 drops events around a kept one. */
static void timer_fired(void) {
  uint64_t id = 0;
  timer_active();
  CHECK(mndw_core_timer_set(test_core, 6, 0, 1000, &id) == MNDW_OK && id == 2);
  drain();
  CHECK(feed("{\"id\":2,\"t\":\"ok\"}", 0) == MNDW_OK);
  CHECK(feed(firing, 0) == MNDW_OK);
  CHECK(feed("{\"atMs\":1700000000000,\"t\":\"timer\",\"timerId\":6}", 0) == MNDW_OK);
  CHECK(feed(firing, 0) == MNDW_OK);
}

static void timer_canceling(void) {
  uint64_t id = 0;
  timer_active();
  CHECK(mndw_core_timer_cancel(test_core, 5, &id) == MNDW_OK && id == 2);
  drain();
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
static mndw_status received_http_request(void) { return feed(http_request, 0); }
static mndw_status received_ws_open(void) { return feed(ws_open, 0); }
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

static mndw_status event_count(void) {
  size_t count = 0;
  return mndw_core_event_count(test_core, "/headers/x-a", &count);
}

static mndw_status event_key(void) {
  mndw_str key;
  return mndw_core_event_key(test_core, "/headers", 0, &key);
}

static mndw_status event_type(void) {
  uint32_t type = 0;
  return mndw_core_event_type(test_core, "/query", &type);
}

/* Two names, one of them twice and given out of order, and a body. */
static mndw_status http_respond(void) {
  static const mndw_header headers[] = {
      {MNDW_STR_INIT("x-b"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("content-type"), MNDW_STR_INIT("text/plain")},
      {MNDW_STR_INIT("x-b"), MNDW_STR_INIT("2")},
  };
  return mndw_core_http_respond(test_core, 1, 200, headers, 3, MNDW_LIT("body"));
}

/* yyjson's first chunk holds 16 values; twelve names take a key, an array and a value each, so the chunk grows
 * inside the header loop. */
static mndw_status http_respond_many_headers(void) {
  static const mndw_header headers[] = {
      {MNDW_STR_INIT("h-l"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("h-k"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("h-j"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("h-i"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("h-h"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("h-g"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("h-f"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("h-e"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("h-d"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("h-c"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("h-b"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("h-a"), MNDW_STR_INIT("1")},
  };
  return mndw_core_http_respond(test_core, 1, 200, headers, sizeof headers / sizeof headers[0], NULL, 0);
}

/* Twenty values of one name: the chunk grows at a value. */
static mndw_status http_respond_many_values(void) {
  mndw_header headers[20];
  for (size_t at = 0; at < 20; at++) {
    headers[at].name = (mndw_str)MNDW_STR_INIT("x-many");
    headers[at].value = (mndw_str)MNDW_STR_INIT("v");
  }
  return mndw_core_http_respond(test_core, 1, 200, headers, 20, NULL, 0);
}

static mndw_status http_respond_not_utf8(void) {
  static const mndw_header header = {MNDW_STR_INIT("x-a"), MNDW_STR_INIT("\xff")};
  return mndw_core_http_respond(test_core, 1, 200, &header, 1, NULL, 0);
}

static mndw_status ws_accept(void) { return mndw_core_ws_accept(test_core, 2, 65536); }
static mndw_status refuse_http(void) { return mndw_core_refuse(test_core, 1, MNDW_E_BUSY, 0, MNDW_LIT("full")); }
static mndw_status refuse_ws(void) { return mndw_core_refuse(test_core, 2, MNDW_E_PERMISSION, 403, MNDW_LIT("no")); }

static mndw_status refuse_not_utf8(void) { return mndw_core_refuse(test_core, 1, MNDW_E_BUSY, 0, MNDW_LIT("\xc3(")); }

static uint64_t call_id;

/* Five containers side by side, so the check for a repeated key grows its list of containers to walk. */
static mndw_status call_fields(void) {
  return mndw_core_call(test_core, "x.op", MNDW_LIT("{\"z\":[1,{\"y\":2}],\"b\":{},\"c\":[],\"d\":{},\"e\":[]}"),
                        MNDW_LIT("pay"), &call_id);
}

/* Twenty members with string values, so the copy and the sort reach a chunk that grows. */
static mndw_status call_many_fields(void) {
  static char fields[1024];
  size_t at = (size_t)snprintf(fields, sizeof fields, "{");
  for (int member = 19; member >= 0; member--) {
    at += (size_t)snprintf(fields + at, sizeof fields - at, "\"key%02d\":\"a value of member %02d\"%s", member, member,
                           member > 0 ? "," : "}");
  }
  CHECK(at < sizeof fields);
  return mndw_core_call(test_core, "x.op", fields, at, NULL, 0, &call_id);
}

static mndw_status call_repeated_key(void) {
  return mndw_core_call(test_core, "x.op", MNDW_LIT("{\"a\":{\"x\":1,\"x\":2}}"), NULL, 0, &call_id);
}

static mndw_status call_sets_op(void) {
  return mndw_core_call(test_core, "x.op", MNDW_LIT("{\"op\":\"y\"}"), NULL, 0, &call_id);
}

static mndw_status storage_get(void) { return mndw_core_storage_get(test_core, MNDW_LIT("state"), &call_id); }
static mndw_status storage_put(void) {
  return mndw_core_storage_put(test_core, MNDW_LIT("state"), MNDW_LIT("document"), &call_id);
}
static mndw_status storage_remove(void) { return mndw_core_storage_remove(test_core, MNDW_LIT("state"), &call_id); }
static mndw_status storage_list(void) { return mndw_core_storage_list(test_core, &call_id); }
static mndw_status rci_targets(void) { return mndw_core_rci_targets(test_core, &call_id); }
static mndw_status rci_request(void) {
  return mndw_core_rci_request(test_core, MNDW_LIT("node-1"), MNDW_LIT("POST"), MNDW_LIT("rci/show/version"), 5000,
                               MNDW_LIT("{\"enabled\":true}"), &call_id);
}

/* Twenty arguments and twenty variables, so the string lists grow a chunk. */
static mndw_process many_strings(void) {
  static mndw_str strings[20];
  for (size_t at = 0; at < 20; at++) {
    strings[at] = (mndw_str)MNDW_STR_INIT("NAME=a value");
  }
  mndw_process spec;
  memset(&spec, 0, sizeof spec);
  spec.path = (mndw_str)MNDW_STR_INIT("/usr/bin/traceroute");
  spec.args = strings;
  spec.arg_count = 20;
  spec.env = strings;
  spec.env_count = 20;
  spec.timeout_ms = 5000;
  spec.max_line_bytes = 100;
  spec.window = 200;
  spec.max_stdout_bytes = 300;
  spec.max_stderr_bytes = 400;
  return spec;
}

static mndw_status process_start(void) {
  mndw_process spec = many_strings();
  spec.scope = MNDW_SCOPE_CALL;
  spec.scope_id = 9;
  return mndw_core_process_start(test_core, &spec, &call_id);
}

static mndw_status process_capture(void) {
  mndw_process spec = many_strings();
  spec.scope = MNDW_SCOPE_STREAM;
  spec.scope_id = 9;
  return mndw_core_process_capture(test_core, &spec, &call_id);
}

static mndw_status process_stop(void) { return mndw_core_process_stop(test_core, 3, 2500, &call_id); }
static mndw_status process_signal(void) { return mndw_core_process_signal(test_core, 3, MNDW_SIGNAL_KILL, &call_id); }
static mndw_status timer_set(void) { return mndw_core_timer_set(test_core, 5, 0, 1000, &call_id); }
static mndw_status timer_cancel(void) { return mndw_core_timer_cancel(test_core, 5, &call_id); }
static mndw_status cancel(void) { return mndw_core_cancel(test_core, 1); }

static mndw_status received_ok(void) { return feed("{\"id\":1,\"pid\":42,\"sid\":3,\"t\":\"ok\"}", 0); }
static mndw_status received_err(void) {
  return feed("{\"code\":\"not_found\",\"id\":1,\"message\":\"not_found: no document \\\"state\\\"\",\"t\":\"err\"}",
              0);
}
static mndw_status received_answer_never_asked(void) { return feed("{\"id\":1,\"t\":\"ok\"}", 0); }
static mndw_status received_timer(void) { return feed(firing, 0); }
static mndw_status received_oversized_answer(void) {
  return feed("{\"id\":1,\"pid\":3,\"t\":\"ok\"}", 1024 * 1024 + 1);
}
static mndw_status received_twenty_answers(void) { return feed_twenty("{\"id\":%d,\"t\":\"ok\"}"); }
static mndw_status received_twenty_firings(void) { return feed_twenty("{\"atMs\":%d,\"t\":\"timer\",\"timerId\":5}"); }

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
    {"received: http.request", greeted, received_http_request, MNDW_OK},
    {"received: ws.open", greeted, received_ws_open, MNDW_OK},
    {"received: host cancel of a pending call", request_queued, received_cancel, MNDW_OK},
    {"end", greeted, end, MNDW_OK},
    {"ready", hello_pulled, ready, MNDW_OK},
    {"ready: a second time", greeted, ready, MNDW_E_STATE},
    {"next_event: HELLO", hello_queued, next_event, MNDW_OK},
    {"next_event: SHUTDOWN after HELLO", hello_and_shutdown, next_event, MNDW_OK},
    {"next_event: none", greeted, next_event, MNDW_OK},
    {"next_event: HTTP_REQUEST", request_queued, next_event, MNDW_OK},
    {"next_event: CANCELED", requests_canceled, next_event, MNDW_OK},
    {"event_int", hello_pulled, event_int, MNDW_OK},
    {"event_str", hello_pulled, event_str, MNDW_OK},
    {"event_str: invalid pointer", hello_pulled, event_str_bad_pointer, MNDW_E_ARGUMENT},
    {"event_count", request_pulled, event_count, MNDW_OK},
    {"event_key", request_pulled, event_key, MNDW_OK},
    {"event_type", request_pulled, event_type, MNDW_OK},
    {"http_respond", request_queued, http_respond, MNDW_OK},
    {"http_respond: twelve header names", request_queued, http_respond_many_headers, MNDW_OK},
    {"http_respond: twenty values of one name", request_queued, http_respond_many_values, MNDW_OK},
    {"http_respond: text that is not UTF-8", request_queued, http_respond_not_utf8, MNDW_E_ARGUMENT},
    {"http_respond: canceled by the host", requests_canceled, http_respond, MNDW_OK},
    {"ws_accept", request_queued, ws_accept, MNDW_OK},
    {"ws_accept: canceled by the host", requests_canceled, ws_accept, MNDW_OK},
    {"refuse: http.request", request_queued, refuse_http, MNDW_OK},
    {"refuse: ws.open", request_queued, refuse_ws, MNDW_OK},
    {"refuse: text that is not UTF-8", request_queued, refuse_not_utf8, MNDW_E_ARGUMENT},
    {"refuse: canceled by the host", requests_canceled, refuse_ws, MNDW_OK},
    {"call: fields and payload", greeted, call_fields, MNDW_OK},
    {"call: twenty fields", greeted, call_many_fields, MNDW_OK},
    {"call: a repeated key", greeted, call_repeated_key, MNDW_E_ARGUMENT},
    {"call: fields that set op", greeted, call_sets_op, MNDW_E_ARGUMENT},
    {"storage_get", greeted, storage_get, MNDW_OK},
    {"storage_put", greeted, storage_put, MNDW_OK},
    {"storage_remove", greeted, storage_remove, MNDW_OK},
    {"storage_list", greeted, storage_list, MNDW_OK},
    {"rci_targets", greeted, rci_targets, MNDW_OK},
    {"rci_request", greeted, rci_request, MNDW_OK},
    {"process_start: twenty arguments and variables", greeted, process_start, MNDW_OK},
    {"process_capture: twenty arguments and variables", greeted, process_capture, MNDW_OK},
    {"process_stop", greeted, process_stop, MNDW_OK},
    {"process_signal", greeted, process_signal, MNDW_OK},
    {"timer_set", greeted, timer_set, MNDW_OK},
    {"timer_set: its cancel awaits the answer", timer_canceling, timer_set, MNDW_E_STATE},
    {"timer_cancel: firings in the queue", timer_fired, timer_cancel, MNDW_OK},
    {"cancel", call_pending, cancel, MNDW_OK},
    {"received: ok", call_pending, received_ok, MNDW_OK},
    {"received: err", call_pending, received_err, MNDW_OK},
    {"received: an answer to no pending call", greeted, received_answer_never_asked, MNDW_E_PROTOCOL},
    {"received: the ok of a timer.set", timer_setting, received_ok, MNDW_OK},
    {"received: an answer above 1 MiB", call_pending, received_oversized_answer, MNDW_OK},
    {"received: twenty answers", calls_pending, received_twenty_answers, MNDW_OK},
    {"received: timer", timer_active, received_timer, MNDW_OK},
    {"received: twenty firings", timer_active, received_twenty_firings, MNDW_OK},
    {"next_event: CALL_RESULT", result_queued, next_event, MNDW_OK},
    {"next_event: TIMER", timer_fired, next_event, MNDW_OK},
    {"end: a call pending", call_pending, end, MNDW_OK},
    {"end: twenty calls pending", calls_pending, end, MNDW_OK},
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
  uint32_t type = 0;
  mndw_str text;
  CHECK(feed("{\"id\":2,\"op\":\"ping\",\"t\":\"call\"}", 0) == want);
  CHECK(mndw_core_received(test_core, NULL, 1) == want);
  CHECK(mndw_core_end(test_core) == want);
  CHECK(mndw_core_ready(test_core) == want);
  CHECK(mndw_core_next_event(test_core, &event) == want);
  CHECK(mndw_core_event_int(test_core, "/proto", &number) == want);
  CHECK(mndw_core_event_str(test_core, "/t", &text) == want);
  CHECK(mndw_core_event_count(test_core, "", &len) == want);
  CHECK(mndw_core_event_key(test_core, "", 0, &text) == want);
  CHECK(mndw_core_event_type(test_core, "", &type) == want);
  CHECK(mndw_core_http_respond(test_core, 1, 200, NULL, 0, NULL, 0) == want);
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == want);
  CHECK(mndw_core_refuse(test_core, 1, MNDW_E_BUSY, 0, NULL, 0) == want);
  CHECK(mndw_core_pending_output(test_core, &out, &len) == want);
  CHECK(mndw_core_written(test_core, 0) == want);
  CHECK(mndw_core_output_queued(test_core, &len) == want);
  mndw_status (*const calls[])(void) = {
      call_fields,   storage_get,     storage_put,  storage_remove, storage_list, rci_targets,  rci_request,
      process_start, process_capture, process_stop, process_signal, timer_set,    timer_cancel,
  };
  for (size_t at = 0; at < sizeof calls / sizeof calls[0]; at++) {
    call_id = 7;
    CHECK(calls[at]() == want && call_id == 0);
  }
  CHECK(mndw_core_cancel(test_core, 1) == want);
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

/* The exports that return no status cannot report a failure, so they must not allocate, and destroy frees
 * everything with every allocation failing. */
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

/* A lookup allocates nothing, whatever it finds: with every allocation failing, each gives its normal result. A
 * plugin that probes for an optional field must not lose the handle to a refused allocation. */
static void lookups_allocate_nothing(void) {
  static const char *const pointers[] = {"", "/headers", "/headers/x-a", "/headers/x-a/0", "/query", "/absent", "x"};
  test_name = "lookups allocate nothing";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  request_pulled();
  for (size_t at = 0; at < sizeof pointers / sizeof pointers[0]; at++) {
    int64_t number = 0;
    mndw_str text;
    size_t count = 0;
    uint32_t type = 0;
    const mndw_status wants[] = {
        mndw_core_event_int(test_core, pointers[at], &number), mndw_core_event_str(test_core, pointers[at], &text),
        mndw_core_event_count(test_core, pointers[at], &count), mndw_core_event_key(test_core, pointers[at], 0, &text),
        mndw_core_event_type(test_core, pointers[at], &type)};
    test_fail_allocation(0, 1);
    CHECK(mndw_core_event_int(test_core, pointers[at], &number) == wants[0]);
    CHECK(mndw_core_event_str(test_core, pointers[at], &text) == wants[1]);
    CHECK(mndw_core_event_count(test_core, pointers[at], &count) == wants[2]);
    CHECK(mndw_core_event_key(test_core, pointers[at], 0, &text) == wants[3]);
    CHECK(mndw_core_event_type(test_core, pointers[at], &type) == wants[4]);
    CHECK(test_allocation_refused() == 0);
  }
  mndw_core_destroy(test_core);
  test_core = NULL;
}

/* Text that is not UTF-8 is the caller's mistake: MNDW_E_ARGUMENT, nothing queued, and the call stays open. */
static void invalid_caller_text(void) {
  size_t queued = 1;
  test_name = "text that is not UTF-8";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  request_queued();
  CHECK(http_respond_not_utf8() == MNDW_E_ARGUMENT);
  CHECK(refuse_not_utf8() == MNDW_E_ARGUMENT);
  CHECK(mndw_core_output_queued(test_core, &queued) == MNDW_OK && queued == 0);
  CHECK(http_respond() == MNDW_OK);
  mndw_core_destroy(test_core);
  test_core = NULL;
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
  invalid_caller_text();
  lookups_allocate_nothing();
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
