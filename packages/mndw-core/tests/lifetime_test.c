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

static void event_lookup_lifetime(void) {
  static char header[512];
  snprintf(header, sizeof header,
           "{\"headers\":{\"x-value\":\"%0256d\"},\"id\":1,\"method\":\"GET\","
           "\"op\":\"http.request\",\"query\":\"\",\"route\":\"state\",\"t\":\"call\"}",
           1);

  begin("event and lookups survive receive, calls, and answers");
  feed_header(header);
  const mndw_event event = expect_event(MNDW_EV_HTTP_REQUEST);
  mndw_str value;
  mndw_str key;
  CHECK(mndw_core_event_str(test_core, "/headers/x-value", &value) == MNDW_OK);
  CHECK(mndw_core_event_key(test_core, "/headers", 0, &key) == MNDW_OK);

  for (uint64_t at = 1; at <= 64; at++) {
    uint64_t call_id = 0;
    char answer[64];
    CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK && call_id == at);
    discard_output();
    snprintf(answer, sizeof answer, "{\"id\":%llu,\"t\":\"ok\"}", (unsigned long long)call_id);
    feed_header(answer);
  }

  CHECK(event.kind == MNDW_EV_HTTP_REQUEST && str_is(event.route, "state"));
  CHECK(event.header.len == strlen(header) && memcmp(event.header.ptr, header, event.header.len) == 0);
  CHECK(str_is(key, "x-value"));
  CHECK(value.len == 256 && value.ptr[0] == '0' && value.ptr[255] == '1' && value.ptr[256] == '\0');
  for (uint64_t at = 1; at <= 64; at++) {
    (void)expect_result(at, MNDW_OK);
  }
  CHECK(expect_event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  finish();
}

static void pending_output_lifetime(void) {
  static const char *const first = "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}";
  unsigned char expected[128];
  const size_t expected_len = frame_of(first, expected);

  begin("pending output survives 64 more queued frames");
  uint64_t call_id = 0;
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK && call_id == 1);
  const void *bytes = NULL;
  size_t len = 0;
  CHECK(mndw_core_pending_output(test_core, &bytes, &len) == MNDW_OK && len == expected_len);

  for (uint64_t at = 2; at <= 65; at++) {
    CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK && call_id == at);
  }
  CHECK(memcmp(bytes, expected, len) == 0);
  finish();
}

static void error_text_lifetime(void) {
  begin("error text survives a later successful receive");
  CHECK(mndw_core_ws_send(test_core, 1, MNDW_DATA_TEXT, "x", 1) == MNDW_E_STATE);
  const char *error = mndw_core_error_text(test_core);
  CHECK(strcmp(error, "the WebSocket stream is not open") == 0);
  feed_header("{\"id\":1,\"op\":\"ping\",\"t\":\"call\"}");
  CHECK(strcmp(error, "the WebSocket stream is not open") == 0);
  finish();
}

static void dropped_text_lifetime(void) {
  begin("dropped text survives a final error");
  feed_header("{\"id\":1,\"t\":\"ok\"}");
  uint64_t count = 0;
  mndw_str last = {NULL, 0};
  CHECK(mndw_core_dropped(test_core, &count, &last) == MNDW_OK && count == 1);
  CHECK(str_is(last, "an answer for no pending guest call"));

  unsigned char frame[64];
  CHECK(mndw_core_received(test_core, frame, frame_of("{\"t\":\"trace.debug\"}", frame)) == MNDW_E_PROTOCOL);
  CHECK(str_is(last, "an answer for no pending guest call"));
  count = 0;
  mndw_str after_final = {NULL, 0};
  CHECK(mndw_core_dropped(test_core, &count, &after_final) == MNDW_OK && count == 1);
  CHECK(str_is(after_final, "an answer for no pending guest call"));
  finish();
}

void lifetime_test(void) {
  event_lookup_lifetime();
  pending_output_lifetime();
  error_text_lifetime();
  dropped_text_lifetime();
}
