#ifndef MNDW_CORE_TEST_CHECK_H
#define MNDW_CORE_TEST_CHECK_H

#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mndw_core.h"

extern int checks;
extern size_t chunk;
extern const char *test_name;
extern mndw_core *test_core;

/* Set only by the replay's allocation sweep: a failed CHECK then records its line and jumps back, since a refused
 * allocation may be the cause. Static, so each test file has its own and none needs to define it. */
static jmp_buf *check_escape;
static int check_failed_line;

#define CHECK(condition)                                                                                \
  do {                                                                                                  \
    if (!(condition)) {                                                                                 \
      if (check_escape != NULL) {                                                                       \
        check_failed_line = __LINE__;                                                                   \
        longjmp(*check_escape, 1);                                                                      \
      }                                                                                                 \
      fprintf(stderr, "FAIL %s (chunk %zu) line %d: %s [%s]\n", test_name, chunk, __LINE__, #condition, \
              mndw_core_error_text(test_core));                                                         \
      exit(1);                                                                                          \
    }                                                                                                   \
    checks++;                                                                                           \
  } while (0)

/* A buffer of at least `len` bytes, the same one each time, so a CHECK that jumps out of a helper leaks nothing. */
static inline unsigned char *check_scratch(size_t len) {
  static unsigned char *buffer;
  static size_t size;
  if (len > size) {
    free(buffer);
    buffer = malloc(len);
    size = buffer != NULL ? len : 0;
  }
  return buffer;
}

/* Feeds `bytes` to test_core in pieces of `chunk` bytes (0: whole). Byte by byte becomes 4,093-byte pieces above
 * 64 KiB, which keeps the large frames fast under QEMU. */
static inline void feed_bytes(const unsigned char *bytes, size_t len) {
  size_t step = chunk == 0 ? len : (chunk == 1 && len > 65536 ? 4093 : chunk);
  for (size_t at = 0; at < len; at += step) {
    const size_t part = len - at < step ? len - at : step;
    CHECK(mndw_core_received(test_core, bytes + at, part) == MNDW_OK);
  }
}

/* A frame of `header` and no payload; `out` has room for it. */
static inline size_t frame_of(const char *header, unsigned char *out) {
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

/* Feeds one host frame of `header` and no payload. */
static inline void feed_header(const char *header) {
  unsigned char *frame = check_scratch(strlen(header) + 5);
  CHECK(frame != NULL);
  feed_bytes(frame, frame_of(header, frame));
}

static inline size_t frame_with_payload(const char *header, const void *payload, size_t payload_len,
                                        unsigned char *out) {
  const size_t header_len = strlen(header);
  const size_t body_len = header_len + 1 + payload_len;
  out[0] = (unsigned char)(body_len >> 24);
  out[1] = (unsigned char)(body_len >> 16);
  out[2] = (unsigned char)(body_len >> 8);
  out[3] = (unsigned char)body_len;
  memcpy(out + 4, header, header_len);
  out[4 + header_len] = '\n';
  if (payload_len > 0) {
    CHECK(payload != NULL);
    memcpy(out + 5 + header_len, payload, payload_len);
  }
  return 4 + body_len;
}

static inline void feed_payload(const char *header, const void *payload, size_t payload_len) {
  const size_t header_len = strlen(header);
  unsigned char *frame = check_scratch(4 + header_len + 1 + payload_len);
  CHECK(frame != NULL);
  feed_bytes(frame, frame_with_payload(header, payload, payload_len, frame));
}

/* The core's next output is exactly `want`, taken in halves. */
static inline void expect_output(const unsigned char *want, size_t want_len) {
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

/* The core's next output is one frame of `header` and no payload. */
static inline void expect_header(const char *header) {
  unsigned char *frame = check_scratch(strlen(header) + 5);
  CHECK(frame != NULL);
  expect_output(frame, frame_of(header, frame));
}

static inline void expect_wire_frame(const char *header, const void *payload, size_t payload_len) {
  const size_t header_len = strlen(header);
  unsigned char *frame = check_scratch(4 + header_len + 1 + payload_len);
  CHECK(frame != NULL);
  expect_output(frame, frame_with_payload(header, payload, payload_len, frame));
}

/* Nothing is queued for the host. */
static inline void quiet(void) {
  size_t queued = 1;
  CHECK(mndw_core_output_queued(test_core, &queued) == MNDW_OK && queued == 0);
}

static inline mndw_event expect_event(uint32_t kind) {
  mndw_event got;
  CHECK(mndw_core_next_event(test_core, &got) == MNDW_OK);
  CHECK(got.kind == kind);
  return got;
}

static inline mndw_event accept_websocket(uint64_t id, uint64_t sid, uint32_t window, uint64_t tag) {
  char header[256];
  snprintf(header, sizeof header,
           "{\"headers\":{},\"id\":%llu,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\","
           "\"route\":\"r\",\"sid\":%llu,\"t\":\"call\"}",
           (unsigned long long)id, (unsigned long long)sid);
  feed_header(header);
  mndw_event opened = expect_event(MNDW_EV_WS_OPEN);
  CHECK(opened.id == id && opened.sid == sid);
  CHECK(mndw_core_ws_accept(test_core, id, window, tag) == MNDW_OK);
  if (window > 0) {
    snprintf(header, sizeof header, "{\"id\":%llu,\"t\":\"ok\",\"window\":%u}", (unsigned long long)id, window);
  } else {
    snprintf(header, sizeof header, "{\"id\":%llu,\"t\":\"ok\"}", (unsigned long long)id);
  }
  expect_header(header);
  return opened;
}

/* The next event is the CALL_RESULT of call `id`, with `code`. */
static inline mndw_event expect_result(uint64_t id, mndw_status code) {
  mndw_event result = expect_event(MNDW_EV_CALL_RESULT);
  CHECK(result.id == id && result.code == code);
  return result;
}

static inline void discard_output(void) {
  const void *out = NULL;
  size_t out_len = 0;
  CHECK(mndw_core_pending_output(test_core, &out, &out_len) == MNDW_OK);
  while (out_len > 0) {
    CHECK(mndw_core_written(test_core, out_len) == MNDW_OK);
    CHECK(mndw_core_pending_output(test_core, &out, &out_len) == MNDW_OK);
  }
}

/* The handshake of a fragment: a hello, then ready, with the output discarded unread. */
static inline void greet(void) {
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  discard_output();
}

static inline int str_is(mndw_str got, const char *want) {
  return got.len == strlen(want) && memcmp(got.ptr, want, got.len) == 0 && got.ptr[got.len] == '\0';
}

/* The core has dropped `want` host frames, the last with text `last` (any text when NULL). */
static inline void expect_dropped(uint64_t want, const char *last) {
  uint64_t count = 0;
  mndw_str text = {NULL, 0};
  CHECK(mndw_core_dropped(test_core, &count, &text) == MNDW_OK && count == want);
  CHECK(last != NULL ? str_is(text, last) : text.len > 0);
}

static inline void expect_no_drops(void) {
  uint64_t count = 1;
  mndw_str last = {NULL, 0};
  CHECK(mndw_core_dropped(test_core, &count, &last) == MNDW_OK && count == 0 && last.len == 0);
}

#endif
