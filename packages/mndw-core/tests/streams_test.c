#include <stdio.h>
#include <string.h>

#include "check.h"

long test_live_allocations(void);
void test_fail_allocation(long index, int every_later);
long test_allocation_refused(void);

static mndw_event expect_event_deferred(uint32_t kind) {
  mndw_event event;
  CHECK(mndw_core_next_event_deferred(test_core, &event) == MNDW_OK);
  CHECK(event.kind == kind);
  return event;
}

static void begin(const char *name) {
  test_name = name;
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
}

static void finish(void) {
  mndw_core_destroy(test_core);
  test_core = NULL;
}

static void output_lanes_take_turns_after_control(void) {
  begin("stream output lanes: control first and streams take turns");
  (void)accept_websocket(1, 1, 100, 11);
  (void)accept_websocket(2, 2, 100, 22);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("a1")) == MNDW_OK);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("a2")) == MNDW_OK);
  CHECK(mndw_core_ws_send(test_core, 2, MNDW_DATA_TEXT, MNDW_LIT("b1")) == MNDW_OK);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, MNDW_LIT("done")) == MNDW_OK);
  expect_wire_frame("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "a1", 2);
  feed_header("{\"id\":3,\"op\":\"ping\",\"t\":\"call\"}");
  expect_header("{\"id\":3,\"t\":\"ok\"}");
  expect_wire_frame("{\"kind\":\"text\",\"sid\":2,\"t\":\"data\"}", "b1", 2);
  expect_wire_frame("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "a2", 2);
  expect_header("{\"code\":1000,\"reason\":\"done\",\"sid\":1,\"t\":\"close\"}");
  quiet();
  finish();
}

static void host_close_discards_queued_stream_output(void) {
  begin("host close drops queued WebSocket output");
  (void)accept_websocket(1, 1, 100, 11);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("queued")) == MNDW_OK);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 11 && closed.close_code == 1000);
  quiet();
  expect_no_drops();
  finish();
}

static void shutdown_discards_queued_stream_output(void) {
  begin("shutdown drops queued WebSocket output");
  (void)accept_websocket(1, 1, 100, 11);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("queued")) == MNDW_OK);
  feed_header("{\"deadlineMs\":1000,\"t\":\"shutdown\"}");
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 11 && closed.close_code == 1012);
  CHECK(expect_event(MNDW_EV_SHUTDOWN).deadline_ms == 1000);
  quiet();
  expect_no_drops();
  finish();
}

static void own_close_discards_queued_stream_events(void) {
  begin("ws_close after host close drops queued events");
  (void)accept_websocket(1, 1, 100, 11);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "lost", 4);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("late")) == MNDW_OK);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, NULL, 0) == MNDW_OK);
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  expect_no_drops();
  quiet();
  finish();
}

static void own_close_drops_late_frames_without_affecting_other_stream(void) {
  begin("own ws_close drops its events and late close only");
  (void)accept_websocket(1, 1, 100, 11);
  (void)accept_websocket(2, 2, 100, 22);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "lost", 4);
  feed_payload("{\"kind\":\"text\",\"sid\":2,\"t\":\"data\"}", "kept", 4);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, NULL, 0) == MNDW_OK);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  const mndw_event kept = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(kept.sid == 2 && kept.tag == 22 && str_is(kept.payload, "kept"));
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  expect_header("{\"bytes\":68,\"sid\":2,\"t\":\"credit\"}");
  expect_no_drops();
  quiet();
  finish();
}

static void own_close_makes_later_api_calls_state_errors(void) {
  begin("ws_close then host frames are silent");
  (void)accept_websocket(1, 1, 100, 11);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, NULL, 0) == MNDW_OK);
  expect_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, MNDW_LIT("late")) == MNDW_E_STATE);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, NULL, 0) == MNDW_E_STATE);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "late", 4);
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  expect_no_drops();
  quiet();
  finish();
}

static void unknown_sid_frames_are_counted(void) {
  begin("stream frames for an unknown sid are counted");
  feed_payload("{\"kind\":\"text\",\"sid\":9,\"t\":\"data\"}", "x", 1);
  feed_header("{\"code\":1000,\"sid\":10,\"t\":\"close\"}");
  expect_dropped(2, "data or close for a sid the core does not hold");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
  finish();
}

static void never_held_sid_below_a_later_sid_is_counted(void) {
  begin("an unheld sid below a later host sid is counted");
  feed_header(
      "{\"headers\":{},\"id\":1,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\","
      "\"route\":\"r\",\"sid\":1,\"t\":\"call\"}");
  const mndw_event refused = expect_event(MNDW_EV_WS_OPEN);
  CHECK(refused.id == 1 && refused.sid == 1);
  CHECK(mndw_core_ws_refuse(test_core, 1, 404, MNDW_LIT("no")) == MNDW_OK);
  expect_header("{\"code\":\"not_permitted\",\"id\":1,\"message\":\"no\",\"status\":404,\"t\":\"err\"}");

  feed_header(
      "{\"headers\":{},\"id\":2,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\","
      "\"route\":\"r\",\"sid\":3,\"t\":\"call\"}");
  const mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == 2 && opened.sid == 3);
  CHECK(mndw_core_ws_accept(test_core, 2, 100, 33) == MNDW_OK);
  expect_header("{\"id\":2,\"t\":\"ok\",\"window\":100}");

  feed_payload("{\"kind\":\"text\",\"sid\":2,\"t\":\"data\"}", "x", 1);
  expect_dropped(1, "data or close for a sid the core does not hold");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
  finish();
}

static void websocket_open_reused_sid_is_counted(void) {
  begin("ws.open reusing a held sid is counted");
  (void)accept_websocket(1, 1, 100, 11);
  feed_header(
      "{\"headers\":{},\"id\":2,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\","
      "\"route\":\"r\",\"sid\":1,\"t\":\"call\"}");
  expect_dropped(1, "a ws.open reuses a recent sid");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
  finish();
}

static void websocket_data_with_invalid_kind_is_counted(void) {
  begin("WebSocket data with invalid kind is counted");
  (void)accept_websocket(1, 1, 100, 11);
  feed_payload("{\"kind\":\"textual\",\"sid\":1,\"t\":\"data\"}", "x", 1);
  expect_dropped(1, "a WebSocket data frame with an invalid kind");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  quiet();
  finish();
}

static void host_close_defaults_missing_or_negative_code(void) {
  static const char *const close_headers[] = {"{\"sid\":1,\"t\":\"close\"}", "{\"code\":-1,\"sid\":1,\"t\":\"close\"}"};
  for (size_t index = 0; index < sizeof close_headers / sizeof close_headers[0]; index++) {
    begin("host WebSocket close defaults missing or negative code to 1006");
    (void)accept_websocket(1, 1, 100, 11);
    feed_header(close_headers[index]);
    const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
    CHECK(closed.sid == 1 && closed.tag == 11 && closed.close_code == 1006);
    expect_no_drops();
    quiet();
    finish();
  }
}

static void ws_close_validates_allowed_codes(void) {
  static const struct {
    uint32_t code;
    mndw_status expected;
  } cases[] = {{1000, MNDW_OK}, {1012, MNDW_OK}, {4000, MNDW_OK}, {4999, MNDW_OK}, {5000, MNDW_E_ARGUMENT}};
  for (size_t index = 0; index < sizeof cases / sizeof cases[0]; index++) {
    begin("ws_close accepts listed and 4000-4999 codes only");
    (void)accept_websocket(1, 1, 100, 11);
    CHECK(mndw_core_ws_close(test_core, 1, cases[index].code, NULL, 0) == cases[index].expected);
    if (cases[index].expected == MNDW_OK) {
      char header[128];
      snprintf(header, sizeof header, "{\"code\":%u,\"sid\":1,\"t\":\"close\"}", cases[index].code);
      expect_header(header);
    } else {
      quiet();
    }
    finish();
  }
}

static void ws_close_validates_utf8_boundaries(void) {
  static const char valid_four_byte[] = "\xf0\x9f\x98\x80";
  static const char overlong_c0[] = "\xc0\x80";
  static const char overlong_c1[] = "\xc1\xbf";
  static const char surrogate[] = "\xed\xa0\x80";
  static const char above_unicode_max[] = "\xf4\x90\x80\x80";
  static const struct {
    const char *reason;
    size_t len;
    mndw_status expected;
  } cases[] = {{valid_four_byte, sizeof valid_four_byte - 1, MNDW_OK},
               {overlong_c0, sizeof overlong_c0 - 1, MNDW_E_ARGUMENT},
               {overlong_c1, sizeof overlong_c1 - 1, MNDW_E_ARGUMENT},
               {surrogate, sizeof surrogate - 1, MNDW_E_ARGUMENT},
               {above_unicode_max, sizeof above_unicode_max - 1, MNDW_E_ARGUMENT}};
  for (size_t index = 0; index < sizeof cases / sizeof cases[0]; index++) {
    begin("ws_close validates UTF-8 scalar values");
    (void)accept_websocket(1, 1, 100, 11);
    const mndw_status status = mndw_core_ws_close(test_core, 1, 1000, cases[index].reason, cases[index].len);
    CHECK(status == cases[index].expected);
    if (cases[index].expected == MNDW_OK) {
      discard_output();
    } else {
      CHECK(strcmp(mndw_core_error_text(test_core), "WebSocket close reason is not UTF-8") == 0);
      quiet();
    }
    finish();
  }
}

static void ws_send_rejects_payload_above_four_mib(void) {
  static unsigned char payload[4 * 1024 * 1024 + 1];
  begin("ws_send rejects a payload above 4 MiB");
  (void)accept_websocket(1, 1, 100, 11);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_BINARY, payload, sizeof payload) == MNDW_E_LIMIT);
  quiet();
  finish();
}

static void ws_close_validates_code_reason_and_size(void) {
  static const char invalid_utf8[] = "\xc3(";
  static const char long_reason[124] = {0};
  begin("ws_close argument checks");
  (void)accept_websocket(1, 1, 100, 11);
  CHECK(mndw_core_ws_close(test_core, 1, 1006, NULL, 0) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, long_reason, sizeof long_reason) == MNDW_E_LIMIT);
  CHECK(mndw_core_ws_close(test_core, 1, 1000, invalid_utf8, sizeof invalid_utf8 - 1) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_OUTPUT, NULL, 0) == MNDW_E_ARGUMENT);
  quiet();
  finish();
}

static long live_allocations_after_websocket_closes(int deferred) {
  begin(deferred ? "deferred close allocation baseline" : "automatic close allocation baseline");
  for (uint64_t sid = 1; sid <= 8; sid++) {
    (void)accept_websocket(sid, sid, 100, sid);
    char data_header[128];
    snprintf(data_header, sizeof data_header, "{\"kind\":\"text\",\"sid\":%llu,\"t\":\"data\"}",
             (unsigned long long)sid);
    feed_payload(data_header, "unread", 6);
    mndw_event data;
    CHECK((deferred ? mndw_core_next_event_deferred(test_core, &data) : mndw_core_next_event(test_core, &data)) ==
          MNDW_OK);
    CHECK(data.kind == MNDW_EV_STREAM_DATA && data.sid == sid && str_is(data.payload, "unread"));
    if (!deferred) {
      char credit_header[128];
      snprintf(credit_header, sizeof credit_header, "{\"bytes\":70,\"sid\":%llu,\"t\":\"credit\"}",
               (unsigned long long)sid);
      expect_header(credit_header);
    }
    CHECK(mndw_core_ws_close(test_core, sid, 1000, NULL, 0) == MNDW_OK);

    char close_header[128];
    snprintf(close_header, sizeof close_header, "{\"code\":1000,\"sid\":%llu,\"t\":\"close\"}",
             (unsigned long long)sid);
    expect_header(close_header);
    CHECK(mndw_core_next_event_deferred(test_core, &data) == MNDW_OK && data.kind == MNDW_EV_NONE);
  }

  const long allocations = test_live_allocations();
  finish();
  return allocations;
}

static void deferred_credit_records_do_not_retain_allocations_after_close(void) {
  const long allocations_before = test_live_allocations();
  const long automatic = live_allocations_after_websocket_closes(0);
  const long deferred = live_allocations_after_websocket_closes(1);
  CHECK(automatic == deferred);
  CHECK(test_live_allocations() == allocations_before);
}

static void deferred_stream_credit_tracks_delivered_messages(void) {
  begin("deferred credit follows delivered WebSocket messages");
  CHECK(mndw_core_stream_consumed(test_core, 0) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_E_STATE);
  (void)accept_websocket(1, 1, 100, 11);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "one", 3);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "", 0);

  mndw_event first;
  mndw_event empty;
  CHECK(mndw_core_next_event_deferred(test_core, &first) == MNDW_OK);
  CHECK(first.kind == MNDW_EV_STREAM_DATA && first.sid == 1 && first.tag == 11);
  CHECK(str_is(first.payload, "one"));
  CHECK(mndw_core_next_event_deferred(test_core, &empty) == MNDW_OK);
  CHECK(empty.kind == MNDW_EV_STREAM_DATA && empty.sid == 1 && empty.payload.len == 0);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  expect_header("{\"bytes\":67,\"sid\":1,\"t\":\"credit\"}");
  feed_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.tag == 11 && closed.close_code == 1000);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  quiet();
  finish();
}

static void deferred_credit_records_are_discarded_on_plugin_close(void) {
  begin("deferred credit records are discarded on plugin close");
  (void)accept_websocket(1, 1, 100, 11);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "unread", 6);
  const mndw_event data = expect_event_deferred(MNDW_EV_STREAM_DATA);
  CHECK(data.sid == 1 && str_is(data.payload, "unread"));
  CHECK(mndw_core_ws_close(test_core, 1, 1000, NULL, 0) == MNDW_OK);
  expect_header("{\"code\":1000,\"sid\":1,\"t\":\"close\"}");
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  quiet();
  finish();
}

static void deferred_credit_records_are_discarded_on_shutdown(void) {
  begin("deferred credit records are discarded on shutdown");
  (void)accept_websocket(1, 1, 100, 11);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "unread", 6);
  (void)expect_event_deferred(MNDW_EV_STREAM_DATA);
  feed_header("{\"deadlineMs\":1000,\"t\":\"shutdown\"}");
  const mndw_event closed = expect_event_deferred(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.close_code == 1012);
  CHECK(expect_event_deferred(MNDW_EV_SHUTDOWN).kind == MNDW_EV_SHUTDOWN);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  quiet();
  finish();
}

static uint64_t start_events_stream(uint64_t sid);

static void events_stream_credit_and_unsubscribe_are_explicit(void) {
  static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
  static const char started_payload[] = "{\"type\":\"resync\",\"reason\":\"started\"}";
  uint64_t call_id = 0;
  begin("events stream credit and unsubscribe are explicit");
  CHECK(mndw_core_events_unsubscribe(test_core, 0, 0, &call_id) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_events_unsubscribe(test_core, 1, 0, &call_id) == MNDW_E_STATE);
  (void)accept_websocket(1, 1, 100, 11);
  CHECK(mndw_core_events_unsubscribe(test_core, 1, 0, &call_id) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_events_subscribe(test_core, topics, 1, NULL, 0, 100, 0, &call_id) == MNDW_OK && call_id == 1);
  expect_header("{\"id\":1,\"op\":\"events.subscribe\",\"t\":\"call\",\"topics\":[\"wan\"],\"window\":100}");
  feed_header("{\"id\":1,\"sid\":2,\"t\":\"ok\",\"topics\":[\"wan\"]}");
  const mndw_event subscribed = expect_result(1, MNDW_OK);
  CHECK(subscribed.sid == 2);

  feed_payload("{\"sid\":2,\"t\":\"data\"}", started_payload, sizeof started_payload - 1);
  const mndw_event started = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(started.sid == 2 && started.stream_kind == MNDW_STREAM_EVENTS);
  CHECK(started.data_kind == MNDW_DATA_RESYNC && started.reason == MNDW_RESYNC_STARTED);
  quiet();
  CHECK(mndw_core_stream_consumed(test_core, 2) == MNDW_OK);
  expect_header("{\"bytes\":100,\"sid\":2,\"t\":\"credit\"}");

  CHECK(mndw_core_events_unsubscribe(test_core, 2, 0, &call_id) == MNDW_OK && call_id == 2);
  CHECK(mndw_core_events_unsubscribe(test_core, 2, 0, &call_id) == MNDW_E_STATE);
  expect_header("{\"id\":2,\"op\":\"events.unsubscribe\",\"sid\":2,\"t\":\"call\"}");
  feed_header("{\"id\":2,\"t\":\"ok\"}");
  CHECK(expect_result(2, MNDW_OK).sid == 0);
  feed_header("{\"reason\":\"unsubscribed\",\"sid\":2,\"t\":\"close\"}");
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 2 && closed.reason == MNDW_CLOSE_EVENTS_UNSUBSCRIBED);
  CHECK(mndw_core_stream_consumed(test_core, 2) == MNDW_OK);
  expect_no_drops();
  quiet();

  CHECK(start_events_stream(3) == 3);
  CHECK(mndw_core_events_unsubscribe(test_core, 3, 0, &call_id) == MNDW_OK && call_id == 4);
  expect_header("{\"id\":4,\"op\":\"events.unsubscribe\",\"sid\":3,\"t\":\"call\"}");
  feed_header("{\"id\":4,\"t\":\"ok\"}");
  CHECK(expect_result(4, MNDW_OK).sid == 0);
  feed_header("{\"reason\":\"unsubscribed\",\"sid\":3,\"t\":\"close\"}");
  CHECK(expect_event(MNDW_EV_STREAM_CLOSED).sid == 3);
  finish();
}

static uint64_t start_events_stream(uint64_t sid) {
  static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
  uint64_t call_id = 0;
  CHECK(mndw_core_events_subscribe(test_core, topics, 1, NULL, 0, 1, 0, &call_id) == MNDW_OK);
  char call_header[128];
  snprintf(call_header, sizeof call_header,
           "{\"id\":%llu,\"op\":\"events.subscribe\",\"t\":\"call\",\"topics\":[\"wan\"],\"window\":1}",
           (unsigned long long)call_id);
  expect_header(call_header);
  char answer[128];
  snprintf(answer, sizeof answer, "{\"id\":%llu,\"sid\":%llu,\"t\":\"ok\",\"topics\":[\"wan\"]}",
           (unsigned long long)call_id, (unsigned long long)sid);
  feed_header(answer);
  CHECK(expect_result(call_id, MNDW_OK).sid == sid);
  return sid;
}

static void events_drop_invalid_items_and_return_credit(void) {
  static const struct {
    const char *payload;
    const char *reason;
  } invalid[] = {
      {"{\"type\":\"future\"}", "an events data frame with an invalid item type"},
      {"{\"type\":\"event\",\"event\":null}", "an events item without an event object"},
      {"{\"type\":\"event\",\"event\":{\"payload\":[]}}", "an events event with a non-object payload"},
      {"{\"type\":\"resync\",\"reason\":\"future\"}", "an events resync item with an invalid reason"},
      {"[]", "an events data frame without an object item"},
  };
  begin("invalid events items are dropped and credited");
  const uint64_t sid = start_events_stream(2);
  for (size_t index = 0; index < sizeof invalid / sizeof invalid[0]; index++) {
    feed_payload("{\"sid\":2,\"t\":\"data\"}", invalid[index].payload, strlen(invalid[index].payload));
    expect_dropped(index + 1, invalid[index].reason);
    char credit[128];
    snprintf(credit, sizeof credit, "{\"bytes\":%zu,\"sid\":2,\"t\":\"credit\"}", strlen(invalid[index].payload) + 64);
    expect_header(credit);
    CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  }
  static const char valid[] = "{\"event\":{\"id\":\"e1\",\"payload\":{}},\"type\":\"event\"}";
  feed_payload("{\"sid\":2,\"t\":\"data\"}", valid, sizeof valid - 1);
  const mndw_event event = expect_event(MNDW_EV_STREAM_DATA);
  CHECK(event.sid == sid && str_is(event.payload, valid));
  CHECK(mndw_core_stream_consumed(test_core, sid) == MNDW_OK);
  char credit[128];
  snprintf(credit, sizeof credit, "{\"bytes\":%zu,\"sid\":2,\"t\":\"credit\"}", sizeof valid - 1 + 64);
  expect_header(credit);
  quiet();
  finish();
}

static void events_close_rejects_an_unknown_reason(void) {
  begin("events close rejects an unknown reason");
  (void)start_events_stream(2);
  feed_header("{\"reason\":\"future\",\"sid\":2,\"t\":\"close\"}");
  expect_dropped(1, "an events close with an invalid reason");
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  static const char valid[] = "{\"event\":{\"id\":\"e1\",\"payload\":{}},\"type\":\"event\"}";
  feed_payload("{\"sid\":2,\"t\":\"data\"}", valid, sizeof valid - 1);
  CHECK(expect_event(MNDW_EV_STREAM_DATA).sid == 2);
  quiet();
  finish();
}

static void events_host_close_keeps_closed_reason(void) {
  begin("events host close keeps closed reason");
  (void)start_events_stream(2);
  feed_header("{\"reason\":\"closed\",\"sid\":2,\"t\":\"close\"}");
  const mndw_event closed = expect_event(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 2 && closed.reason == MNDW_CLOSE_EVENTS_CLOSED);
  expect_no_drops();
  quiet();
  finish();
}

static void events_subscribe_rejects_window_above_limit(void) {
  static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
  uint64_t call_id = 0;
  begin("events.subscribe rejects a window above 4 MiB");
  CHECK(mndw_core_events_subscribe(test_core, topics, 1, NULL, 0, 4 * 1024 * 1024 + 1, 0, &call_id) == MNDW_E_ARGUMENT);
  CHECK(call_id == 0);
  expect_no_drops();
  quiet();
  finish();
}

static void events_subscribe_rejects_bad_success_answers(void) {
  static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
  uint64_t call_id = 0;
  begin("events.subscribe rejects ok without sid");
  CHECK(mndw_core_events_subscribe(test_core, topics, 1, NULL, 0, 1, 0, &call_id) == MNDW_OK);
  feed_header("{\"id\":1,\"t\":\"ok\",\"topics\":[\"wan\"]}");
  const mndw_event missing_sid = expect_result(1, MNDW_E_INTERNAL);
  CHECK(missing_sid.sid == 0 && strstr(missing_sid.message.ptr, "no positive sid") != NULL);
  expect_dropped(1, "events.subscribe ok had no positive sid");
  finish();

  begin("events.subscribe rejects a reused sid");
  CHECK(mndw_core_events_subscribe(test_core, topics, 1, NULL, 0, 1, 0, &call_id) == MNDW_OK && call_id == 1);
  feed_header("{\"id\":1,\"sid\":2,\"t\":\"ok\",\"topics\":[\"wan\"]}");
  CHECK(expect_result(1, MNDW_OK).sid == 2);
  CHECK(mndw_core_events_subscribe(test_core, topics, 1, NULL, 0, 1, 0, &call_id) == MNDW_OK && call_id == 2);
  feed_header("{\"id\":2,\"sid\":2,\"t\":\"ok\",\"topics\":[\"wan\"]}");
  const mndw_event reused_sid = expect_result(2, MNDW_E_INTERNAL);
  CHECK(reused_sid.sid == 0 && strstr(reused_sid.message.ptr, "reused a held sid") != NULL);
  expect_dropped(1, "events.subscribe ok reused a held sid");
  finish();
}

static void deferred_shutdown_does_not_recreate_records_for_queued_data(void) {
  begin("shutdown does not recreate deferred records for queued data");
  (void)accept_websocket(1, 1, 100, 11);
  feed_payload("{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "unread", 6);
  feed_header("{\"deadlineMs\":1000,\"t\":\"shutdown\"}");
  test_fail_allocation(0, 0);
  mndw_event data;
  const mndw_status status = mndw_core_next_event_deferred(test_core, &data);
  const long refused = test_allocation_refused();
  CHECK(status == MNDW_OK && refused == 0);
  CHECK(data.kind == MNDW_EV_STREAM_DATA);
  CHECK(data.sid == 1 && str_is(data.payload, "unread"));
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_OK);
  quiet();
  const mndw_event closed = expect_event_deferred(MNDW_EV_STREAM_CLOSED);
  CHECK(closed.sid == 1 && closed.close_code == 1012);
  CHECK(expect_event_deferred(MNDW_EV_SHUTDOWN).kind == MNDW_EV_SHUTDOWN);
  quiet();
  finish();
}

static void stream_consumed_preserves_final_core_errors(void) {
  begin("stream_consumed preserves final core errors");
  unsigned char invalid[32];
  const size_t invalid_len = frame_of("{\"t\":\"x\"}", invalid);
  CHECK(mndw_core_received(test_core, invalid, invalid_len) == MNDW_E_PROTOCOL);
  CHECK(mndw_core_stream_consumed(test_core, 1) == MNDW_E_PROTOCOL);
  finish();
}

void streams_test(void) {
  deferred_credit_records_do_not_retain_allocations_after_close();
  output_lanes_take_turns_after_control();
  host_close_discards_queued_stream_output();
  shutdown_discards_queued_stream_output();
  own_close_discards_queued_stream_events();
  own_close_drops_late_frames_without_affecting_other_stream();
  own_close_makes_later_api_calls_state_errors();
  unknown_sid_frames_are_counted();
  never_held_sid_below_a_later_sid_is_counted();
  websocket_open_reused_sid_is_counted();
  websocket_data_with_invalid_kind_is_counted();
  host_close_defaults_missing_or_negative_code();
  ws_close_validates_code_reason_and_size();
  ws_close_validates_allowed_codes();
  ws_close_validates_utf8_boundaries();
  ws_send_rejects_payload_above_four_mib();
  deferred_stream_credit_tracks_delivered_messages();
  deferred_credit_records_are_discarded_on_plugin_close();
  deferred_credit_records_are_discarded_on_shutdown();
  events_stream_credit_and_unsubscribe_are_explicit();
  events_drop_invalid_items_and_return_credit();
  events_close_rejects_an_unknown_reason();
  events_host_close_keeps_closed_reason();
  events_subscribe_rejects_window_above_limit();
  events_subscribe_rejects_bad_success_answers();
  deferred_shutdown_does_not_recreate_records_for_queued_data();
  stream_consumed_preserves_final_core_errors();
}
