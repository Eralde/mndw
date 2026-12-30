/* Calls to the host: the typed-call and cancel rows of the "races pass, mistakes return a code" table, the
 * optional fields on the wire, the host's answers and the pending table, host timers, and END with calls pending. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "check.h"

static uint64_t call_id;

static void begin(const char *name) {
  test_name = name;
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
  call_id = 77;
}

static void finish(void) {
  mndw_core_destroy(test_core);
  test_core = NULL;
}

/* `status` came from a call that wrote call_id: a failure queues nothing and leaves *call_id 0. */
static void failed(mndw_status status, mndw_status want) {
  CHECK(status == want && call_id == 0);
  quiet();
  call_id = 77;
}

/* A frame of `header` and `payload` in `out`, which has room for it. */
static size_t frame_with(const char *header, const char *payload, unsigned char *out) {
  const size_t header_len = frame_of(header, out);
  const size_t payload_len = strlen(payload);
  const size_t body = header_len - 4 + payload_len;
  out[0] = (unsigned char)(body >> 24);
  out[1] = (unsigned char)(body >> 16);
  out[2] = (unsigned char)(body >> 8);
  out[3] = (unsigned char)body;
  memcpy(out + header_len, payload, payload_len);
  return header_len + payload_len;
}

static void feed_frame(const char *header, const char *payload) {
  unsigned char frame[256];
  CHECK(strlen(header) + strlen(payload) + 5 <= sizeof frame);
  feed_bytes(frame, frame_with(header, payload, frame));
}

/* `status` came from a call that queued `header` with `payload` and gave `id`. */
static void sent(mndw_status status, uint64_t id, const char *header, const char *payload) {
  static unsigned char frame[1024];
  CHECK(status == MNDW_OK && call_id == id);
  CHECK(strlen(header) + strlen(payload) + 5 <= sizeof frame);
  expect_output(frame, frame_with(header, payload, frame));
  quiet();
  call_id = 77;
}

static mndw_process process(const char *path) {
  mndw_process spec;
  memset(&spec, 0, sizeof spec);
  spec.path.ptr = path;
  spec.path.len = path != NULL ? strlen(path) : 0;
  return spec;
}

/* Every call function once, with valid arguments. */
enum { CALLS = 13 };
static mndw_status any_call(int which, uint64_t *id) {
  const mndw_process spec = process("p");
  switch (which) {
    case 0: return mndw_core_storage_get(test_core, MNDW_LIT("a"), 0, id);
    case 1: return mndw_core_storage_put(test_core, MNDW_LIT("a"), MNDW_LIT("doc"), 0, id);
    case 2: return mndw_core_storage_remove(test_core, MNDW_LIT("a"), 0, id);
    case 3: return mndw_core_storage_list(test_core, 0, id);
    case 4: return mndw_core_rci_targets(test_core, 0, id);
    case 5:
      return mndw_core_rci_request(test_core, MNDW_LIT("t"), MNDW_LIT("GET"), MNDW_LIT("rci/x"), 0, NULL, 0, 0, id);
    case 6: return mndw_core_process_start(test_core, &spec, 0, id);
    case 7: return mndw_core_process_capture(test_core, &spec, 0, id);
    case 8: return mndw_core_process_stop(test_core, 3, -1, 0, id);
    case 9: return mndw_core_process_signal(test_core, 3, MNDW_SIGNAL_TERM, 0, id);
    case 10: return mndw_core_timer_set(test_core, 5, 0, 0, 0, id);
    case 11: return mndw_core_timer_cancel(test_core, 5, 0, id);
    default:
      return mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"),
                                      MNDW_LIT("Backup failed"), NULL, 0, 0, id);
  }
}

static void every_call(void) {
  begin("every call: ids in call order, a null call_id");
  for (int which = 0; which < CALLS; which++) {
    CHECK(any_call(which, NULL) == MNDW_E_ARGUMENT);
    quiet();
  }
  for (int which = 0; which < CALLS; which++) {
    CHECK(any_call(which, &call_id) == MNDW_OK && call_id == (uint64_t)which + 1);
    discard_output();
  }
  finish();

  test_name = "every call: before ready, after end";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  for (int which = 0; which < CALLS; which++) {
    call_id = 77;
    failed(any_call(which, &call_id), MNDW_E_STATE);
  }
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  for (int which = 0; which < CALLS; which++) {
    failed(any_call(which, &call_id), MNDW_E_CLOSED);
  }
  finish();
}

/* A frame header above 16 KiB shows only when the frame is built. */
static void long_header(void) {
  static char name[16 * 1024];
  memset(name, 'a', sizeof name);
  begin("typed call: header above 16 KiB");
  failed(mndw_core_storage_get(test_core, name, sizeof name, 0, &call_id), MNDW_E_LIMIT);
  sent(mndw_core_storage_list(test_core, 0, &call_id), 1, "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  failed(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"), name, sizeof name, NULL, 0,
                                  0, &call_id),
         MNDW_E_LIMIT);
  sent(mndw_core_storage_list(test_core, 0, &call_id), 2, "{\"id\":2,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  finish();
}

static void notice_fields(void) {
  static const mndw_translation duplicate[] = {
      {MNDW_STR_INIT("en"), MNDW_STR_INIT("first")},
      {MNDW_STR_INIT("en"), MNDW_STR_INIT("second")},
  };
  static const char invalid_utf8[] = {(char)0xc0, (char)0xaf};
  begin("events publish optional texts, duplicate languages and invalid UTF-8");
  sent(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"), MNDW_LIT("Backup failed"),
                                NULL, 0, 0, &call_id),
       1,
       "{\"id\":1,\"key\":\"backup.failed\",\"level\":\"error\",\"op\":\"events.publish\",\"t\":\"call\","
       "\"text\":\"Backup failed\"}",
       "");
  failed(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"), MNDW_LIT("Backup failed"),
                                  duplicate, 2, 0, &call_id),
         MNDW_E_ARGUMENT);
  failed(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"), invalid_utf8,
                                  sizeof invalid_utf8, NULL, 0, 0, &call_id),
         MNDW_E_ARGUMENT);
  sent(mndw_core_storage_list(test_core, 0, &call_id), 2, "{\"id\":2,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  finish();
}

static void notice_end_result(void) {
  begin("an unwritten notice ends closed");
  CHECK(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"),
                                 MNDW_LIT("Backup failed: disk not found"), NULL, 0, 0, &call_id) == MNDW_OK);
  CHECK(call_id == 1);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  const mndw_event unwritten = expect_result(1, MNDW_E_CLOSED);
  CHECK(unwritten.message.len == 0);
  (void)expect_event(MNDW_EV_END);
  finish();

  begin("a written notice ends timeout with a message");
  sent(mndw_core_events_publish(test_core, MNDW_LIT("backup.failed"), MNDW_LIT("error"),
                                MNDW_LIT("Backup failed: disk not found"), NULL, 0, 0, &call_id),
       1,
       "{\"id\":1,\"key\":\"backup.failed\",\"level\":\"error\",\"op\":\"events.publish\",\"t\":\"call\","
       "\"text\":\"Backup failed: disk not found\"}",
       "");
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  const mndw_event written = expect_result(1, MNDW_E_TIMEOUT);
  CHECK(str_is(written.message, "connection ended before the notice answer"));
  (void)expect_event(MNDW_EV_END);
  finish();
}

/* One expected frame per line of the wire rule for optional fields (PROTOCOL.md "Optional fields on the wire"). */
static void optional_fields(void) {
  static const mndw_str args[] = {MNDW_STR_INIT("-n"), MNDW_STR_INIT("x")};
  static const mndw_str env[] = {MNDW_STR_INIT("A=1"), MNDW_STR_INIT("B=2")};
  begin("optional fields");
  mndw_process spec = process("p");
  sent(mndw_core_process_start(test_core, &spec, 0, &call_id), 1,
       "{\"args\":[],\"id\":1,\"op\":\"process.start\",\"path\":\"p\",\"scope\":\"plugin\",\"stdout\":\"lines\",\"t\":"
       "\"call\"}",
       "");
  sent(mndw_core_process_capture(test_core, &spec, 0, &call_id), 2,
       "{\"args\":[],\"id\":2,\"op\":\"process.capture\",\"path\":\"p\",\"scope\":\"plugin\",\"t\":\"call\"}", "");

  /* Each field is set, including the ones the other operation does not take. */
  spec.args = args;
  spec.arg_count = 2;
  spec.env = env;
  spec.env_count = 2;
  spec.scope = MNDW_SCOPE_CALL;
  spec.scope_id = 9;
  spec.stdout_mode = MNDW_STDOUT_BYTES;
  spec.timeout_ms = 5000;
  spec.max_line_bytes = 100;
  spec.window = 200;
  spec.max_stdout_bytes = 10;
  spec.max_stderr_bytes = 20;
  sent(mndw_core_process_start(test_core, &spec, 0, &call_id), 3,
       "{\"args\":[\"-n\",\"x\"],\"env\":[\"A=1\",\"B=2\"],\"id\":3,\"maxLineBytes\":100,\"op\":\"process.start\","
       "\"path\":\"p\",\"scope\":{\"call\":9},\"stdout\":\"bytes\",\"t\":\"call\",\"timeoutMs\":5000,\"window\":200}",
       "");
  spec.scope = MNDW_SCOPE_STREAM;
  spec.scope_id = 4;
  sent(mndw_core_process_capture(test_core, &spec, 0, &call_id), 4,
       "{\"args\":[\"-n\",\"x\"],\"env\":[\"A=1\",\"B=2\"],\"id\":4,\"maxStderrBytes\":20,\"maxStdoutBytes\":10,"
       "\"op\":\"process.capture\",\"path\":\"p\",\"scope\":{\"sid\":4},\"t\":\"call\",\"timeoutMs\":5000}",
       "");
  spec.stdout_mode = MNDW_STDOUT_DISCARD;
  spec.env_count = 0;
  spec.timeout_ms = 0;
  spec.max_line_bytes = 0;
  sent(mndw_core_process_start(test_core, &spec, 0, &call_id), 5,
       "{\"args\":[\"-n\",\"x\"],\"id\":5,\"op\":\"process.start\",\"path\":\"p\",\"scope\":{\"sid\":4},\"stdout\":"
       "\"discard\",\"t\":\"call\",\"window\":200}",
       "");

  sent(mndw_core_process_stop(test_core, 3, -1, 0, &call_id), 6,
       "{\"id\":6,\"op\":\"process.stop\",\"sid\":3,\"t\":\"call\"}", "");
  sent(mndw_core_process_stop(test_core, 3, 0, 0, &call_id), 7,
       "{\"graceMs\":0,\"id\":7,\"op\":\"process.stop\",\"sid\":3,\"t\":\"call\"}", "");
  sent(mndw_core_process_stop(test_core, 3, 2500, 0, &call_id), 8,
       "{\"graceMs\":2500,\"id\":8,\"op\":\"process.stop\",\"sid\":3,\"t\":\"call\"}", "");
  sent(mndw_core_process_signal(test_core, 3, MNDW_SIGNAL_TERM, 0, &call_id), 9,
       "{\"id\":9,\"name\":\"TERM\",\"op\":\"process.signal\",\"sid\":3,\"t\":\"call\"}", "");
  sent(mndw_core_process_signal(test_core, 3, MNDW_SIGNAL_KILL, 0, &call_id), 10,
       "{\"id\":10,\"name\":\"KILL\",\"op\":\"process.signal\",\"sid\":3,\"t\":\"call\"}", "");
  sent(mndw_core_timer_set(test_core, 5, 0, 0, 0, &call_id), 11,
       "{\"afterMs\":0,\"everyMs\":0,\"id\":11,\"op\":\"timer.set\",\"t\":\"call\",\"timerId\":5}", "");
  sent(mndw_core_timer_set(test_core, 6, 10, 100, 0, &call_id), 12,
       "{\"afterMs\":10,\"everyMs\":100,\"id\":12,\"op\":\"timer.set\",\"t\":\"call\",\"timerId\":6}", "");
  sent(mndw_core_timer_cancel(test_core, 6, 0, &call_id), 13,
       "{\"id\":13,\"op\":\"timer.cancel\",\"t\":\"call\",\"timerId\":6}", "");
  sent(mndw_core_rci_request(test_core, MNDW_LIT("a"), MNDW_LIT("GET"), MNDW_LIT("rci/x"), 5000, NULL, 0, 0, &call_id),
       14,
       "{\"id\":14,\"method\":\"GET\",\"op\":\"rci.request\",\"path\":\"rci/x\",\"t\":\"call\",\"target\":\"a\","
       "\"timeoutMs\":5000}",
       "");
  finish();

  /* timeout_ms is 64 bits: the host reads timeoutMs as a signed 64-bit number. */
  begin("process timeout_ms above 32 bits");
  spec = process("p");
  spec.timeout_ms = 4294967296u;
  sent(mndw_core_process_start(test_core, &spec, 0, &call_id), 1,
       "{\"args\":[],\"id\":1,\"op\":\"process.start\",\"path\":\"p\",\"scope\":\"plugin\",\"stdout\":\"lines\",\"t\":"
       "\"call\",\"timeoutMs\":4294967296}",
       "");
  sent(mndw_core_process_capture(test_core, &spec, 0, &call_id), 2,
       "{\"args\":[],\"id\":2,\"op\":\"process.capture\",\"path\":\"p\",\"scope\":\"plugin\",\"t\":\"call\","
       "\"timeoutMs\":"
       "4294967296}",
       "");
  spec.timeout_ms = INT64_MAX;
  sent(mndw_core_process_start(test_core, &spec, 0, &call_id), 3,
       "{\"args\":[],\"id\":3,\"op\":\"process.start\",\"path\":\"p\",\"scope\":\"plugin\",\"stdout\":\"lines\",\"t\":"
       "\"call\",\"timeoutMs\":9223372036854775807}",
       "");
  sent(mndw_core_process_capture(test_core, &spec, 0, &call_id), 4,
       "{\"args\":[],\"id\":4,\"op\":\"process.capture\",\"path\":\"p\",\"scope\":\"plugin\",\"t\":\"call\","
       "\"timeoutMs\":"
       "9223372036854775807}",
       "");
  spec.timeout_ms = (uint64_t)INT64_MAX + 1;
  failed(mndw_core_process_start(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_process_capture(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  finish();
}

static void typed_arguments(void) {
  static const unsigned char big[1024 * 1024 + 1];
  static const mndw_str null_arg[] = {{NULL, 1}};
  begin("typed calls: arguments");
  mndw_process spec = process("p");
  failed(mndw_core_process_start(test_core, NULL, 0, &call_id), MNDW_E_ARGUMENT);
  spec.path.len = 0;
  failed(mndw_core_process_start(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_process_capture(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  spec = process(NULL);
  spec.path.len = 1;
  failed(mndw_core_process_start(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  spec = process("p");
  spec.arg_count = 1;
  failed(mndw_core_process_start(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  spec.args = null_arg;
  failed(mndw_core_process_capture(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  spec = process("p");
  spec.env_count = 1;
  failed(mndw_core_process_capture(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  spec = process("p");
  spec.scope = MNDW_SCOPE_STREAM + 1;
  failed(mndw_core_process_start(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_process_capture(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  spec = process("p");
  spec.stdout_mode = MNDW_STDOUT_DISCARD + 1;
  failed(mndw_core_process_start(test_core, &spec, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_process_signal(test_core, 3, 0, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_process_signal(test_core, 3, MNDW_SIGNAL_KILL + 1, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_timer_set(test_core, 0, 0, 0, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_timer_cancel(test_core, 0, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_storage_get(test_core, NULL, 1, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_storage_put(test_core, MNDW_LIT("a"), NULL, 1, 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_storage_put(test_core, MNDW_LIT("a"), big, sizeof big, 0, &call_id), MNDW_E_LIMIT);
  failed(mndw_core_storage_remove(test_core, MNDW_LIT("\xff"), 0, &call_id), MNDW_E_ARGUMENT);
  failed(mndw_core_rci_request(test_core, NULL, 1, MNDW_LIT("GET"), MNDW_LIT("rci/x"), 0, NULL, 0, 0, &call_id),
         MNDW_E_ARGUMENT);
  failed(mndw_core_rci_request(test_core, MNDW_LIT("a"), MNDW_LIT("GET"), MNDW_LIT("rci/x"), 0, (const char *)big,
                               sizeof big, 0, &call_id),
         MNDW_E_LIMIT);
  /* No id was used. */
  sent(mndw_core_storage_list(test_core, 0, &call_id), 1, "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  finish();
}

static void history_raw_payloads(void) {
  static const char samples[] = "[{\"values\":{\"up\":null}}]";
  static const char query[] = "from=1800000000000&to=1800003600000&step=1h";
  static const char answer[] = "{\"keys\":{\"\":{\"up\":{\"avg\":[null],\"count\":[0]}}}}";
  begin("history: raw JSON preserves null");
  sent(mndw_core_history_write_samples(test_core, MNDW_LIT("wan"), samples, sizeof samples - 1, 0, &call_id), 1,
       "{\"id\":1,\"op\":\"history.samples\",\"series\":\"wan\",\"t\":\"call\"}", samples);
  feed_frame("{\"id\":1,\"t\":\"ok\"}", "");
  CHECK(expect_result(1, MNDW_OK).payload.len == 0);

  sent(mndw_core_history_query(test_core, MNDW_LIT("wan"), query, sizeof query - 1, 0, &call_id), 2,
       "{\"id\":2,\"op\":\"history.query\",\"series\":\"wan\",\"t\":\"call\"}", query);
  feed_frame("{\"id\":2,\"t\":\"ok\"}", answer);
  CHECK(str_is(expect_result(2, MNDW_OK).payload, answer));
  finish();
}

static void cancel_row(void) {
  begin("cancel: one frame, none for a second cancel or once the result is in");
  sent(mndw_core_storage_list(test_core, 0, &call_id), 1, "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_OK);
  expect_header("{\"id\":1,\"t\":\"cancel\"}");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_OK);
  quiet();
  feed_header("{\"code\":\"canceled\",\"id\":1,\"message\":\"canceled\",\"t\":\"err\"}");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_OK);
  quiet();
  CHECK(str_is(expect_result(1, MNDW_E_CANCELED).message, "canceled"));
  (void)expect_event(MNDW_EV_NONE);
  finish();

  begin("cancel: after the result, and ids the core never gave");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_E_STATE);
  CHECK(strcmp(mndw_core_error_text(test_core), "the core never gave this id") == 0);
  sent(mndw_core_storage_list(test_core, 0, &call_id), 1, "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  feed_header("{\"id\":1,\"t\":\"ok\"}");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_OK);
  CHECK(mndw_core_cancel(test_core, 0) == MNDW_E_STATE);
  CHECK(mndw_core_cancel(test_core, 2) == MNDW_E_STATE);
  quiet();
  finish();

  test_name = "cancel: before ready";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_E_STATE);
  finish();

  begin("cancel: after end");
  sent(mndw_core_storage_list(test_core, 0, &call_id), 1, "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_E_CLOSED);
  CHECK(mndw_core_cancel(test_core, 2) == MNDW_E_CLOSED);
  quiet();
  finish();
}

/* The host answers every guest call once, also after the guest's cancel, so a call is pending until its answer. */
static void answers(void) {
  begin("an answer after our cancel");
  sent(mndw_core_storage_get(test_core, MNDW_LIT("a"), 0, &call_id), 1,
       "{\"id\":1,\"name\":\"a\",\"op\":\"storage.get\",\"t\":\"call\"}", "");
  CHECK(mndw_core_cancel(test_core, 1) == MNDW_OK);
  discard_output();
  feed_frame("{\"id\":1,\"t\":\"ok\"}", "doc");
  CHECK(str_is(expect_result(1, MNDW_OK).payload, "doc"));
  sent(mndw_core_storage_list(test_core, 0, &call_id), 2, "{\"id\":2,\"op\":\"storage.list\",\"t\":\"call\"}", "");
  finish();

  static const char *const dropped[] = {
      "{\"id\":1,\"t\":\"ok\"}",
      "{\"code\":\"internal\",\"id\":1,\"message\":\"x\",\"t\":\"err\"}",
      "{\"id\":2,\"t\":\"ok\"}",
      "{\"code\":\"internal\",\"id\":2,\"message\":\"x\",\"t\":\"err\"}",
  };
  for (size_t at = 0; at < sizeof dropped / sizeof dropped[0]; at++) {
    begin("a second answer, or one to an id never used, is dropped");
    sent(mndw_core_storage_list(test_core, 0, &call_id), 1, "{\"id\":1,\"op\":\"storage.list\",\"t\":\"call\"}", "");
    if (at < 2) { feed_header("{\"id\":1,\"t\":\"ok\"}"); }
    feed_header(dropped[at]);
    expect_dropped(1, "an answer for no pending guest call");
    if (at < 2) { (void)expect_result(1, MNDW_OK); }
    (void)expect_event(MNDW_EV_NONE);
    sent(mndw_core_storage_list(test_core, 0, &call_id), 2, "{\"id\":2,\"op\":\"storage.list\",\"t\":\"call\"}", "");
    finish();
  }
}

static void result_fields(void) {
  static const char *const names[] = {"",           "bad_request", "unsupported",        "not_permitted", "not_found",
                                      "permission", "limit",       "output_limit",       "timeout",       "canceled",
                                      "closed",     "busy",        "target_unreachable", "internal"};
  begin("CALL_RESULT: the host's codes");
  for (mndw_status code = MNDW_E_BAD_REQUEST; code <= MNDW_E_INTERNAL; code++) {
    char header[128];
    CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
    snprintf(header, sizeof header, "{\"code\":\"%s\",\"id\":%d,\"message\":\"m\",\"t\":\"err\"}", names[code], code);
    feed_header(header);
    mndw_event result = expect_result((uint64_t)code, code);
    CHECK(str_is(result.message, "m") && result.exit_code == -1 && result.header.len == strlen(header));
  }
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  feed_header("{\"code\":\"teapot\",\"id\":14,\"message\":\"short and stout\",\"t\":\"err\"}");
  CHECK(str_is(expect_result(14, MNDW_E_INTERNAL).message, "short and stout"));
  finish();

  begin("CALL_RESULT: the fields of each answer");
  for (int at = 0; at < 8; at++) {
    CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  }
  discard_output();
  feed_header("{\"id\":1,\"pid\":42,\"sid\":3,\"t\":\"ok\"}");
  feed_frame("{\"exitCode\":-1,\"id\":2,\"signal\":9,\"stdoutBytes\":3,\"t\":\"ok\"}", "abc");
  feed_header("{\"id\":3,\"message\":\"m\",\"status\":200,\"t\":\"ok\"}");
  feed_header("{\"cancelled\":true,\"id\":4,\"t\":\"ok\"}");
  feed_header("{\"cancelled\":false,\"id\":5,\"t\":\"ok\"}");
  /* A field the core cannot read is as absent; the lookups still see it. */
  feed_header(
      "{\"cancelled\":1,\"exitCode\":9223372036854775808,\"id\":6,\"pid\":\"7\",\"sid\":-3,\"status\":1.5,"
      "\"t\":\"ok\"}");
  /* stdout_bytes splits the payload: a value outside 0..payload.len is as absent. */
  feed_frame("{\"id\":7,\"stdoutBytes\":4,\"t\":\"ok\"}", "abc");
  feed_frame("{\"id\":8,\"stdoutBytes\":-1,\"t\":\"ok\"}", "abc");
  mndw_event result = expect_result(1, MNDW_OK);
  CHECK(result.sid == 3 && result.pid == 42 && result.exit_code == -1 && result.message.len == 0);
  result = expect_result(2, MNDW_OK);
  CHECK(result.exit_code == -1 && result.signal == 9 && result.stdout_bytes == 3 && result.sid == 0);
  result = expect_result(3, MNDW_OK);
  CHECK(result.status == 200 && result.message.len == 0);
  CHECK(expect_result(4, MNDW_OK).timer_canceled == 1);
  CHECK(expect_result(5, MNDW_OK).timer_canceled == 0);
  result = expect_result(6, MNDW_OK);
  CHECK(result.timer_canceled == 0 && result.exit_code == -1 && result.pid == 0 && result.sid == 0);
  CHECK(result.status == 0);
  mndw_str pid;
  CHECK(mndw_core_event_str(test_core, "/pid", &pid) == MNDW_OK && str_is(pid, "7"));
  CHECK(expect_result(7, MNDW_OK).stdout_bytes == 0);
  CHECK(expect_result(8, MNDW_OK).stdout_bytes == 0);
  finish();

  /* A guest checks only the frame ceiling: an answer whose payload is above 1 MiB is delivered whole. */
  static char large[1024 * 1024 + 2];
  static unsigned char frames[sizeof large + 64];
  memset(large, 'x', sizeof large - 1);
  begin("CALL_RESULT: an answer whose payload is above 1 MiB");
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  discard_output();
  const size_t len = frame_with("{\"id\":1,\"t\":\"ok\"}", large, frames);
  for (size_t sent_len = 0; sent_len < len; sent_len += 4093) {
    CHECK(mndw_core_received(test_core, frames + sent_len, len - sent_len < 4093 ? len - sent_len : 4093) == MNDW_OK);
  }
  CHECK(expect_result(1, MNDW_OK).payload.len == sizeof large - 1);
  finish();

  begin("CALL_RESULT: an err without code or message, and with a payload");
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  discard_output();
  feed_header("{\"code\":7,\"id\":1,\"t\":\"err\"}");
  feed_frame("{\"code\":\"timeout\",\"id\":2,\"message\":\"slow\",\"t\":\"err\"}", "tail");
  CHECK(expect_result(1, MNDW_E_INTERNAL).message.len == 0);
  CHECK(str_is(expect_result(2, MNDW_E_TIMEOUT).payload, "tail"));
  finish();
}

static void fire(uint64_t timer_id, int64_t at_ms) {
  char header[96];
  snprintf(header, sizeof header, "{\"atMs\":%lld,\"t\":\"timer\",\"timerId\":%llu}", (long long)at_ms,
           (unsigned long long)timer_id);
  feed_header(header);
}

static void answer_ok(uint64_t id) {
  char header[64];
  snprintf(header, sizeof header, "{\"id\":%llu,\"t\":\"ok\"}", (unsigned long long)id);
  feed_header(header);
}

static void timers(void) {
  begin("timer: a repeating timer fires until canceled");
  CHECK(mndw_core_timer_set(test_core, 5, 0, 1000, 0, &call_id) == MNDW_OK && call_id == 1);
  answer_ok(1);
  fire(5, 1700000000000);
  fire(5, 1700000001000);
  (void)expect_result(1, MNDW_OK);
  mndw_event timer = expect_event(MNDW_EV_TIMER);
  CHECK(timer.id == 5 && timer.at_ms == 1700000000000 && timer.sid == 0 && timer.exit_code == -1);
  mndw_str type;
  CHECK(mndw_core_event_str(test_core, "/t", &type) == MNDW_OK && str_is(type, "timer"));
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 1700000001000);
  (void)expect_event(MNDW_EV_NONE);
  finish();

  begin("timer: a firing for no active timer is dropped");
  CHECK(mndw_core_timer_set(test_core, 6, 0, 0, 0, &call_id) == MNDW_OK);
  discard_output();
  answer_ok(1);
  fire(9, 1);
  feed_header("{\"atMs\":1,\"t\":\"timer\"}");
  feed_header("{\"atMs\":1,\"t\":\"timer\",\"timerId\":0}");
  feed_header("{\"atMs\":1,\"t\":\"timer\",\"timerId\":\"6\"}");
  expect_dropped(3, "a timer without a positive timerId"); /* the firing for timer 9 is a race, not counted */
  fire(6, 2);
  fire(6, 3); /* a one-shot timer fires once */
  (void)expect_result(1, MNDW_OK);
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 2);
  (void)expect_event(MNDW_EV_NONE);
  quiet();
  finish();

  /* PROTOCOL.md "Timers": a one-shot id is free after it fires, so the host accepts a set that crosses the firing. */
  begin("timer: set again after a one-shot fired on the host");
  CHECK(mndw_core_timer_set(test_core, 5, 10, 0, 0, &call_id) == MNDW_OK && call_id == 1);
  answer_ok(1);
  discard_output();
  (void)expect_result(1, MNDW_OK);
  CHECK(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id) == MNDW_OK && call_id == 2);
  discard_output();
  fire(5, 1);   /* the one-shot's firing, queued by the host before the ok of set 2 */
  answer_ok(2); /* the host accepted the second set: the id was free */
  fire(5, 2);
  fire(5, 3);
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 1);
  (void)expect_result(2, MNDW_OK);
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 2);
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 3);
  finish();

  begin("timer: a failed set, and a refused second set");
  CHECK(mndw_core_timer_set(test_core, 7, 0, 50, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_timer_set(test_core, 8, 0, 100, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_timer_set(test_core, 8, 0, 100, 0, &call_id) == MNDW_OK && call_id == 3);
  feed_header("{\"code\":\"bad_request\",\"id\":1,\"message\":\"everyMs below 100\",\"t\":\"err\"}");
  answer_ok(2);
  feed_header("{\"code\":\"bad_request\",\"id\":3,\"message\":\"timer 8 is active\",\"t\":\"err\"}");
  fire(7, 1);
  fire(8, 2);
  (void)expect_result(1, MNDW_E_BAD_REQUEST);
  (void)expect_result(2, MNDW_OK);
  (void)expect_result(3, MNDW_E_BAD_REQUEST);
  CHECK(expect_event(MNDW_EV_TIMER).id == 8);
  (void)expect_event(MNDW_EV_NONE);
  finish();

  /* Decision Q1: no TIMER for a timer whose cancel the plugin has sent, until the host answers the cancel. */
  begin("timer: none after timer_cancel, queued or late");
  CHECK(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_timer_set(test_core, 6, 0, 100, 0, &call_id) == MNDW_OK);
  answer_ok(1);
  answer_ok(2);
  fire(5, 1);
  fire(6, 2);
  fire(5, 3);
  discard_output();
  CHECK(mndw_core_timer_cancel(test_core, 5, 0, &call_id) == MNDW_OK && call_id == 3);
  discard_output();
  fire(5, 4);
  failed(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id), MNDW_E_STATE);
  (void)expect_result(1, MNDW_OK);
  (void)expect_result(2, MNDW_OK);
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 2);
  (void)expect_event(MNDW_EV_NONE);
  /* A second cancel: only the answer to the last one ends the wait. */
  CHECK(mndw_core_timer_cancel(test_core, 5, 0, &call_id) == MNDW_OK && call_id == 4);
  discard_output();
  feed_header("{\"cancelled\":true,\"id\":3,\"t\":\"ok\"}");
  fire(5, 5);
  failed(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id), MNDW_E_STATE);
  feed_header("{\"cancelled\":false,\"id\":4,\"t\":\"ok\"}");
  fire(5, 6);
  CHECK(expect_result(3, MNDW_OK).timer_canceled == 1);
  CHECK(expect_result(4, MNDW_OK).timer_canceled == 0);
  (void)expect_event(MNDW_EV_NONE);
  /* The id is free again. */
  sent(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id), 5,
       "{\"afterMs\":0,\"everyMs\":100,\"id\":5,\"op\":\"timer.set\",\"t\":\"call\",\"timerId\":5}", "");
  answer_ok(5);
  fire(5, 7);
  (void)expect_result(5, MNDW_OK);
  CHECK(expect_event(MNDW_EV_TIMER).at_ms == 7);
  finish();

  /* The host may answer the set before it reads the cancel: the set's ok does not make the timer active again. */
  begin("timer: a set answered while its cancel waits");
  CHECK(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_timer_cancel(test_core, 5, 0, &call_id) == MNDW_OK);
  discard_output();
  answer_ok(1);
  fire(5, 1);
  answer_ok(2);
  fire(5, 2);
  (void)expect_result(1, MNDW_OK);
  (void)expect_result(2, MNDW_OK);
  (void)expect_event(MNDW_EV_NONE);
  finish();

  begin("timer: an err to the cancel ends the wait too");
  CHECK(mndw_core_timer_cancel(test_core, 5, 0, &call_id) == MNDW_OK);
  discard_output();
  feed_header("{\"code\":\"bad_request\",\"id\":1,\"message\":\"x\",\"t\":\"err\"}");
  CHECK(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id) == MNDW_OK && call_id == 2);
  finish();
}

/* The caller's tag comes back in the CALL_RESULT of its call, and a timer's in its TIMER events too. */
static void tags(void) {
  const uint64_t big = UINT64_MAX - 1;
  begin("tags");
  CHECK(mndw_core_storage_list(test_core, big, &call_id) == MNDW_OK && call_id == 1);
  CHECK(mndw_core_timer_set(test_core, 5, 0, 100, 7, &call_id) == MNDW_OK && call_id == 2);
  CHECK(mndw_core_timer_cancel(test_core, 6, 9, &call_id) == MNDW_OK && call_id == 3);
  CHECK(mndw_core_storage_get(test_core, MNDW_LIT("a"), 11, &call_id) == MNDW_OK && call_id == 4);
  discard_output();
  answer_ok(1);
  answer_ok(2);
  fire(5, 1);
  answer_ok(3);
  CHECK(expect_result(1, MNDW_OK).tag == big);
  CHECK(expect_result(2, MNDW_OK).tag == 7);
  mndw_event timer = expect_event(MNDW_EV_TIMER);
  CHECK(timer.id == 5 && timer.tag == 7);
  CHECK(expect_result(3, MNDW_OK).tag == 9);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(expect_result(4, MNDW_E_CLOSED).tag == 11);
  (void)expect_event(MNDW_EV_END);
  finish();
}

/* END sends nothing: each pending call gets CALL_RESULT closed, in call order, before END. */
static void end_with_calls(void) {
  begin("END with calls pending");
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_storage_list(test_core, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_timer_cancel(test_core, 5, 0, &call_id) == MNDW_OK);
  CHECK(mndw_core_cancel(test_core, 2) == MNDW_OK);
  answer_ok(1);
  discard_output();
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  quiet();
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  (void)expect_result(1, MNDW_OK);
  mndw_event closed = expect_result(2, MNDW_E_CLOSED);
  CHECK(closed.header.len == 0 && closed.payload.len == 0 && closed.exit_code == -1);
  (void)expect_result(3, MNDW_E_CLOSED);
  (void)expect_event(MNDW_EV_END);
  (void)expect_event(MNDW_EV_NONE);
  CHECK(mndw_core_received(test_core, NULL, 0) == MNDW_E_CLOSED);
  failed(mndw_core_timer_set(test_core, 5, 0, 100, 0, &call_id), MNDW_E_CLOSED);
  finish();
}

void calls_test(void) {
  chunk = 0;
  every_call();
  long_header();
  notice_fields();
  optional_fields();
  typed_arguments();
  history_raw_payloads();
  cancel_row();
  answers();
  result_fields();
  timers();
  tags();
  notice_end_result();
  end_with_calls();
}
