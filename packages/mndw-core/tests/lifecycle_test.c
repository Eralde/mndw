#include <stdio.h>
#include <string.h>

#include "check.h"

static void begin(const char *name) {
  test_name = name;
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
}

static void finish(void) {
  mndw_core_destroy(test_core);
  test_core = NULL;
}

static mndw_event pending_ws_open(uint64_t id, uint64_t sid) {
  char header[256];
  snprintf(header, sizeof header,
           "{\"headers\":{},\"id\":%llu,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\","
           "\"route\":\"r\",\"sid\":%llu,\"t\":\"call\"}",
           (unsigned long long)id, (unsigned long long)sid);
  feed_header(header);
  mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == id && opened.sid == sid);
  return opened;
}

static void cancel_host_call(uint64_t id) {
  char header[256];
  snprintf(header, sizeof header, "{\"id\":%llu,\"t\":\"cancel\"}", (unsigned long long)id);
  feed_header(header);
  snprintf(header, sizeof header, "{\"code\":\"canceled\",\"id\":%llu,\"message\":\"request canceled\",\"t\":\"err\"}",
           (unsigned long long)id);
  expect_header(header);
  CHECK(expect_event(MNDW_EV_CANCELED).id == id);
}

static uint64_t start_process_with_id(uint64_t expected_id, uint64_t tag) {
  mndw_process spec;
  memset(&spec, 0, sizeof spec);
  spec.path = (mndw_str)MNDW_STR_INIT("sleep");
  spec.stdout_mode = MNDW_STDOUT_DISCARD;
  uint64_t id = 0;
  CHECK(mndw_core_process_start(test_core, &spec, tag, &id) == MNDW_OK && id == expected_id);
  char header[256];
  snprintf(header, sizeof header,
           "{\"args\":[],\"id\":%llu,\"op\":\"process.start\",\"path\":\"sleep\",\"scope\":\"plugin\","
           "\"stdout\":\"discard\",\"t\":\"call\"}",
           (unsigned long long)expected_id);
  expect_header(header);
  return id;
}

static uint64_t start_process(uint64_t tag) { return start_process_with_id(1, tag); }

static void process_start_without_positive_sid_returns_error(void) {
  static const char *const answers[] = {"{\"id\":1,\"t\":\"ok\"}", "{\"id\":1,\"sid\":0,\"t\":\"ok\"}",
                                        "{\"id\":1,\"sid\":1.0,\"t\":\"ok\"}", "{\"id\":1,\"sid\":\"1\",\"t\":\"ok\"}",
                                        "{\"id\":1,\"sid\":-1,\"t\":\"ok\"}"};
  for (size_t index = 0; index < sizeof answers / sizeof answers[0]; index++) {
    begin("process.start ok without a positive integer sid becomes an error result");
    (void)start_process(44);
    feed_header(answers[index]);
    const mndw_event result = expect_result(1, MNDW_E_INTERNAL);
    CHECK(result.sid == 0 && result.tag == 44);
    CHECK(str_is(result.message, "process.start ok had no positive sid"));
    feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "x", 1);
    expect_dropped(2, "data or close for a sid the core does not hold");
    CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
    quiet();
    finish();
  }
}

static void process_start_reused_sid_returns_error(void) {
  begin("process.start ok reusing a held sid becomes an error result");
  (void)start_process_with_id(1, 44);
  feed_header("{\"id\":1,\"pid\":7,\"sid\":1,\"t\":\"ok\"}");
  const mndw_event first = expect_result(1, MNDW_OK);
  CHECK(first.sid == 1 && first.tag == 44);

  (void)start_process_with_id(2, 55);
  feed_header("{\"id\":2,\"pid\":8,\"sid\":1,\"t\":\"ok\"}");
  const mndw_event duplicate = expect_result(2, MNDW_E_INTERNAL);
  CHECK(duplicate.sid == 0 && duplicate.tag == 55);
  CHECK(str_is(duplicate.message, "process.start ok reused a held sid"));
  expect_dropped(1, "process.start ok reused a held sid");

  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "x", 1);
  const mndw_event data = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(data.sid == 1 && data.tag == 44 && data.stream_kind == MNDW_STREAM_PROCESS);
  expect_header("{\"bytes\":65,\"sid\":1,\"t\":\"credit\"}");
  expect_dropped(1, "process.start ok reused a held sid");
  quiet();
  finish();
}

static void second_shutdown_is_dropped(void) {
  begin("a second shutdown is counted");
  feed_header("{\"deadlineMs\":1000,\"t\":\"shutdown\"}");
  CHECK(expect_event(MNDW_EV_SHUTDOWN).deadline_ms == 1000);
  feed_header("{\"deadlineMs\":2000,\"t\":\"shutdown\"}");
  expect_dropped(1, "a second shutdown");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
  finish();
}

static void shutdown_reason_is_preserved_and_defaults_to_stop(void) {
  begin("shutdown reason preserves known values and defaults missing or unknown values");
  feed_header("{\"deadlineMs\":1000,\"reason\":\"remove\",\"t\":\"shutdown\"}");
  CHECK(str_is(expect_event(MNDW_EV_SHUTDOWN).shutdown_reason, "remove"));
  quiet();
  finish();

  begin("shutdown without a reason defaults to stop");
  feed_header("{\"deadlineMs\":1000,\"t\":\"shutdown\"}");
  CHECK(str_is(expect_event(MNDW_EV_SHUTDOWN).shutdown_reason, "stop"));
  quiet();
  finish();

  begin("unknown shutdown reason defaults to stop");
  feed_header("{\"deadlineMs\":1000,\"reason\":\"future-value\",\"t\":\"shutdown\"}");
  CHECK(str_is(expect_event(MNDW_EV_SHUTDOWN).shutdown_reason, "stop"));
  quiet();
  finish();
}

static void host_requests_after_shutdown_are_dropped(void) {
  static const char *const requests[] = {
      "{\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"r\",\"t\":\"call\"}",
      "{\"headers\":{},\"id\":1,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\","
      "\"route\":\"r\",\"sid\":1,\"t\":\"call\"}"};
  for (size_t index = 0; index < sizeof requests / sizeof requests[0]; index++) {
    begin("HTTP and WebSocket requests after shutdown are counted");
    feed_header("{\"deadlineMs\":1000,\"t\":\"shutdown\"}");
    (void)expect_event(MNDW_EV_SHUTDOWN);
    feed_header(requests[index]);
    expect_dropped(1, "a new host request after shutdown");
    CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
    quiet();
    finish();
  }
}

static void process_close_with_invalid_reason_is_counted(void) {
  begin("process close with invalid reason is counted");
  (void)start_process(44);
  feed_header("{\"id\":1,\"pid\":7,\"sid\":1,\"t\":\"ok\"}");
  CHECK(expect_result(1, MNDW_OK).sid == 1);
  feed_header("{\"reason\":\"unexpected\",\"sid\":1,\"t\":\"close\"}");
  expect_dropped(1, "a process close with an invalid reason");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
  finish();
}

static void shutdown_closes_only_websockets(void) {
  begin("shutdown closes WebSockets and keeps process streams and calls");
  (void)accept_websocket(1, 1, 100, 11);
  (void)start_process(22);
  feed_header("{\"id\":1,\"pid\":7,\"sid\":2,\"t\":\"ok\"}");
  const mndw_event started = expect_result(1, MNDW_OK);
  CHECK(started.sid == 2 && started.tag == 22);

  feed_header("{\"deadlineMs\":5000,\"t\":\"shutdown\"}");
  const mndw_event websocket_closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(websocket_closed.sid == 1 && websocket_closed.tag == 11);
  CHECK(websocket_closed.stream_kind == MNDW_STREAM_WEBSOCKET && websocket_closed.code == MNDW_E_CLOSED);
  CHECK(websocket_closed.close_code == 1012);
  CHECK(expect_event(MNDW_EV_SHUTDOWN).deadline_ms == 5000);

  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "late", 4);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("late")) == MNDW_OK);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  uint64_t stop_id = 0;
  CHECK(mndw_core_process_stop(test_core, 2, 0, 33, &stop_id) == MNDW_OK && stop_id == 2);
  expect_header("{\"graceMs\":0,\"id\":2,\"op\":\"process.stop\",\"sid\":2,\"t\":\"call\"}");
  feed_header("{\"id\":2,\"t\":\"ok\"}");
  CHECK(expect_result(2, MNDW_OK).tag == 33);

  feed_payload("{\"sid\":2,\"t\":\"data\"}", "out", 3);
  const mndw_event output = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(output.sid == 2 && output.tag == 22 && output.stream_kind == MNDW_STREAM_PROCESS);
  CHECK(output.data_kind == MNDW_DATA_OUTPUT && str_is(output.payload, "out"));
  expect_header("{\"bytes\":67,\"sid\":2,\"t\":\"credit\"}");
  feed_header("{\"dropped\":0,\"exitCode\":0,\"reason\":\"exit\",\"sid\":2,\"t\":\"close\"}");
  const mndw_event process_closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(process_closed.sid == 2 && process_closed.tag == 22 && process_closed.stream_kind == MNDW_STREAM_PROCESS);
  expect_no_drops();
  quiet();
  finish();
}

static void shutdown_can_precede_ready(void) {
  test_name = "shutdown before ready";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  (void)expect_event(MNDW_EV_HELLO);
  feed_header("{\"deadlineMs\":5000,\"t\":\"shutdown\"}");
  CHECK(expect_event(MNDW_EV_SHUTDOWN).deadline_ms == 5000);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  finish();
}

static void canceled_ws_open_accept_gets_one_tagged_close(void) {
  begin("dropped ws_accept carries host close code and tag");
  (void)pending_ws_open(1, 1);
  cancel_host_call(1);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(mndw_core_ws_accept(test_core, 1, 100, 77) == MNDW_OK);
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 77 && closed.stream_kind == MNDW_STREAM_WEBSOCKET);
  CHECK(closed.code == MNDW_E_CANCELED && closed.close_code == 1000);
  feed_header("{\"code\":1001,\"sid\":1,\"t\":\"close\"}");
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "late", 4);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  uint64_t count = 1;
  mndw_str last = {NULL, 0};
  CHECK(mndw_core_dropped(test_core, &count, &last) == MNDW_OK && count == 0);
  quiet();
  finish();
}

static void canceled_ws_open_accept_without_host_close_uses_abnormal_code(void) {
  begin("dropped ws_accept without host close uses 1006");
  (void)pending_ws_open(1, 1);
  cancel_host_call(1);
  CHECK(mndw_core_ws_accept(test_core, 1, 100, 77) == MNDW_OK);
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 77 && closed.stream_kind == MNDW_STREAM_WEBSOCKET);
  CHECK(closed.code == MNDW_E_CANCELED && closed.close_code == 1006);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  expect_no_drops();
  quiet();
  finish();
}

static void canceled_ws_open_stream_calls_are_race_safe(void) {
  begin("stream calls after canceled ws.open are ignored");
  (void)pending_ws_open(1, 1);
  cancel_host_call(1);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("late")) == MNDW_OK);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, MNDW_LIT("late")) == MNDW_OK);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  expect_no_drops();
  quiet();
  finish();
}

static void canceled_ws_open_refuse_has_no_close(void) {
  begin("dropped ws_refuse has no stream close");
  (void)pending_ws_open(1, 1);
  cancel_host_call(1);
  CHECK(mndw_core_ws_refuse(test_core, 1, 403, MNDW_LIT("no")) == MNDW_OK);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  expect_no_drops();
  quiet();
  finish();
}

static void end_closes_every_held_item_in_order(void) {
  begin("END closes host calls guest calls and streams before END");
  feed_header("{\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"r\",\"t\":\"call\"}");
  CHECK(expect_event(MNDW_EV_HTTP_REQUEST).id == 1);
  (void)accept_websocket(2, 1, 100, 10);
  (void)pending_ws_open(3, 3);
  (void)start_process(12);
  feed_header("{\"id\":1,\"pid\":7,\"sid\":2,\"t\":\"ok\"}");
  CHECK(expect_result(1, MNDW_OK).tag == 12);
  uint64_t pending_id = 0;
  CHECK(mndw_core_storage_list(test_core, 20, &pending_id) == MNDW_OK && pending_id == 2);
  expect_header("{\"id\":2,\"op\":\"storage.list\",\"t\":\"call\"}");

  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(expect_event(MNDW_EV_CANCELED).id == 1);
  CHECK(expect_event(MNDW_EV_CANCELED).id == 3);
  const mndw_event result = expect_result(2, MNDW_E_CLOSED);
  CHECK(result.tag == 20);
  const mndw_event websocket_closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(websocket_closed.sid == 1 && websocket_closed.tag == 10 &&
        websocket_closed.stream_kind == MNDW_STREAM_WEBSOCKET);
  CHECK(websocket_closed.code == MNDW_E_CLOSED && websocket_closed.close_code == 1006);
  const mndw_event process_closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(process_closed.sid == 2 && process_closed.tag == 12 && process_closed.stream_kind == MNDW_STREAM_PROCESS);
  CHECK(process_closed.code == MNDW_E_CLOSED && process_closed.reason == 0);
  CHECK(expect_event(MNDW_EV_END).kind == MNDW_EV_END);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, NULL, 0) == MNDW_E_CLOSED);
  CHECK(mndw_core_storage_list(test_core, 21, &pending_id) == MNDW_E_CLOSED && pending_id == 0);
  quiet();
  finish();
}

void lifecycle_test(void) {
  process_start_without_positive_sid_returns_error();
  process_start_reused_sid_returns_error();
  shutdown_reason_is_preserved_and_defaults_to_stop();
  second_shutdown_is_dropped();
  host_requests_after_shutdown_are_dropped();
  process_close_with_invalid_reason_is_counted();
  shutdown_closes_only_websockets();
  shutdown_can_precede_ready();
  canceled_ws_open_accept_gets_one_tagged_close();
  canceled_ws_open_accept_without_host_close_uses_abnormal_code();
  canceled_ws_open_stream_calls_are_race_safe();
  canceled_ws_open_refuse_has_no_close();
  end_closes_every_held_item_in_order();
}
