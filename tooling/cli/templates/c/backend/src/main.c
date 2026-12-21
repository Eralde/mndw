#include "mndw_core.h"

#include <stdio.h>
#include <string.h>

typedef struct {
  int failed;
} app_state;

static const mndw_header JSON_HEADER = {MNDW_STR_INIT("content-type"), MNDW_STR_INIT("application/json")};
static const char JSON_BODY[] = "{\"message\":\"Hello from C\"}";
static const char NOT_FOUND_BODY[] = "{\"error\":\"NOT_FOUND\",\"message\":\"not found\"}";

static int same_text(mndw_str value, const char *text) {
  const size_t length = strlen(text);

  return value.ptr != NULL && value.len == length && (length == 0 || memcmp(value.ptr, text, length) == 0);
}

static int fail(mndw_core *core, app_state *state, mndw_status status, const char *action) {
  fprintf(stderr, "%s: %s: %s\n", action, mndw_status_name(status), mndw_core_error_text(core));
  state->failed = 1;

  return 1;
}

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  app_state *state = user;

  if (event->kind == MNDW_EV_HELLO) {
    const mndw_status status = mndw_core_ready(core);

    if (status != MNDW_OK) { return fail(core, state, status, "mndw_core_ready"); }
  } else if (event->kind == MNDW_EV_HTTP_REQUEST) {
    const mndw_status status = same_text(event->route, "hello")
      ? mndw_core_http_respond(core, event->id, 200, &JSON_HEADER, 1, JSON_BODY, sizeof(JSON_BODY) - 1)
      : mndw_core_http_respond(core, event->id, 404, &JSON_HEADER, 1, NOT_FOUND_BODY, sizeof(NOT_FOUND_BODY) - 1);

    if (status != MNDW_OK) { return fail(core, state, status, "respond to HTTP request"); }
  } else if (event->kind == MNDW_EV_SHUTDOWN) {
    return 1;
  }

  return 0;
}

int main(void) {
  mndw_core *core = NULL;
  app_state state = {0};
  const mndw_status create_status = mndw_core_create(MNDW_CORE_ABI, &core);

  if (create_status != MNDW_OK) {
    fprintf(stderr, "mndw_core_create: %s\n", mndw_status_name(create_status));

    return 1;
  }

  /* The host passes the plugin connection on fd 3. */
  const mndw_status run_status = mndw_run(core, 3, on_event, &state);

  if (run_status != MNDW_OK) { (void)fail(core, &state, run_status, "mndw_run"); }

  mndw_core_destroy(core);

  return state.failed ? 1 : 0;
}
