#include "mndw_core.h"

#include <stdio.h>

enum { TAG_NOTICE = 1 };

void send_test_notice(mndw_core *core) {
  static const mndw_translation texts[] = {
      {MNDW_STR_INIT("ru"), MNDW_STR_INIT("Проверочное сообщение от плагина")},
  };
  uint64_t call_id = 0;
  const mndw_status status =
      mndw_core_events_publish(core, MNDW_LIT("test"), MNDW_LIT("info"), MNDW_LIT("Test notice from the plugin"), texts,
                               1, TAG_NOTICE, &call_id);
  if (status != MNDW_OK) {
    fprintf(stderr, "notice failed (%s): %s\n", mndw_status_name(status), mndw_core_error_text(core));
  }
}

void report_notice_result(FILE *output, const mndw_event *event) {
  if (event->kind != MNDW_EV_CALL_RESULT || event->tag != TAG_NOTICE || event->code == MNDW_OK) { return; }
  const char *message = event->message.ptr == NULL ? "" : event->message.ptr;
  fprintf(output, "notice failed (%s): %.*s\n", mndw_status_name(event->code), (int)event->message.len, message);
}
