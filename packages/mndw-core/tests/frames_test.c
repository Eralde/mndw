#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "check.h"

static void set_frame_length(unsigned char *out, size_t body_len) {
  const uint32_t body_size = (uint32_t)body_len;
  out[0] = (unsigned char)(body_size >> 24);
  out[1] = (unsigned char)(body_size >> 16);
  out[2] = (unsigned char)(body_size >> 8);
  out[3] = (unsigned char)body_size;
}

static size_t make_frame(unsigned char *out, const unsigned char *body, size_t body_len) {
  set_frame_length(out, body_len);
  memcpy(out + 4, body, body_len);
  return 4 + body_len;
}

static int contains_bytes(const unsigned char *bytes, size_t len, const char *needle) {
  const size_t needle_len = strlen(needle);
  for (size_t at = 0; at + needle_len <= len; at++) {
    if (memcmp(bytes + at, needle, needle_len) == 0) { return 1; }
  }
  return 0;
}

static void receive_bad_frame(const unsigned char *bytes, size_t len) {
  size_t step = chunk == 0 ? len : (chunk == 1 && len > 65536 ? 4093 : chunk);
  int failed = 0;
  for (size_t at = 0; at < len; at += step) {
    const size_t part = len - at < step ? len - at : step;
    const mndw_status status = mndw_core_received(test_core, bytes + at, part);
    if (failed) {
      CHECK(status == MNDW_E_PROTOCOL);
    } else if (status == MNDW_E_PROTOCOL) {
      failed = 1;
    } else {
      CHECK(status == MNDW_OK);
    }
  }
  CHECK(failed);
  CHECK(mndw_core_received(test_core, NULL, 0) == MNDW_E_PROTOCOL);
  CHECK(mndw_core_end(test_core) == MNDW_E_PROTOCOL);
}

/* Headers refused once whole; rows 5 and on of bad_frame. */
static const char *const BAD_HEADERS[] = {
    "[]\n",
    "{\"id\":1}\n",
    "{\"t\":\"\"}\n",
    "{\"t\":7}\n",
    "{\"t\":\"trace.debug\"}\n",
    /* UTF-8 that only a validating reader refuses: an encoded surrogate, an overlong '/', above U+10FFFF. */
    "{\"id\":1,\"t\":\"cancel\",\"x\":\"\xed\xa0\x80\"}\n",
    "{\"id\":1,\"t\":\"cancel\",\"x\":\"\xc0\xaf\"}\n",
    "{\"id\":1,\"t\":\"cancel\",\"x\":\"\xf4\x90\x80\x80\"}\n",
};
static const size_t BAD_FRAMES = 5 + sizeof BAD_HEADERS / sizeof BAD_HEADERS[0];

static void bad_frame(size_t which) {
  static const unsigned char too_long[] = {0, 0x40, 0x40, 0x02}; /* max body + 1 */
  static const unsigned char too_short[] = {0, 0, 0, 2, '{', '}'};
  static const unsigned char valid_cancel[] = "{\"id\":1,\"t\":\"cancel\"}";
  static const unsigned char invalid_utf8[] = "{\"id\":1,\"t\":\"cancel\",\"x\":\"\xff\"}\n";
  unsigned char *bytes = NULL;
  size_t len = 0;

  if (which == 0) {
    receive_bad_frame(too_long, sizeof too_long);
    return;
  }
  if (which == 1) {
    receive_bad_frame(too_short, sizeof too_short);
    return;
  }
  if (which == 2) {
    const size_t header_len = 16385;
    const size_t body_len = header_len + 1;
    bytes = malloc(4 + body_len);
    CHECK(bytes != NULL);
    memset(bytes + 4, ' ', header_len);
    memcpy(bytes + 4, valid_cancel, sizeof valid_cancel - 1);
    bytes[4 + header_len] = '\n';
    set_frame_length(bytes, body_len);
    len = 4 + body_len;
  } else if (which == 3) {
    len = 4 + sizeof valid_cancel - 1;
    bytes = malloc(len);
    CHECK(bytes != NULL);
    len = make_frame(bytes, valid_cancel, sizeof valid_cancel - 1);
  } else if (which == 4) {
    bytes = malloc(4 + sizeof invalid_utf8 - 1);
    CHECK(bytes != NULL);
    len = make_frame(bytes, invalid_utf8, sizeof invalid_utf8 - 1);
  } else {
    const char *header = BAD_HEADERS[which - 5];
    bytes = malloc(4 + strlen(header));
    CHECK(bytes != NULL);
    len = make_frame(bytes, (const unsigned char *)header, strlen(header));
  }

  receive_bad_frame(bytes, len);
  free(bytes);
}

/* Well-formed frames the host must not send: each is dropped and counted, and the connection goes on. */
static void dropped_frames(void) {
  static const char *const rows[][2] = {
      {"{\"id\":0,\"op\":\"ping\",\"t\":\"call\"}", "a host call without a positive id"},
      {"{\"op\":\"ping\",\"t\":\"call\"}", "a host call without a positive id"},
      {"{\"id\":1,\"t\":\"call\"}", "a host call without a string op"},
      {"{\"id\":0,\"t\":\"ok\"}", "an answer without a positive id"},
      {"{\"id\":0,\"t\":\"err\"}", "an answer without a positive id"},
      {"{\"id\":0,\"t\":\"cancel\"}", "a cancel without a positive id"},
      {"{\"proto\":1,\"t\":\"hello\"}", "a second hello"},
      {"{\"proto\":1,\"t\":\"ready\"}", "a ready or credit from the host"},
      {"{\"bytes\":1,\"sid\":1,\"t\":\"credit\"}", "a ready or credit from the host"},
      {"{\"kind\":\"text\",\"sid\":1,\"t\":\"data\"}", "data or close for a sid the core does not hold"},
      {"{\"code\":1000,\"sid\":1,\"t\":\"close\"}", "data or close for a sid the core does not hold"},
  };
  const size_t count = sizeof rows / sizeof rows[0];
  uint64_t dropped = 7;
  mndw_str last = {NULL, 1};
  test_name = "dropped host frames";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
  expect_dropped(0, "");
  for (size_t at = 0; at < count; at++) {
    feed_header(rows[at][0]);
    expect_dropped(at + 1, rows[at][1]);
    quiet();
  }
  (void)expect_event(MNDW_EV_NONE);
  feed_header("{\"id\":1,\"op\":\"ping\",\"t\":\"call\"}");
  expect_header("{\"id\":1,\"t\":\"ok\"}");
  /* A field the core cannot read is as absent: the shutdown still comes. */
  feed_header("{\"deadlineMs\":\"soon\",\"t\":\"shutdown\"}");
  CHECK(expect_event(MNDW_EV_SHUTDOWN).deadline_ms == 0);
  CHECK(mndw_core_dropped(test_core, NULL, NULL) == MNDW_OK);
  /* After a final code it still reads, for the plugin's last log line. */
  CHECK(mndw_core_received(test_core, NULL, 0) == MNDW_OK);
  unsigned char frame[64];
  CHECK(mndw_core_received(test_core, frame, frame_of("{\"t\":\"trace.debug\"}", frame)) == MNDW_E_PROTOCOL);
  expect_dropped(count, rows[count - 1][1]);
  CHECK(mndw_core_dropped(NULL, &dropped, &last) == MNDW_E_ARGUMENT && dropped == 0 && str_is(last, ""));
  mndw_core_destroy(test_core);
  test_core = NULL;
}

static void accepted_boundary(size_t header_len, size_t body_len) {
  static const char prefix[] = "{\"id\":1,\"t\":\"cancel\",\"x\":\"";
  static const char suffix[] = "\"}";
  unsigned char *body = malloc(body_len);
  unsigned char *frame = malloc(4 + body_len);
  CHECK(body != NULL && frame != NULL);

  const size_t fixed = sizeof prefix - 1 + sizeof suffix - 1;
  CHECK(header_len >= fixed);
  CHECK(body_len >= header_len + 1);
  memcpy(body, prefix, sizeof prefix - 1);
  memset(body + sizeof prefix - 1, 'x', header_len - fixed);
  memcpy(body + header_len - (sizeof suffix - 1), suffix, sizeof suffix - 1);
  body[header_len] = '\n';
  memset(body + header_len + 1, 'x', body_len - header_len - 1);
  const size_t len = make_frame(frame, body, body_len);
  CHECK(mndw_core_received(test_core, frame, len) == MNDW_OK);
  free(frame);
  free(body);
}

static void exact_limits(void) {
  const size_t max_header = 16 * 1024;
  const size_t max_body = max_header + 1 + 4 * 1024 * 1024;

  test_name = "host header at 16 KiB limit";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
  accepted_boundary(max_header, max_header + 1);
  discard_output();
  mndw_core_destroy(test_core);
  test_core = NULL;

  /* A guest checks only the frame ceiling: the host sends no call payload above 1 MiB, and one that comes is read. */
  test_name = "host body at limit";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
  static const char call_header[] = "{\"id\":1,\"op\":\"unknown\",\"t\":\"call\"}";
  const size_t call_header_len = sizeof call_header - 1;
  const size_t body_payload_len = max_body - call_header_len - 1;
  unsigned char *body_at_limit = malloc(max_body);
  unsigned char *frame_at_limit = malloc(4 + max_body);
  CHECK(body_at_limit != NULL && frame_at_limit != NULL);
  memcpy(body_at_limit, call_header, call_header_len);
  body_at_limit[call_header_len] = '\n';
  memset(body_at_limit + call_header_len + 1, 'x', body_payload_len);
  const size_t frame_len = make_frame(frame_at_limit, body_at_limit, max_body);
  CHECK(mndw_core_received(test_core, frame_at_limit, frame_len) == MNDW_OK);
  const void *body_output = NULL;
  size_t body_output_len = 0;
  CHECK(mndw_core_pending_output(test_core, &body_output, &body_output_len) == MNDW_OK && body_output_len > 0);
  CHECK(contains_bytes(body_output, body_output_len, "unsupported"));
  free(frame_at_limit);
  free(body_at_limit);
  mndw_core_destroy(test_core);
  test_core = NULL;

  test_name = "host call payload at 1 MiB limit";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();
  static const char header[] = "{\"id\":1,\"op\":\"unknown\",\"t\":\"call\"}";
  const size_t header_len = sizeof header - 1;
  const size_t payload_len = 1024 * 1024;
  const size_t body_len = header_len + 1 + payload_len;
  unsigned char *body = malloc(body_len);
  unsigned char *frame = malloc(4 + body_len);
  CHECK(body != NULL && frame != NULL);
  memcpy(body, header, header_len);
  body[header_len] = '\n';
  memset(body + header_len + 1, 'x', payload_len);
  const size_t len = make_frame(frame, body, body_len);
  CHECK(mndw_core_received(test_core, frame, len) == MNDW_OK);
  const void *output = NULL;
  size_t output_len = 0;
  CHECK(mndw_core_pending_output(test_core, &output, &output_len) == MNDW_OK && output_len > 0);
  CHECK(contains_bytes(output, output_len, "unsupported"));
  CHECK(!contains_bytes(output, output_len, "limit"));
  free(frame);
  free(body);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

void frames_test(void) {
  for (size_t which = 0; which < BAD_FRAMES; which++) {
    static char label[32];
    snprintf(label, sizeof label, "bad host frame %zu", which);
    test_name = label;
    for (size_t mode = 0; mode < 3; mode++) {
      chunk = mode == 0 ? 0 : (mode == 1 ? 7 : 1);
      CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
      greet();
      bad_frame(which);
      mndw_core_destroy(test_core);
      test_core = NULL;
    }
  }
  exact_limits();
  dropped_frames();
}
