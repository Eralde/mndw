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

/* The core's next output is exactly `want`, taken in halves. */
static void expect_output(const unsigned char *want, size_t want_len) {
  size_t got = 0;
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
}

static void guest(size_t index) {
  size_t want_len = 0;
  CHECK(!frames[index].from_host);
  unsigned char *want = whole(&frames[index], &want_len);
  expect_output(want, want_len);
  free(want);
}

/* A frame of `header` and no payload; `out` has room for it. */
static size_t frame_of(const char *header, unsigned char *out) {
  const size_t len = strlen(header);
  const uint32_t body = (uint32_t)(len + 1);
  out[0] = (unsigned char)(body >> 24);
  out[1] = (unsigned char)(body >> 16);
  out[2] = (unsigned char)(body >> 8);
  out[3] = (unsigned char)body;
  memcpy(out + 4, header, len);
  out[4 + len] = '\n';
  return 4 + len + 1;
}

/* The event hands out the header bytes of host frame `index`, which has no payload. */
static int wire_header(mndw_event got, size_t index) {
  return got.header.len + 5 == frames[index].len &&
         memcmp(got.header.ptr, frames[index].bytes + 4, got.header.len) == 0;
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
  CHECK(wire_header(hello, 0));
  int64_t proto = 0;
  CHECK(mndw_core_event_int(test_core, "/proto", &proto) == MNDW_OK && proto == MNDW_CORE_PROTO);
  mndw_str plugin_id;
  CHECK(mndw_core_event_str(test_core, "/plugin/id", &plugin_id) == MNDW_OK);
  CHECK(plugin_id.len == strlen("traceroute-nim") && memcmp(plugin_id.ptr, "traceroute-nim", plugin_id.len) == 0);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  guest(1);
  host(2);
  mndw_event shutdown = event(MNDW_EV_SHUTDOWN);
  CHECK(shutdown.deadline_ms == 5000 && wire_header(shutdown, 2));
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

/* The ping fixture needs http.request, which the core does not speak yet; this pins the answer's key order, which
 * the core writes by hand. */
static void ping_answer(void) {
  unsigned char call[64];
  unsigned char answer[64];
  greet();
  feed(call, frame_of("{\"id\":2,\"op\":\"ping\",\"t\":\"call\"}", call));
  expect_output(answer, frame_of("{\"id\":2,\"t\":\"ok\"}", answer));
  quiet();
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
    test_name = "ping answer";
    CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
    ping_answer();
    mndw_core_destroy(test_core);
    test_core = NULL;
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
  header_lookups();
}
