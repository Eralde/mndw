#include "docs_notice_example.c"

#include "check.h"

void docs_notice_test(void) {
  test_name = "docs notice example reports the daemon error";
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  greet();

  send_test_notice(test_core);
  expect_header(
      "{\"id\":1,\"key\":\"test\",\"level\":\"info\",\"op\":\"events.publish\",\"t\":\"call\","
      "\"text\":\"Test notice from the plugin\",\"texts\":{\"ru\":\"Проверочное сообщение от плагина\"}}");

  feed_header("{\"code\":\"bad_request\",\"id\":1,\"message\":\"bad_request: notice refused\",\"t\":\"err\"}");
  const mndw_event result = expect_result(1, MNDW_E_BAD_REQUEST);
  CHECK(result.tag == TAG_NOTICE);
  FILE *output = tmpfile();
  CHECK(output != NULL);
  report_notice_result(output, &result);
  CHECK(fflush(output) == 0 && fseek(output, 0, SEEK_SET) == 0);
  char reported[128] = {0};
  CHECK(fread(reported, 1, sizeof(reported) - 1, output) > 0);
  CHECK(strcmp(reported, "notice failed (bad_request): bad_request: notice refused\n") == 0);
  fclose(output);

  mndw_core_destroy(test_core);
  test_core = NULL;
}
