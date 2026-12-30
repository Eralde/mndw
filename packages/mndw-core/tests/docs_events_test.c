#define MNDW_DOCS_EVENTS_TEST
#include "docs_events_example.c"

#include "check.h"

void docs_events_test(void) {
  mndw_core *core = NULL;
  CHECK(mndw_core_create(MNDW_CORE_ABI, &core) == MNDW_OK);

  events_app app = {0};
  memcpy(app.last_event_id, "cursor-1", sizeof("cursor-1"));
  const mndw_event save = {.kind = MNDW_EV_TIMER, .id = TIMER_SAVE};
  CHECK(on_event(core, &save, &app) == 0);
  CHECK(app.pending_calls == 0 && !app.retry_armed && !app.failed);
  const void *output = NULL;
  size_t output_len = 1;
  CHECK(mndw_core_pending_output(core, &output, &output_len) == MNDW_OK && output_len == 0);

  app.retry_armed = 1;
  app.stopping = 1;
  const mndw_event retry_answer = {.kind = MNDW_EV_CALL_RESULT, .tag = TAG_RETRY_TIMER, .code = MNDW_OK};
  CHECK(on_event(core, &retry_answer, &app) == 1);
  CHECK(app.retry_armed);
  const mndw_event retry_timer = {.kind = MNDW_EV_TIMER, .id = TIMER_RETRY};
  CHECK(on_event(core, &retry_timer, &app) == 0);
  CHECK(!app.retry_armed);

  app.retry_armed = 1;
  const mndw_event retry_error = {.kind = MNDW_EV_CALL_RESULT, .tag = TAG_RETRY_TIMER, .code = MNDW_E_LIMIT};
  CHECK(on_event(core, &retry_error, &app) == 1);
  CHECK(!app.retry_armed);

  mndw_core_destroy(core);
}
