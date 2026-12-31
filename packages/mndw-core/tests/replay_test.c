#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "check.h"

struct frame {
  int from_host;
  const unsigned char *bytes;
  size_t len;
  unsigned char repeat_byte;
  size_t repeat_count;
};

const struct frame *fixture_frames(const char *name);
const char *const *fixture_names(size_t *count);

/* alloc_hook.cpp */
void test_fail_allocation(long index, int every_later);
long test_allocation_refused(void);
long test_live_allocations(void);

static const struct frame *frames;

/* The bytes of `frame`, in a buffer kept for the next call, so a CHECK that jumps out leaks nothing. */
static unsigned char *whole(const struct frame *frame, size_t *len) {
  static unsigned char *bytes;
  free(bytes);
  *len = frame->len + frame->repeat_count;
  bytes = malloc(*len + 1);
  CHECK(bytes != NULL);
  memcpy(bytes, frame->bytes, frame->len);
  memset(bytes + frame->len, frame->repeat_byte, frame->repeat_count);
  return bytes;
}

static void host(size_t index) {
  size_t len = 0;
  CHECK(frames[index].from_host);
  unsigned char *bytes = whole(&frames[index], &len);
  feed_bytes(bytes, len);
}

static void guest(size_t index) {
  size_t want_len = 0;
  CHECK(!frames[index].from_host);
  unsigned char *want = whole(&frames[index], &want_len);
  expect_output(want, want_len);
}

static mndw_event expect_event_deferred(uint32_t kind) {
  mndw_event got;
  CHECK(mndw_core_next_event_deferred(test_core, &got) == MNDW_OK);
  CHECK(got.kind == kind);
  return got;
}

/* The event hands out the header bytes of host frame `index`: everything up to the separator. */
static int wire_header(mndw_event got, size_t index) {
  return got.header.len + 5 <= frames[index].len &&
         memcmp(got.header.ptr, frames[index].bytes + 4, got.header.len) == 0 &&
         frames[index].bytes[4 + got.header.len] == '\n';
}

static void handshake(void) {
  frames = fixture_frames("handshake");
  host(0);
  mndw_event hello = expect_event(MNDW_EV_HELLO);
  CHECK(hello.id == 0 && hello.sid == 0);
  CHECK(wire_header(hello, 0));
  int64_t proto = 0;
  CHECK(mndw_core_event_int(test_core, "/proto", &proto) == MNDW_OK && proto == MNDW_CORE_PROTO);
  mndw_str plugin_id;
  CHECK(mndw_core_event_str(test_core, "/plugin/id", &plugin_id) == MNDW_OK);
  CHECK(plugin_id.len == strlen("traceroute-nim") && memcmp(plugin_id.ptr, "traceroute-nim", plugin_id.len) == 0);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);
  host(2);
  mndw_event shutdown = expect_event(MNDW_EV_SHUTDOWN);
  CHECK(shutdown.deadline_ms == 5000 && wire_header(shutdown, 2));
  CHECK(str_is(shutdown.shutdown_reason, "stop"));
  quiet();
}

static void diagnostics_unsupported(void) {
  greet();
  frames = fixture_frames("diagnostics-unsupported");
  host(0);
  guest(1);
  quiet();
}

static void unsupported_operation(void) {
  greet();
  frames = fixture_frames("unsupported-operation");
  host(0);
  guest(1);
  quiet();
}

static void http_call(void) {
  /* Given out of order: the answer groups the two values of x-reply and sorts the names. */
  static const mndw_header reply[] = {
      {MNDW_STR_INIT("x-reply"), MNDW_STR_INIT("1")},
      {MNDW_STR_INIT("content-type"), MNDW_STR_INIT("application/json")},
      {MNDW_STR_INIT("x-reply"), MNDW_STR_INIT("2")},
  };
  greet();
  frames = fixture_frames("http-call");
  host(0);
  mndw_event request = expect_event(MNDW_EV_HTTP_REQUEST);
  CHECK(request.id == 1 && request.sid == 0 && wire_header(request, 0));
  CHECK(str_is(request.route, "state") && str_is(request.method, "POST") && str_is(request.query, "limit=5&debug=1"));
  CHECK(str_is(request.payload, "{\"limit\":5}") && request.protocol.len == 0);
  mndw_str value;
  CHECK(mndw_core_event_str(test_core, "/headers/x-trace-id/1", &value) == MNDW_OK && str_is(value, "b"));
  CHECK(mndw_core_http_respond(test_core, request.id, 200, reply, 3, MNDW_LIT("{\"activeRuns\":0}")) == MNDW_OK);
  guest(1);
  quiet();
}

static void cancel_call(void) {
  greet();
  frames = fixture_frames("cancel-call");
  host(0);
  host(1);
  guest(2);
  const uint64_t id = expect_event(MNDW_EV_HTTP_REQUEST).id;
  CHECK(expect_event(MNDW_EV_CANCELED).id == id);
  CHECK(mndw_core_http_respond(test_core, id, 200, NULL, 0, NULL, 0) == MNDW_OK);
  quiet();
}

static void ping(void) {
  greet();
  frames = fixture_frames("ping");
  host(0);
  host(1);
  guest(2);
  const uint64_t id = expect_event(MNDW_EV_HTTP_REQUEST).id;
  (void)expect_event(MNDW_EV_NONE);
  CHECK(mndw_core_http_respond(test_core, id, 200, NULL, 0, NULL, 0) == MNDW_OK);
  guest(3);
  quiet();
}

static void storage_calls(void) {
  uint64_t id = 0;
  greet();
  frames = fixture_frames("storage-calls");
  CHECK(mndw_core_storage_put(test_core, MNDW_LIT("state"), MNDW_LIT("document"), 0, &id) == MNDW_OK && id == 1);
  guest(0);
  host(1);
  CHECK(expect_result(1, MNDW_OK).payload.len == 0);
  CHECK(mndw_core_storage_get(test_core, MNDW_LIT("state"), 0, &id) == MNDW_OK && id == 2);
  guest(2);
  host(3);
  CHECK(str_is(expect_result(2, MNDW_OK).payload, "document"));
  CHECK(mndw_core_storage_list(test_core, 0, &id) == MNDW_OK && id == 3);
  guest(4);
  host(5);
  CHECK(str_is(expect_result(3, MNDW_OK).payload, "[\"state\"]"));
  CHECK(mndw_core_storage_remove(test_core, MNDW_LIT("state"), 0, &id) == MNDW_OK && id == 4);
  guest(6);
  host(7);
  (void)expect_result(4, MNDW_OK);
  CHECK(mndw_core_storage_get(test_core, MNDW_LIT("state"), 0, &id) == MNDW_OK && id == 5);
  guest(8);
  host(9);
  const mndw_event missing = expect_result(5, MNDW_E_NOT_FOUND);
  CHECK(str_is(missing.message, "not_found: no document \"state\"") && wire_header(missing, 9));
  quiet();
}

static void shutdown_calls(void) {
  uint64_t id = 0;
  frames = fixture_frames("shutdown-calls");
  host(0);
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);

  host(2);
  const mndw_event shutdown = expect_event(MNDW_EV_SHUTDOWN);
  CHECK(shutdown.deadline_ms == 5000 && str_is(shutdown.shutdown_reason, "stop") && wire_header(shutdown, 2));

  CHECK(mndw_core_storage_put(test_core, MNDW_LIT("state"), MNDW_LIT("document"), 0, &id) == MNDW_OK && id == 1);
  guest(3);
  host(4);
  (void)expect_result(1, MNDW_OK);

  CHECK(mndw_core_timer_set(test_core, 1, 1000, 1000, 0, &id) == MNDW_OK && id == 2);
  guest(5);
  host(6);
  host(7);
  (void)expect_result(2, MNDW_OK);
  const mndw_event timer = expect_event(MNDW_EV_TIMER);
  CHECK(timer.id == 1 && timer.at_ms == 1000 && wire_header(timer, 7));

  CHECK(mndw_core_timer_cancel(test_core, 1, 0, &id) == MNDW_OK && id == 3);
  guest(8);
  host(9);
  CHECK(expect_result(3, MNDW_OK).timer_canceled == 1);
  quiet();
}

static void rci_calls(void) {
  uint64_t id = 0;
  greet();
  frames = fixture_frames("rci-calls");
  CHECK(mndw_core_rci_targets(test_core, 0, &id) == MNDW_OK && id == 1);
  guest(0);
  host(1);
  CHECK(str_is(expect_result(1, MNDW_OK).payload,
               "[{\"identity\":\"node-1\",\"name\":\"Node 1\",\"mac\":\"aa:bb:cc:dd:ee:ff\"}]"));
  CHECK(mndw_core_rci_request(test_core, MNDW_LIT("node-1"), MNDW_LIT("POST"), MNDW_LIT("rci/show/version"), 0,
                              MNDW_LIT("{\"enabled\":true}"), 0, &id) == MNDW_OK &&
        id == 2);
  guest(2);
  host(3);
  const mndw_event answer = expect_result(2, MNDW_OK);
  CHECK(answer.status == 200 && str_is(answer.payload, "{\"ok\":true}"));
  CHECK(mndw_core_rci_request(test_core, MNDW_LIT("offline"), MNDW_LIT("GET"), MNDW_LIT("rci/show/version"), 0, NULL, 0,
                              0, &id) == MNDW_OK &&
        id == 3);
  guest(4);
  host(5);
  CHECK(expect_result(3, MNDW_E_TARGET_UNREACHABLE).status == 0);
  quiet();
}

static void history_calls(void) {
  uint64_t id = 0;
  greet();
  frames = fixture_frames("history-calls");
  CHECK(mndw_core_history_write_samples(test_core, MNDW_LIT("wan"), MNDW_LIT("[{\"values\":{\"up\":1}}]"), 0, &id) ==
            MNDW_OK &&
        id == 1);
  guest(0);
  host(1);
  CHECK(expect_result(1, MNDW_OK).payload.len == 0);

  CHECK(mndw_core_history_query(test_core, MNDW_LIT("wan"), MNDW_LIT("from=1800000000000&to=1800003600000&step=1h"), 0,
                                &id) == MNDW_OK &&
        id == 2);
  guest(2);
  host(3);
  CHECK(str_is(expect_result(2, MNDW_OK).payload,
               "{\"series\":\"wan\",\"kind\":\"gauge\",\"step\":\"1h\",\"fromMs\":1800000000000,\"toMs\":1800003600000,"
               "\"fields\":[\"up\"],\"times\":[1800000000000],\"keys\":{\"\":{\"up\":{\"avg\":[1],\"count\":[1],"
               "\"last\":[1],\"max\":[1],\"min\":[1]}}},\"clock\":{\"anchored\":true}}"));

  CHECK(mndw_core_history_write_event(test_core, MNDW_LIT("outages"), MNDW_LIT("{\"type\":\"down\",\"agoMs\":0}"), 0,
                                      &id) == MNDW_OK &&
        id == 3);
  guest(4);
  host(5);
  CHECK(expect_result(3, MNDW_OK).payload.len == 0);

  CHECK(mndw_core_history_events(test_core, MNDW_LIT("outages"),
                                 MNDW_LIT("from=1799996400000&to=1800003600000&types=down"), 0, &id) == MNDW_OK &&
        id == 4);
  guest(6);
  host(7);
  CHECK(str_is(expect_result(4, MNDW_OK).payload,
               "{\"series\":\"outages\",\"fromMs\":1799996400000,\"toMs\":1800003600000,\"events\":[{\"timeMs\":"
               "1800000000000,\"type\":\"down\"}],\"clock\":{\"anchored\":true}}"));

  CHECK(mndw_core_history_status(test_core, 0, &id) == MNDW_OK && id == 5);
  guest(8);
  host(9);
  CHECK(str_is(expect_result(5, MNDW_OK).payload,
               "{\"enabled\":true,\"anchored\":true,\"mainArea\":{\"usedBytes\":0,\"limitBytes\":16777216},\"dropped\":"
               "{\"samples\":0,\"keys\":0,\"events\":0,\"unplaced\":0}}"));
  quiet();
}

static void events_publish(void) {
  static const mndw_translation texts[] = {
      {MNDW_STR_INIT("en"), MNDW_STR_INIT("Backup failed: disk not found")},
      {MNDW_STR_INIT("pt-br"), MNDW_STR_INIT("Falha no backup: disco nao encontrado")},
  };
  uint64_t id = 0;
  greet();
  frames = fixture_frames("events-publish");

  CHECK(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"),
                                 MNDW_LIT("Backup failed: disk not found"), NULL, 0, 0, &id) == MNDW_OK &&
        id == 1);
  guest(0);
  host(1);
  CHECK(expect_result(1, MNDW_OK).message.len == 0);

  CHECK(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"),
                                 MNDW_LIT("Backup failed: disk not found"), texts, 2, 0, &id) == MNDW_OK &&
        id == 2);
  guest(2);
  host(3);
  CHECK(expect_result(2, MNDW_OK).message.len == 0);

  CHECK(mndw_core_events_publish(test_core, MNDW_LIT("Backup Failed"), MNDW_LIT("error"),
                                 MNDW_LIT("Backup failed: disk not found"), NULL, 0, 0, &id) == MNDW_OK &&
        id == 3);
  guest(4);
  host(5);
  CHECK(str_is(expect_result(3, MNDW_E_BAD_REQUEST).message,
               "bad_request: key must contain 1 to 64 lowercase ASCII letters and digits, start with a letter, and use "
               "single '.', '_' or '-' separators"));

  CHECK(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"),
                                 MNDW_LIT("Backup failed: disk not found"), NULL, 0, 0, &id) == MNDW_OK &&
        id == 4);
  guest(6);
  host(7);
  CHECK(str_is(expect_result(4, MNDW_E_LIMIT).message, "limit: plugin notice rate limit exceeded"));
  quiet();
}

static void capture_outputs(void) {
  static const mndw_str args[] = {MNDW_STR_INIT("--version")};
  uint64_t id = 0;
  mndw_process spec;
  memset(&spec, 0, sizeof spec);
  spec.path = (mndw_str)MNDW_STR_INIT("traceroute");
  spec.args = args;
  spec.arg_count = 1;
  greet();
  frames = fixture_frames("capture-outputs");
  CHECK(mndw_core_process_capture(test_core, &spec, 0, &id) == MNDW_OK && id == 1);
  guest(0);
  host(1);
  const mndw_event captured = expect_result(1, MNDW_OK);
  CHECK(captured.exit_code == 0 && captured.signal == 0 && captured.stdout_bytes == 10);
  CHECK(str_is(captured.payload, "version 1\nwarning\n"));
  quiet();
}

static void process_stream(void) {
  static const mndw_str args[] = {MNDW_STR_INIT("-n"), MNDW_STR_INIT("example.org")};
  uint64_t id = 0;
  mndw_process spec;
  memset(&spec, 0, sizeof spec);
  spec.path = (mndw_str)MNDW_STR_INIT("traceroute");
  spec.args = args;
  spec.arg_count = 2;
  spec.stdout_mode = MNDW_STDOUT_LINES;
  greet();
  frames = fixture_frames("process-stream");
  CHECK(mndw_core_process_start(test_core, &spec, 0x19245, &id) == MNDW_OK && id == 1);
  guest(0);
  host(1);
  const mndw_event started = expect_result(1, MNDW_OK);
  CHECK(started.sid == 1 && started.pid == 1 && started.tag == 0x19245);

  static const char *const lines[] = {"hop 1", "hop 2", ""};
  for (size_t index = 0; index < sizeof lines / sizeof lines[0]; index++) {
    host(index + 2);
    const mndw_event data = expect_event(MNDW_EV_STREAM_DATA);
    CHECK(data.sid == 1 && data.tag == 0x19245 && data.stream_kind == MNDW_STREAM_PROCESS);
    CHECK(data.data_kind == MNDW_DATA_OUTPUT && str_is(data.payload, lines[index]));
    guest(index + 5);
  }

  host(8);
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 0x19245 && closed.stream_kind == MNDW_STREAM_PROCESS);
  CHECK(closed.code == MNDW_OK && closed.reason == MNDW_CLOSE_EXIT && closed.exit_code == 0 && closed.signal == 0);
  CHECK(closed.dropped == 2 && str_is(closed.payload, "stderr tail"));
  quiet();
}

static void credit_per_message(void) {
  greet();
  frames = fixture_frames("credit-per-message");
  host(0);
  const mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == 1 && opened.sid == 1 && str_is(opened.route, "trace"));
  CHECK(mndw_core_ws_accept(test_core, opened.id, 100, 0x19246) == MNDW_OK);
  guest(1);

  static const char *const messages[] = {"0123456789", "abcdefghijkl"};
  for (size_t index = 0; index < sizeof messages / sizeof messages[0]; index++) {
    host(index + 2);
    const mndw_event data = expect_event_deferred(MNDW_EV_STREAM_DATA);
    CHECK(data.sid == 1 && data.tag == 0x19246 && data.stream_kind == MNDW_STREAM_WEBSOCKET);
    CHECK(data.data_kind == MNDW_DATA_TEXT && str_is(data.payload, messages[index]));
  }
  quiet();
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  guest(4);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  guest(5);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_E_STATE);
  quiet();
}

static void websocket_credits(void) {
  greet();
  frames = fixture_frames("websocket-credits");
  host(0);
  const mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == 1 && opened.sid == 1);
  CHECK(mndw_core_ws_accept(test_core, opened.id, 100, 0x19247) == MNDW_OK);
  guest(1);

  host(2);
  const mndw_event binary = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(binary.sid == 1 && binary.tag == 0x19247 && binary.stream_kind == MNDW_STREAM_WEBSOCKET);
  static const unsigned char binary_payload[] = {0, 0xff, 'A'};
  CHECK(binary.data_kind == MNDW_DATA_BINARY && binary.payload.len == sizeof binary_payload);
  CHECK(memcmp(binary.payload.ptr, binary_payload, sizeof binary_payload) == 0);
  host(3);
  const mndw_event text = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(text.sid == 1 && text.tag == 0x19247 && text.data_kind == MNDW_DATA_TEXT && str_is(text.payload, "hi"));
  guest(4);
  guest(5);

  host(6);
  const mndw_event empty = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(empty.sid == 1 && empty.tag == 0x19247 && empty.data_kind == MNDW_DATA_TEXT && empty.payload.len == 0);
  guest(7);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("ok")) == MNDW_OK);
  guest(8);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, MNDW_LIT("done")) == MNDW_OK);
  guest(9);
  quiet();
}

static void websocket_route_direction(void) {
  frames = fixture_frames("websocket-route-direction");
  host(0);
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);
  host(2);
  const mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == 1 && opened.sid == 1 && str_is(opened.route, "trace"));
  CHECK(mndw_core_ws_accept(test_core, opened.id, 65536, 0x19248) == MNDW_OK);
  guest(3);
  static unsigned char payload[204800];
  memset(payload, 'x', sizeof payload);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, payload, sizeof payload) == MNDW_OK);
  guest(4);
  quiet();
}

static void route_limits(void) {
  frames = fixture_frames("route-limits");
  host(0);
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);
  host(2);
  const mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == 1 && opened.sid == 1);
  CHECK(mndw_core_ws_accept(test_core, opened.id, 65536, 0x19249) == MNDW_OK);
  guest(3);
  host(4);
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 0x19249 && closed.stream_kind == MNDW_STREAM_WEBSOCKET);
  CHECK(closed.code == MNDW_OK && closed.close_code == 1009);
  quiet();
}

/* A document of exactly 1 MiB, the most a call carries. */
static const unsigned char *large_document(void) {
  static unsigned char document[1024 * 1024];
  memset(document, 'x', sizeof document);
  return document;
}

static void busy_payload(void) {
  uint64_t id = 0;
  greet();
  frames = fixture_frames("busy-payload");
  CHECK(mndw_core_storage_put(test_core, MNDW_LIT("state"), large_document(), 1024 * 1024, 0, &id) == MNDW_OK &&
        id == 1);
  guest(0);
  host(1);
  CHECK(str_is(expect_result(1, MNDW_E_BUSY).message, "guest call payload budget is full"));
  quiet();
}

static void large_call(void) {
  uint64_t id = 0;
  greet();
  frames = fixture_frames("large-call");
  CHECK(mndw_core_storage_put(test_core, MNDW_LIT("large"), large_document(), 1024 * 1024, 0, &id) == MNDW_OK &&
        id == 1);
  guest(0);
  host(1);
  CHECK(expect_result(1, MNDW_OK).payload.len == 0);
  quiet();
}

static void large_answer(void) {
  uint64_t id = 0;
  greet();
  frames = fixture_frames("large-answer");
  CHECK(mndw_core_rci_request(test_core, MNDW_LIT("router"), MNDW_LIT("POST"), MNDW_LIT("rci/show/version"), 0,
                              MNDW_LIT("{}"), 0, &id) == MNDW_OK &&
        id == 1);
  guest(0);
  host(1);
  const mndw_event answer = expect_result(1, MNDW_OK);
  CHECK(answer.status == 200 && answer.payload.len == 1024 * 1024 && answer.payload.ptr[answer.payload.len] == '\0');
  CHECK(answer.payload.ptr[0] == '1' && answer.payload.ptr[answer.payload.len - 1] == '1');
  quiet();
}

static void host_timers(void) {
  uint64_t id = 0;
  frames = fixture_frames("host-timers");
  host(0);
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);
  CHECK(mndw_core_timer_set(test_core, 1, 1000, 1000, 0, &id) == MNDW_OK && id == 1);
  guest(2);
  host(3);
  host(4);
  (void)expect_result(1, MNDW_OK);
  const mndw_event timer = expect_event(MNDW_EV_TIMER);
  CHECK(timer.id == 1 && timer.at_ms == 1000 && wire_header(timer, 4));
  CHECK(mndw_core_timer_cancel(test_core, 1, 0, &id) == MNDW_OK && id == 2);
  guest(5);
  host(6);
  CHECK(expect_result(2, MNDW_OK).timer_canceled == 1);
  (void)expect_event(MNDW_EV_NONE);
  quiet();
}

static void events_stream(void) {
  static const mndw_str wan[] = {MNDW_STR_INIT("wan")};
  static const mndw_str wifi[] = {MNDW_STR_INIT("wifi")};
  uint64_t id = 0;
  greet();
  frames = fixture_frames("events-stream");
  CHECK(mndw_core_events_subscribe(test_core, wan, 1, "missing", 7, 1, 0, &id) == MNDW_OK && id == 1);
  guest(0);
  host(1);
  const mndw_event started = expect_result(1, MNDW_OK);
  CHECK(started.sid == 1 && wire_header(started, 1));

  host(2);
  const mndw_event resync = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(resync.sid == 1 && resync.stream_kind == MNDW_STREAM_EVENTS);
  CHECK(resync.data_kind == MNDW_DATA_RESYNC && resync.reason == MNDW_RESYNC_CURSOR_EXPIRED);
  CHECK(str_is(resync.payload, "{\"reason\":\"cursor_expired\",\"type\":\"resync\"}"));
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  guest(3);

  host(4);
  const mndw_event first = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(first.sid == 1 && first.stream_kind == MNDW_STREAM_EVENTS && first.data_kind == MNDW_DATA_EVENT);
  CHECK(strstr(first.payload.ptr, "wan.connected") != NULL);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  guest(5);
  host(6);
  const mndw_event second = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(second.sid == 1 && second.data_kind == MNDW_DATA_EVENT);
  CHECK(strstr(second.payload.ptr, "\"future\":true") != NULL);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  guest(7);

  CHECK(mndw_core_events_subscribe(test_core, wifi, 1, NULL, 0, 1, 0, &id) == MNDW_OK && id == 2);
  guest(8);
  host(9);
  CHECK(expect_result(2, MNDW_E_NOT_PERMITTED).sid == 0);

  CHECK(mndw_core_events_unsubscribe(test_core, 1, 0, &id) == MNDW_OK && id == 3);
  guest(10);
  host(11);
  CHECK(expect_result(3, MNDW_OK).sid == 0);
  host(12);
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.stream_kind == MNDW_STREAM_EVENTS);
  CHECK(closed.reason == MNDW_CLOSE_EVENTS_UNSUBSCRIBED);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
}

static const struct {
  const char *name;
  void (*run)(void);
} DRIVERS[] = {
    {"busy-payload", busy_payload},
    {"cancel-call", cancel_call},
    {"capture-outputs", capture_outputs},
    {"credit-per-message", credit_per_message},
    {"diagnostics-unsupported", diagnostics_unsupported},
    {"events-publish", events_publish},
    {"events-stream", events_stream},
    {"handshake", handshake},
    {"history-calls", history_calls},
    {"host-timers", host_timers},
    {"http-call", http_call},
    {"large-answer", large_answer},
    {"large-call", large_call},
    {"ping", ping},
    {"process-stream", process_stream},
    {"rci-calls", rci_calls},
    {"route-limits", route_limits},
    {"shutdown-calls", shutdown_calls},
    {"storage-calls", storage_calls},
    {"unsupported-operation", unsupported_operation},
    {"websocket-credits", websocket_credits},
    {"websocket-route-direction", websocket_route_direction},
};

static const struct {
  const char *name;
  const char *reason;
} HOST_ONLY[] = {
    {"unknown-guest-operation", "the core has no call for an operation it does not know"},
    {"unknown-type", "guest sends a message type that the host never emits"},
};

static int known_fixture(const char *name) {
  for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
    if (strcmp(DRIVERS[index].name, name) == 0) { return 1; }
  }
  for (size_t index = 0; index < sizeof HOST_ONLY / sizeof HOST_ONLY[0]; index++) {
    if (strcmp(HOST_ONLY[index].name, name) == 0) { return 1; }
  }
  return 0;
}

/* One run of a driver with allocation k failing. A run that refused one ends in MNDW_E_MEMORY, wherever a CHECK first
 * saw it; one that refused none passes every CHECK. Destroy frees everything either way. Returns the count refused. */
static long sweep_once(void (*run)(void), long k) {
  jmp_buf escape;
  mndw_event event;
  const long live = test_live_allocations();
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  check_escape = &escape;
  test_fail_allocation(k, 0);
  volatile int escaped = 1;
  if (setjmp(escape) == 0) {
    run();
    escaped = 0;
  }
  const long refused = test_allocation_refused();
  check_escape = NULL;
  if (refused == 0 && escaped) {
    fprintf(stderr, "FAIL %s, allocation %ld of the sweep: line %d failed with no allocation refused [%s]\n", test_name,
            k, check_failed_line, mndw_core_error_text(test_core));
    exit(1);
  }
  if (refused > 0) { CHECK(mndw_core_next_event(test_core, &event) == MNDW_E_MEMORY); }
  mndw_core_destroy(test_core);
  test_core = NULL;
  CHECK(test_live_allocations() == live);
  return refused;
}

/* The driver with allocation k failing, for k = 0, 1, 2 and on until a run refuses none. */
static long sweep(void (*run)(void)) {
  long refused_total = 0;
  for (long k = 0;; k++) {
    CHECK(k < 100000);
    const long refused = sweep_once(run, k);
    if (refused == 0) { return refused_total; }
    refused_total += refused;
  }
}

static void basic_end(void) {
  test_name = "end before hello";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_core_ready(test_core) == MNDW_E_STATE);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  (void)expect_event(MNDW_EV_END);
  CHECK(expect_event(MNDW_EV_NONE).exit_code == -1);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(mndw_core_received(test_core, NULL, 1) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_received(test_core, NULL, 0) == MNDW_E_CLOSED);
  CHECK(mndw_core_ready(test_core) == MNDW_E_CLOSED);
  mndw_core_destroy(test_core);
  test_core = NULL;

  test_name = "end after ready";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  (void)expect_event(MNDW_EV_END);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

static void header_lookups(void) {
  /* Keys out of order, a space, and a number above 64 bits: what a re-serialized copy would change. */
  static const char header[] =
      "{\"t\":\"hello\", \"proto\":1,\"large\":18446744073709551615,\"big\":18446744073709551616,\"x\":[7]}";
  test_name = "header bytes and lookups";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  unsigned char frame[4 + sizeof header];
  CHECK(mndw_core_received(test_core, frame, frame_of(header, frame)) == MNDW_OK);
  mndw_event hello;
  CHECK(mndw_core_next_event(test_core, &hello) == MNDW_OK && hello.kind == MNDW_EV_HELLO);
  CHECK(hello.header.len == sizeof header - 1 && memcmp(hello.header.ptr, header, hello.header.len) == 0);
  CHECK(hello.header.ptr[hello.header.len] == '\0');
  int64_t value = 0;
  mndw_str text;
  CHECK(mndw_core_event_int(test_core, "/large", &value) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_int(test_core, "/big", &value) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_int(test_core, "/x/0", &value) == MNDW_OK && value == 7);
  /* An index past the end is absent on every target, also one that does not fit a 32-bit size_t. */
  CHECK(mndw_core_event_int(test_core, "/x/5000000000", &value) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_int(test_core, "/x/99999999999999999999", &value) == MNDW_E_NOT_FOUND);
  /* A pointer's syntax is checked whole: past a key that is absent, and on an event without a header. */
  CHECK(mndw_core_event_str(test_core, "/absent/~2", &text) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_next_event(test_core, &hello) == MNDW_OK && hello.kind == MNDW_EV_NONE);
  CHECK(mndw_core_event_str(test_core, "t", &text) == MNDW_E_ARGUMENT);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

void replay_test(void) {
  static const size_t chunks[] = {0, 7, 1};
  mndw_status status = mndw_core_create(MNDW_CORE_ABI + 1, &test_core);
  CHECK(status == MNDW_E_ABI && test_core == NULL);
  for (size_t mode = 0; mode < sizeof chunks / sizeof chunks[0]; mode++) {
    chunk = chunks[mode];
    for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
      CHECK(DRIVERS[index].run != NULL);
      test_name = DRIVERS[index].name;
      CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
      DRIVERS[index].run();
      mndw_core_destroy(test_core);
      test_core = NULL;
    }
    basic_end();
  }

  chunk = 0;
  long refused = 0;
  for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
    CHECK(DRIVERS[index].run != NULL);
    test_name = DRIVERS[index].name;
    refused += sweep(DRIVERS[index].run);
  }
  printf("replay under the failing allocator: %ld refused allocations\n", refused);

  size_t count = 0;
  const char *const *names = fixture_names(&count);
  for (size_t index = 0; index < count; index++) {
    test_name = names[index];
    CHECK(known_fixture(names[index]));
  }
  for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
    CHECK(DRIVERS[index].run != NULL);
    test_name = DRIVERS[index].name;
    CHECK(fixture_frames(DRIVERS[index].name) != NULL);
  }
  for (size_t index = 0; index < sizeof HOST_ONLY / sizeof HOST_ONLY[0]; index++) {
    test_name = HOST_ONLY[index].name;
    CHECK(fixture_frames(HOST_ONLY[index].name) != NULL);
  }
  printf("replay: %zu driven, %zu host-only\n", sizeof DRIVERS / sizeof DRIVERS[0],
         sizeof HOST_ONLY / sizeof HOST_ONLY[0]);
  header_lookups();
}
