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

void streams_test(void) {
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
}
