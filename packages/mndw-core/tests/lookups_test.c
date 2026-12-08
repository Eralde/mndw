/* The lookups that list and classify: event_count, event_key and event_type, beside event_int and event_str. */
#include <stdio.h>
#include <string.h>

#include "check.h"

static void begin(const char *name) {
  test_name = name;
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
}

static void finish(void) {
  mndw_core_destroy(test_core);
  test_core = NULL;
}

static int key_is(const char *pointer, size_t index, const char *want) {
  mndw_str key;
  return mndw_core_event_key(test_core, pointer, index, &key) == MNDW_OK && str_is(key, want);
}

static int count_is(const char *pointer, size_t want) {
  size_t count = 0;
  return mndw_core_event_count(test_core, pointer, &count) == MNDW_OK && count == want;
}

static int type_is(const char *pointer, uint32_t want) {
  uint32_t type = 0;
  return mndw_core_event_type(test_core, pointer, &type) == MNDW_OK && type == want;
}

/* A HELLO whose keys are not sorted: names come out in the host's order. */
static void hello_lists(void) {
  begin("hello: names and counts in the host's order");
  feed_header(
      "{\"t\":\"hello\",\"proto\":1,\"args\":[\"-v\",7,null],\"services\":{\"storage\":1,\"core\":1,\"process\":1},"
      "\"plugin\":{\"id\":\"p\"}}");
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(count_is("", 5));
  CHECK(key_is("", 0, "t") && key_is("", 1, "proto") && key_is("", 2, "args"));
  CHECK(key_is("", 3, "services") && key_is("", 4, "plugin"));
  CHECK(count_is("/args", 3));
  CHECK(type_is("/args/0", MNDW_JSON_STRING) && type_is("/args/1", MNDW_JSON_INT));
  CHECK(type_is("/args/2", MNDW_JSON_NULL));
  CHECK(count_is("/services", 3));
  CHECK(key_is("/services", 0, "storage") && key_is("/services", 1, "core") && key_is("/services", 2, "process"));
  finish();
}

static void request_headers(void) {
  begin("http.request: header names and a repeated header");
  greet();
  feed_header(
      "{\"headers\":{\"x-a\":[\"1\",\"2\"],\"content-type\":[\"text/plain\"]},\"id\":1,\"method\":\"GET\","
      "\"op\":\"http.request\",\"query\":\"\",\"route\":\"state\",\"t\":\"call\"}");
  (void)expect_event(MNDW_EV_HTTP_REQUEST);
  CHECK(count_is("/headers", 2));
  CHECK(key_is("/headers", 0, "x-a") && key_is("/headers", 1, "content-type"));
  CHECK(count_is("/headers/x-a", 2) && count_is("/headers/content-type", 1));
  finish();
}

static void types(void) {
  begin("event_type");
  feed_header(
      "{\"t\":\"hello\",\"proto\":1,\"n\":null,\"f\":false,\"tr\":true,\"i\":-3,\"r\":0.5,\"one\":1.0,\"e\":1e2,"
      "\"s\":\"x\",\"a\":[],\"o\":{},\"u\":9223372036854775808,\"big\":18446744073709551616,"
      "\"low\":-123456789012345678901234567890,\"inf\":1e400,\"a\\u0041\":1}");
  (void)expect_event(MNDW_EV_HELLO);
  CHECK(type_is("/n", MNDW_JSON_NULL) && type_is("/f", MNDW_JSON_FALSE) && type_is("/tr", MNDW_JSON_TRUE));
  CHECK(type_is("/i", MNDW_JSON_INT) && type_is("/r", MNDW_JSON_REAL) && type_is("/s", MNDW_JSON_STRING));
  CHECK(type_is("/a", MNDW_JSON_ARRAY) && type_is("/o", MNDW_JSON_OBJECT) && type_is("", MNDW_JSON_OBJECT));
  CHECK(type_is("/one", MNDW_JSON_REAL) && type_is("/e", MNDW_JSON_REAL) && type_is("/inf", MNDW_JSON_REAL));
  /* Integers that event_int cannot read are still integers. */
  int64_t number = 0;
  CHECK(type_is("/u", MNDW_JSON_INT) && mndw_core_event_int(test_core, "/u", &number) == MNDW_E_NOT_FOUND);
  CHECK(type_is("/big", MNDW_JSON_INT) && type_is("/low", MNDW_JSON_INT));
  uint32_t type = 0;
  CHECK(mndw_core_event_type(test_core, "/absent", &type) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_type(test_core, "/a/0", &type) == MNDW_E_NOT_FOUND);

  /* count and key only on what they name. */
  size_t count = 0;
  mndw_str key;
  CHECK(count_is("/a", 0) && count_is("/o", 0));
  CHECK(mndw_core_event_count(test_core, "/s", &count) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_count(test_core, "/i", &count) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_count(test_core, "/absent", &count) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_key(test_core, "/a", 0, &key) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_key(test_core, "/o", 0, &key) == MNDW_E_NOT_FOUND);
  CHECK(count_is("", 17));
  CHECK(mndw_core_event_key(test_core, "", 17, &key) == MNDW_E_NOT_FOUND);
  /* A name escaped on the wire comes out unescaped, with a NUL after it. */
  CHECK(key_is("", 16, "aA"));
  finish();
}

static void mistakes(void) {
  static const char *const pointers[] = {"x", "/~2"};
  size_t count = 0;
  mndw_str key;
  uint32_t type = 0;
  begin("lookups: a pointer that is not RFC 6901, and nulls");
  feed_header("{\"proto\":1,\"t\":\"hello\"}");
  (void)expect_event(MNDW_EV_HELLO);
  for (size_t at = 0; at < sizeof pointers / sizeof pointers[0]; at++) {
    CHECK(mndw_core_event_count(test_core, pointers[at], &count) == MNDW_E_ARGUMENT);
    CHECK(mndw_core_event_key(test_core, pointers[at], 0, &key) == MNDW_E_ARGUMENT);
    CHECK(mndw_core_event_type(test_core, pointers[at], &type) == MNDW_E_ARGUMENT);
  }
  CHECK(mndw_core_event_count(test_core, NULL, &count) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_count(test_core, "", NULL) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_key(test_core, NULL, 0, &key) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_key(test_core, "", 0, NULL) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_type(test_core, NULL, &type) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_type(test_core, "", NULL) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_count(NULL, "", &count) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_key(NULL, "", 0, &key) == MNDW_E_ARGUMENT);
  CHECK(mndw_core_event_type(NULL, "", &type) == MNDW_E_ARGUMENT);
  CHECK(type_is("", MNDW_JSON_OBJECT));
  finish();

  begin("lookups: no event, and an event the core made itself");
  CHECK(mndw_core_event_type(test_core, "", &type) == MNDW_E_NOT_FOUND);
  greet();
  feed_header(
      "{\"headers\":{},\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"state\","
      "\"t\":\"call\"}");
  feed_header("{\"id\":1,\"t\":\"cancel\"}");
  (void)expect_event(MNDW_EV_HTTP_REQUEST);
  mndw_event canceled = expect_event(MNDW_EV_CANCELED);
  CHECK(canceled.header.len == 0);
  CHECK(mndw_core_event_count(test_core, "", &count) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_key(test_core, "", 0, &key) == MNDW_E_NOT_FOUND);
  CHECK(mndw_core_event_type(test_core, "", &type) == MNDW_E_NOT_FOUND);
  (void)expect_event(MNDW_EV_NONE);
  CHECK(mndw_core_event_type(test_core, "", &type) == MNDW_E_NOT_FOUND);
  finish();
}

void lookups_test(void) {
  chunk = 0;
  hello_lists();
  request_headers();
  types();
  mistakes();
}
