#include <string.h>

#include "mndw_core.h"

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  (void)user;
  if (event->kind == MNDW_EV_HELLO) { return mndw_core_ready(core) != MNDW_OK; }
  if (event->kind == MNDW_EV_HTTP_REQUEST) {
    const uint32_t status = event->route.len == 4 && memcmp(event->route.ptr, "ping", 4) == 0 ? 204 : 404;
    return mndw_core_http_respond(core, event->id, status, NULL, 0, NULL, 0) != MNDW_OK;
  }
  if (event->kind == MNDW_EV_WS_OPEN) {
    if (event->route.len == 4 && memcmp(event->route.ptr, "echo", 4) == 0) {
      return mndw_core_ws_accept(core, event->id, 0, 0) != MNDW_OK;
    }
    return mndw_core_ws_refuse(core, event->id, 404, NULL, 0) != MNDW_OK;
  }
  if (event->kind == MNDW_EV_STREAM_DATA && event->stream_kind == MNDW_STREAM_WEBSOCKET) {
    return mndw_core_ws_send(core, event->sid, event->data_kind, event->payload.ptr, event->payload.len) != MNDW_OK;
  }
  return event->kind == MNDW_EV_SHUTDOWN;
}

int main(void) {
  mndw_core *core = NULL;
  if (mndw_core_create(MNDW_CORE_ABI, &core) != MNDW_OK) { return 1; }
  const mndw_status status = mndw_run(core, 3, on_event, NULL);
  mndw_core_destroy(core);
  return status == MNDW_OK ? 0 : 1;
}
