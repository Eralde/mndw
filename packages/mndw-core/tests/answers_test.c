/* The answers to host calls: the ready, http_respond, ws_accept and refuse rows of the "races pass, mistakes return
 * a code" table, the rules under it, and the host's cancel. */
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

static void request(uint64_t id) {
  char header[160];
  snprintf(header, sizeof header,
           "{\"headers\":{},\"id\":%llu,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"state\","
           "\"t\":\"call\"}",
           (unsigned long long)id);
  feed_header(header);
}

static void ws_open(uint64_t id, uint64_t sid) {
  char header[160];
  snprintf(header, sizeof header,
           "{\"headers\":{},\"id\":%llu,\"op\":\"ws.open\",\"protocol\":\"chat, json\",\"query\":\"a=1\","
           "\"route\":\"trace\",\"sid\":%llu,\"t\":\"call\"}",
           (unsigned long long)id, (unsigned long long)sid);
  feed_header(header);
}

/* The host cancels call `id`; the core answers at once. */
static void host_cancel(uint64_t id) {
  char header[128];
  snprintf(header, sizeof header, "{\"id\":%llu,\"t\":\"cancel\"}", (unsigned long long)id);
  feed_header(header);
  snprintf(header, sizeof header, "{\"code\":\"canceled\",\"id\":%llu,\"message\":\"request canceled\",\"t\":\"err\"}",
           (unsigned long long)id);
  expect_header(header);
}

static mndw_status respond(uint64_t id, uint32_t status) {
  return mndw_core_http_respond(test_core, id, status, NULL, 0, NULL, 0);
}

static mndw_status refuse(uint64_t id, mndw_status code, uint32_t http_status) {
  return mndw_core_refuse(test_core, id, code, http_status, MNDW_LIT("no"));
}

static void ready_row(void) {
  mndw_event event;
  test_name = "ready: before HELLO";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_core_ready(test_core) == MNDW_E_STATE);
  quiet();
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  CHECK(mndw_core_next_event(test_core, &event) == MNDW_OK && event.kind == MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
  expect_header("{\"proto\":1,\"t\":\"ready\"}");
  finish();

  begin("ready: a second time");
  CHECK(mndw_core_ready(test_core) == MNDW_E_STATE);
  quiet();
  finish();

  begin("ready: after end");
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(mndw_core_ready(test_core) == MNDW_E_CLOSED);
  quiet();
  finish();
}

static void http_respond_row(void) {
  begin("http_respond: answered");
  request(1);
  CHECK(respond(1, 204) == MNDW_OK);
  expect_header("{\"id\":1,\"status\":204,\"t\":\"ok\"}");
  CHECK(respond(1, 200) == MNDW_E_STATE);
  quiet();
  finish();

  begin("http_respond: canceled by the host");
  request(1);
  host_cancel(1);
  CHECK(respond(1, 200) == MNDW_OK);
  quiet();
  finish();

  begin("http_respond: an id the host never used");
  request(1);
  CHECK(respond(2, 200) == MNDW_E_NOT_FOUND);
  CHECK(respond(0, 200) == MNDW_E_NOT_FOUND);
  quiet();
  CHECK(respond(1, 200) == MNDW_OK);
  finish();

  begin("http_respond: arguments");
  static const unsigned char body[1024 * 1024 + 1];
  const mndw_header no_name = {{NULL, 1}, MNDW_STR_INIT("v")};
  request(1);
  ws_open(2, 7);
  request(3);
  CHECK(respond(1, 99) == MNDW_E_ARGUMENT);
  CHECK(respond(1, 1000) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_http_respond(test_core, 1, 200, NULL, 1, NULL, 0) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_http_respond(test_core, 1, 200, &no_name, 1, NULL, 0) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_http_respond(test_core, 1, 200, NULL, 0, NULL, 1) == MNDW_E_ARGUMENT);
  CHECK(respond(2, 200) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_http_respond(test_core, 1, 200, NULL, 0, body, sizeof body) == MNDW_E_LIMIT);
  quiet();
  CHECK(respond(1, 100) == MNDW_OK);
  expect_header("{\"id\":1,\"status\":100,\"t\":\"ok\"}");
  CHECK(mndw_core_http_respond(test_core, 3, 999, NULL, 0, body, sizeof body - 1) == MNDW_OK);
  discard_output();
  finish();

  /* A frame header above 16 KiB shows only when the frame is built: a dropped answer does not report it. */
  begin("http_respond: header above 16 KiB");
  static char long_value[16 * 1024];
  memset(long_value, 'a', sizeof long_value);
  const mndw_header long_header = {MNDW_STR_INIT("x-long"), {long_value, sizeof long_value}};
  request(1);
  request(2);
  host_cancel(2);
  CHECK(mndw_core_http_respond(test_core, 1, 200, &long_header, 1, NULL, 0) == MNDW_E_LIMIT);
  quiet();
  CHECK(mndw_core_http_respond(test_core, 2, 200, &long_header, 1, NULL, 0) == MNDW_OK);
  quiet();
  CHECK(respond(1, 200) == MNDW_OK);
  finish();

  /* Arguments, then state, then the id. */
  test_name = "http_respond: before ready";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  CHECK(respond(1, 99) == MNDW_E_ARGUMENT);
  CHECK(respond(1, 200) == MNDW_E_STATE);
  quiet();
  finish();

  begin("http_respond: after end");
  request(1);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(respond(1, 99) == MNDW_E_ARGUMENT);
  CHECK(respond(1, 200) == MNDW_E_CLOSED);
  CHECK(respond(2, 200) == MNDW_E_CLOSED);
  quiet();
  finish();
}

/* Names in byte order, so "X-Up" goes first; the values of a name in the order given. */
static void key_order(void) {
  static const mndw_header headers[] = {
      {MNDW_STR_INIT("x-b"), MNDW_STR_INIT("2")}, {MNDW_STR_INIT("content-type"), MNDW_STR_INIT("text/plain")},
      {MNDW_STR_INIT("x-a"), MNDW_STR_INIT("1")}, {MNDW_STR_INIT("X-Up"), MNDW_STR_INIT("u")},
      {MNDW_STR_INIT("x-b"), MNDW_STR_INIT("0")},
  };
  begin("http_respond: header names sorted");
  request(1);
  CHECK(mndw_core_http_respond(test_core, 1, 200, headers, 5, NULL, 0) == MNDW_OK);
  expect_header(
      "{\"headers\":{\"X-Up\":[\"u\"],\"content-type\":[\"text/plain\"],\"x-a\":[\"1\"],\"x-b\":[\"2\",\"0\"]},"
      "\"id\":1,\"status\":200,\"t\":\"ok\"}");
  quiet();
  finish();

  /* Enough headers that std::sort leaves insertion sort: only the tie-break keeps the values of a name in call
   * order. */
  enum { MANY = 64 };
  static char values[MANY][3];
  mndw_header many[MANY];
  char want[MANY * 6 + 96];
  size_t at_want = (size_t)snprintf(want, sizeof want, "{\"headers\":{\"a\":[");
  for (int name = 0; name < 2; name++) {
    if (name == 1) { at_want += (size_t)snprintf(want + at_want, sizeof want - at_want, "],\"b\":["); }
    for (int at = 1 - name; at < MANY; at += 2) {
      at_want += (size_t)snprintf(want + at_want, sizeof want - at_want, "%s\"%d\"", at < 2 ? "" : ",", at);
    }
  }
  snprintf(want + at_want, sizeof want - at_want, "]},\"id\":1,\"status\":200,\"t\":\"ok\"}");
  for (int at = 0; at < MANY; at++) {
    snprintf(values[at], sizeof values[at], "%d", at);
    many[at].name = at % 2 == 0 ? (mndw_str)MNDW_STR_INIT("b") : (mndw_str)MNDW_STR_INIT("a");
    many[at].value = (mndw_str){values[at], strlen(values[at])};
  }
  begin("http_respond: 64 values of two names keep their order");
  request(1);
  CHECK(mndw_core_http_respond(test_core, 1, 200, many, MANY, NULL, 0) == MNDW_OK);
  expect_header(want);
  finish();
}

static void ws_accept_row(void) {
  begin("ws_accept: answered");
  ws_open(1, 7);
  mndw_event open = expect_event(MNDW_EV_WS_OPEN);
  CHECK(open.id == 1 && open.sid == 7 && str_is(open.route, "trace") && str_is(open.query, "a=1"));
  CHECK(str_is(open.protocol, "chat, json") && open.method.len == 0 && open.payload.len == 0);
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_OK);
  expect_header("{\"id\":1,\"t\":\"ok\"}");
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_E_STATE);
  CHECK(refuse(1, MNDW_E_BUSY, 0) == MNDW_E_STATE);
  quiet();
  finish();

  begin("ws_accept: window");
  ws_open(1, 7);
  ws_open(2, 8);
  CHECK(mndw_core_ws_accept(test_core, 1, 4 * 1024 * 1024 + 1) == MNDW_E_ARGUMENT);
  quiet();
  CHECK(mndw_core_ws_accept(test_core, 1, 4 * 1024 * 1024) == MNDW_OK);
  expect_header("{\"id\":1,\"t\":\"ok\",\"window\":4194304}");
  CHECK(mndw_core_ws_accept(test_core, 2, 65536) == MNDW_OK);
  expect_header("{\"id\":2,\"t\":\"ok\",\"window\":65536}");
  finish();

  begin("ws_accept: canceled by the host");
  ws_open(1, 7);
  host_cancel(1);
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_OK);
  quiet();
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_E_STATE);
  finish();

  begin("ws_accept: an id the host never used, or an http.request");
  request(1);
  CHECK(mndw_core_ws_accept(test_core, 2, 0) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_E_ARGUMENT);
  quiet();
  CHECK(respond(1, 200) == MNDW_OK);
  finish();

  test_name = "ws_accept: before ready";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  CHECK(mndw_core_ws_accept(test_core, 1, 4 * 1024 * 1024 + 1) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_E_STATE);
  finish();

  begin("ws_accept: after end");
  ws_open(1, 7);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_E_CLOSED);
  quiet();
  finish();
}

static void refuse_row(void) {
  static const char *const names[] = {"",           "bad_request", "unsupported",        "not_permitted", "not_found",
                                      "permission", "limit",       "output_limit",       "timeout",       "canceled",
                                      "closed",     "busy",        "target_unreachable", "internal"};
  begin("refuse: the 13 codes");
  for (mndw_status code = MNDW_E_BAD_REQUEST; code <= MNDW_E_INTERNAL; code++) {
    char want[128];
    request((uint64_t)code);
    CHECK(refuse((uint64_t)code, code, 0) == MNDW_OK);
    snprintf(want, sizeof want, "{\"code\":\"%s\",\"id\":%d,\"message\":\"no\",\"t\":\"err\"}", names[code], code);
    expect_header(want);
  }
  CHECK(refuse(1, MNDW_E_BUSY, 0) == MNDW_E_STATE);
  quiet();
  finish();

  begin("refuse: arguments");
  request(1);
  ws_open(2, 7);
  CHECK(refuse(1, MNDW_OK, 0) == MNDW_E_ARGUMENT);
  CHECK(refuse(1, MNDW_E_INTERNAL + 1, 0) == MNDW_E_ARGUMENT);
  CHECK(refuse(1, MNDW_E_ARGUMENT, 0) == MNDW_E_ARGUMENT);
  CHECK(refuse(1, MNDW_E_BUSY, 503) == MNDW_E_ARGUMENT);
  CHECK(refuse(2, MNDW_E_BUSY, 402) == MNDW_E_ARGUMENT);
  CHECK(refuse(2, MNDW_E_BUSY, 200) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_refuse(test_core, 1, MNDW_E_BUSY, 0, NULL, 1) == MNDW_E_ARGUMENT);
  quiet();
  CHECK(mndw_core_refuse(test_core, 1, MNDW_E_BUSY, 0, NULL, 0) == MNDW_OK);
  expect_header("{\"code\":\"busy\",\"id\":1,\"message\":\"\",\"t\":\"err\"}");
  CHECK(refuse(2, MNDW_E_PERMISSION, 0) == MNDW_OK);
  expect_header("{\"code\":\"permission\",\"id\":2,\"message\":\"no\",\"t\":\"err\"}");
  finish();

  begin("refuse: the ws.open statuses");
  static const uint32_t statuses[] = {400, 401, 403, 404, 409, 429, 503};
  for (size_t at = 0; at < sizeof statuses / sizeof statuses[0]; at++) {
    char want[128];
    ws_open(at + 1, at + 1);
    CHECK(refuse(at + 1, MNDW_E_NOT_PERMITTED, statuses[at]) == MNDW_OK);
    snprintf(want, sizeof want,
             "{\"code\":\"not_permitted\",\"id\":%zu,\"message\":\"no\",\"status\":%u,\"t\":\"err\"}", at + 1,
             (unsigned)statuses[at]);
    expect_header(want);
  }
  finish();

  begin("refuse: canceled by the host, or never used");
  ws_open(1, 7);
  host_cancel(1);
  CHECK(refuse(2, MNDW_E_BUSY, 0) == MNDW_E_NOT_FOUND);
  CHECK(refuse(1, MNDW_E_BUSY, 503) == MNDW_OK);
  CHECK(refuse(1, MNDW_E_BUSY, 503) == MNDW_E_STATE);
  quiet();
  finish();

  test_name = "refuse: before ready";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  CHECK(refuse(1, MNDW_OK, 0) == MNDW_E_ARGUMENT);
  CHECK(refuse(1, MNDW_E_BUSY, 0) == MNDW_E_STATE);
  finish();

  begin("refuse: after end");
  request(1);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(refuse(1, MNDW_E_BUSY, 0) == MNDW_E_CLOSED);
  quiet();
  finish();
}

static void host_cancels(void) {
  begin("an answer before its CANCELED is pulled, then again");
  request(1);
  host_cancel(1);
  CHECK(respond(1, 200) == MNDW_OK);
  CHECK(respond(1, 200) == MNDW_E_STATE);
  quiet();
  CHECK(expect_event(MNDW_EV_HTTP_REQUEST).id == 1);
  CHECK(expect_event(MNDW_EV_CANCELED).id == 1);
  (void)expect_event(MNDW_EV_NONE);
  finish();

  begin("a second host cancel, a cancel of an answered call, and of an unknown id");
  request(1);
  request(2);
  host_cancel(1);
  feed_header("{\"id\":1,\"t\":\"cancel\"}");
  CHECK(respond(2, 200) == MNDW_OK);
  discard_output();
  feed_header("{\"id\":2,\"t\":\"cancel\"}");
  feed_header("{\"id\":9,\"t\":\"cancel\"}");
  quiet();
  CHECK(expect_event(MNDW_EV_HTTP_REQUEST).id == 1);
  CHECK(expect_event(MNDW_EV_HTTP_REQUEST).id == 2);
  CHECK(expect_event(MNDW_EV_CANCELED).id == 1);
  (void)expect_event(MNDW_EV_NONE);
  CHECK(respond(1, 200) == MNDW_OK);
  quiet();
  finish();

  /* The core remembers 256 canceled ids: the oldest of 257 is forgotten, and its answer is a mistake. */
  begin("257 canceled calls");
  for (uint64_t id = 1; id <= 257; id++) {
    request(id);
    host_cancel(id);
  }
  CHECK(respond(1, 200) == MNDW_E_STATE);
  CHECK(respond(2, 200) == MNDW_OK);
  CHECK(respond(257, 200) == MNDW_OK);
  quiet();
  finish();
}

/* A mistake shows also when the race drops the answer; what shows only when the frame is built does not. */
static void dropped_answers(void) {
  begin("a kind mistake on a dropped call");
  ws_open(1, 7);
  request(2);
  host_cancel(1);
  host_cancel(2);
  CHECK(respond(1, 200) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_ws_accept(test_core, 2, 0) == MNDW_E_ARGUMENT);
  CHECK(refuse(2, MNDW_E_BUSY, 503) == MNDW_E_ARGUMENT);
  quiet();
  CHECK(mndw_core_ws_accept(test_core, 1, 0) == MNDW_OK);
  CHECK(respond(2, 200) == MNDW_OK);
  quiet();
  finish();

  begin("text that is not UTF-8 in a dropped answer");
  static const mndw_header not_utf8 = {MNDW_STR_INIT("x-a"), MNDW_STR_INIT("\xff")};
  request(1);
  ws_open(2, 7);
  host_cancel(1);
  host_cancel(2);
  CHECK(mndw_core_http_respond(test_core, 1, 200, &not_utf8, 1, NULL, 0) == MNDW_OK);
  CHECK(mndw_core_refuse(test_core, 2, MNDW_E_BUSY, 0, MNDW_LIT("\xc3(")) == MNDW_OK);
  quiet();
  finish();
}

/* The core answers a ping, an unknown operation and an oversized call itself: their ids were used, so a plugin's
 * answer to one is a second answer, not an unknown id. Each is checked while its id is the highest so far. */
static void ids_the_core_answered(void) {
  static const char oversized[] = "{\"id\":7,\"op\":\"http.request\",\"t\":\"call\"}";
  const size_t header_len = sizeof oversized - 1;
  const size_t body = header_len + 1 + 1024 * 1024 + 1;
  unsigned char *frame = calloc(1, 4 + body);
  CHECK(frame != NULL);
  frame[0] = (unsigned char)(body >> 24);
  frame[1] = (unsigned char)(body >> 16);
  frame[2] = (unsigned char)(body >> 8);
  frame[3] = (unsigned char)body;
  memcpy(frame + 4, oversized, header_len);
  frame[4 + header_len] = '\n';

  begin("answers to the ids of a ping, an unknown operation and an oversized call");
  feed_header("{\"id\":5,\"op\":\"ping\",\"t\":\"call\"}");
  expect_header("{\"id\":5,\"t\":\"ok\"}");
  CHECK(respond(5, 200) == MNDW_E_STATE);
  feed_header("{\"id\":6,\"op\":\"diagnostics\",\"t\":\"call\"}");
  expect_header("{\"code\":\"unsupported\",\"id\":6,\"message\":\"unsupported operation\",\"t\":\"err\"}");
  CHECK(respond(6, 200) == MNDW_E_STATE);
  feed_bytes(frame, 4 + body);
  free(frame);
  expect_header("{\"code\":\"limit\",\"id\":7,\"message\":\"call payload exceeds limit\",\"t\":\"err\"}");
  CHECK(respond(7, 200) == MNDW_E_STATE);
  (void)expect_event(MNDW_EV_NONE);
  CHECK(respond(8, 200) == MNDW_E_NOT_FOUND);
  quiet();
  finish();
}

/* Host frames the answers rely on: each one is the host's mistake and final. */
static void bad_host_calls(void) {
  static const char *const headers[] = {
      "{\"headers\":{},\"id\":1,\"op\":\"http.request\",\"query\":\"\",\"route\":\"state\",\"t\":\"call\"}",
      "{\"headers\":{},\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":7,\"t\":\"call\"}",
      "{\"headers\":{},\"id\":1,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\",\"route\":\"r\",\"t\":\"call\"}",
      "{\"id\":1,\"op\":\"ws.open\",\"protocol\":\"\",\"query\":\"\",\"route\":\"r\",\"sid\":0,\"t\":\"call\"}",
      "{\"headers\":{},\"id\":1,\"op\":\"ws.open\",\"protocol\":\"\",\"route\":\"r\",\"sid\":1,\"t\":\"call\"}",
      "{\"headers\":{},\"id\":1,\"op\":\"ws.open\",\"query\":\"\",\"route\":\"r\",\"sid\":1,\"t\":\"call\"}",
  };
  for (size_t at = 0; at < sizeof headers / sizeof headers[0]; at++) {
    unsigned char frame[256];
    begin(headers[at]);
    CHECK(mndw_core_received(test_core, frame, frame_of(headers[at], frame)) == MNDW_E_PROTOCOL);
    finish();
  }

  begin("a second http.request with a pending id");
  request(1);
  unsigned char frame[256];
  const size_t len = frame_of(
      "{\"headers\":{},\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"state\","
      "\"t\":\"call\"}",
      frame);
  CHECK(mndw_core_received(test_core, frame, len) == MNDW_E_PROTOCOL);
  finish();
}

void answers_test(void) {
  chunk = 0;
  ready_row();
  http_respond_row();
  key_order();
  ws_accept_row();
  refuse_row();
  host_cancels();
  dropped_answers();
  ids_the_core_answered();
  bad_host_calls();
}
