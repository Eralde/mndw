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

static const struct frame *frames;
static unsigned char *whole(const struct frame *frame, size_t *len) {
  *len = frame->len + frame->repeat_count;
  unsigned char *bytes = malloc(*len + 1);
  CHECK(bytes != NULL);
  memcpy(bytes, frame->bytes, frame->len);
  memset(bytes + frame->len, frame->repeat_byte, frame->repeat_count);
  return bytes;
}

static void feed(const unsigned char *bytes, size_t len) {
  size_t step = chunk == 0 ? len : (chunk == 1 && len > 65536 ? 4093 : chunk);
  for (size_t at = 0; at < len; at += step) {
    const size_t part = len - at < step ? len - at : step;
    CHECK(mndw_core_received(test_core, bytes + at, part) == MNDW_OK);
  }
}

static void host(size_t index) {
  size_t len = 0;
  CHECK(frames[index].from_host);
  unsigned char *bytes = whole(&frames[index], &len);
  feed(bytes, len);
  free(bytes);
}

static void guest(size_t index) {
  size_t want_len = 0;
  size_t got = 0;
  CHECK(!frames[index].from_host);
  unsigned char *want = whole(&frames[index], &want_len);
  while (got < want_len) {
    const void *out = NULL;
    size_t out_len = 0;
    CHECK(mndw_core_pending_output(test_core, &out, &out_len) == MNDW_OK);
    CHECK(out_len > 0 && out_len <= want_len - got);
    CHECK(memcmp(out, want + got, out_len) == 0);
    const size_t part = out_len > 1 ? out_len / 2 : out_len;
    CHECK(mndw_core_written(test_core, part) == MNDW_OK);
    got += part;
  }
  free(want);
}

static void quiet(void) {
  const void *out = NULL;
  size_t out_len = 1;
  CHECK(mndw_core_pending_output(test_core, &out, &out_len) == MNDW_OK && out_len == 0);
}

static mndw_event event(uint32_t kind) {
  mndw_event got;
  CHECK(mndw_core_next_event(test_core, &got) == MNDW_OK);
  CHECK(got.kind == kind);
  return got;
}

static void discard_output(void) {
  const void *out = NULL;
  size_t out_len = 0;
  CHECK(mndw_core_pending_output(test_core, &out, &out_len) == MNDW_OK);
  while (out_len > 0) {
    CHECK(mndw_core_written(test_core, out_len) == MNDW_OK);
    CHECK(mndw_core_pending_output(test_core, &out, &out_len) == MNDW_OK);
  }
}

static void greet(void) {
  static const unsigned char hello[] = {0,   0,   0,   24,  '{', '"', 'p', 'r', 'o', 't', 'o', '"', ':', '1',
                                        ',', '"', 't', '"', ':', '"', 'h', 'e', 'l', 'l', 'o', '"', '}', '\n'};
  CHECK(mndw_core_received(test_core, hello, sizeof hello) == MNDW_OK);
  (void)event(MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  discard_output();
}

static void handshake(void) {
  frames = fixture_frames("handshake");
  host(0);
  mndw_event hello = event(MNDW_EV_HELLO);
  CHECK(hello.id == 0 && hello.sid == 0);
  int64_t proto = 0;
  CHECK(mndw_core_event_int(test_core, "/proto", &proto) == MNDW_OK && proto == MNDW_CORE_PROTO);
  mndw_str plugin_id;
  CHECK(mndw_core_event_str(test_core, "/plugin/id", &plugin_id) == MNDW_OK);
  CHECK(plugin_id.len == strlen("traceroute-nim") && memcmp(plugin_id.ptr, "traceroute-nim", plugin_id.len) == 0);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);
  host(2);
  CHECK(event(MNDW_EV_SHUTDOWN).deadline_ms == 5000);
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

static void call_payload_limit(void) {
  greet();
  frames = fixture_frames("call-payload-limit");
  host(0);
  guest(1);
  quiet();
}

static const struct {
  const char *name;
  void (*run)(void);
} DRIVERS[] = {
    {"busy-payload", NULL},
    {"call-payload-limit", call_payload_limit},
    {"cancel-call", NULL},
    {"capture-outputs", NULL},
    {"credit-per-message", NULL},
    {"diagnostics-unsupported", diagnostics_unsupported},
    {"handshake", handshake},
    {"host-timers", NULL},
    {"http-call", NULL},
    {"large-answer", NULL},
    {"large-call", NULL},
    {"ping", NULL},
    {"process-stream", NULL},
    {"rci-calls", NULL},
    {"route-limits", NULL},
    {"storage-calls", NULL},
    {"unknown-guest-operation", NULL},
    {"unsupported-operation", unsupported_operation},
    {"websocket-credits", NULL},
    {"websocket-route-direction", NULL},
};

static const struct {
  const char *name;
  const char *reason;
} HOST_ONLY[] = {{"unknown-type", "guest sends a message type that the host never emits"}};

static int known_fixture(const char *name) {
  for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
    if (strcmp(DRIVERS[index].name, name) == 0) { return 1; }
  }
  for (size_t index = 0; index < sizeof HOST_ONLY / sizeof HOST_ONLY[0]; index++) {
    if (strcmp(HOST_ONLY[index].name, name) == 0) { return 1; }
  }
  return 0;
}

static void basic_end(void) {
  test_name = "end before hello";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_core_ready(test_core) == MNDW_E_STATE);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  (void)event(MNDW_EV_END);
  CHECK(event(MNDW_EV_NONE).exit_code == -1);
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
  (void)event(MNDW_EV_END);
  CHECK(event(MNDW_EV_NONE).kind == MNDW_EV_NONE);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

static void integer_lookup_range(void) {
  static const char header[] = "{\"large\":18446744073709551615,\"proto\":1,\"t\":\"hello\"}\n";
  test_name = "unsigned integer lookup range";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  const uint32_t body = (uint32_t)(sizeof header - 1);
  unsigned char frame[4 + sizeof header - 1];
  frame[0] = (unsigned char)(body >> 24);
  frame[1] = (unsigned char)(body >> 16);
  frame[2] = (unsigned char)(body >> 8);
  frame[3] = (unsigned char)body;
  memcpy(frame + 4, header, sizeof header - 1);
  CHECK(mndw_core_received(test_core, frame, sizeof frame) == MNDW_OK);
  mndw_event hello;
  CHECK(mndw_core_next_event(test_core, &hello) == MNDW_OK && hello.kind == MNDW_EV_HELLO);
  int64_t value = 0;
  CHECK(mndw_core_event_int(test_core, "/large", &value) == MNDW_E_NOT_FOUND);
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
      if (DRIVERS[index].run == NULL) { continue; }
      test_name = DRIVERS[index].name;
      CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
      DRIVERS[index].run();
      mndw_core_destroy(test_core);
      test_core = NULL;
    }
    basic_end();
  }

  size_t count = 0;
  const char *const *names = fixture_names(&count);
  for (size_t index = 0; index < count; index++) {
    test_name = names[index];
    CHECK(known_fixture(names[index]));
  }
  for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
    test_name = DRIVERS[index].name;
    CHECK(fixture_frames(DRIVERS[index].name) != NULL);
  }
  for (size_t index = 0; index < sizeof HOST_ONLY / sizeof HOST_ONLY[0]; index++) {
    test_name = HOST_ONLY[index].name;
    CHECK(fixture_frames(HOST_ONLY[index].name) != NULL);
  }
  size_t driven = 0;
  for (size_t index = 0; index < sizeof DRIVERS / sizeof DRIVERS[0]; index++) {
    if (DRIVERS[index].run != NULL) { driven++; }
  }
  printf("replay: %zu driven, %zu pending, %zu host-only\n", driven, sizeof DRIVERS / sizeof DRIVERS[0] - driven,
         sizeof HOST_ONLY / sizeof HOST_ONLY[0]);
  integer_lookup_range();
}
