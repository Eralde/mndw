#include <yyjson.h>
#include "mndw_core.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum {
  TAG_LOAD = 1,
  TAG_SAVE,
  TAG_SUBSCRIBE,
  TAG_UNSUBSCRIBE,
  TAG_SAVE_TIMER,
  TAG_RETRY_TIMER,
  TIMER_SAVE = 1,
  TIMER_RETRY,
};

typedef struct events_app {
  char last_event_id[128];
  char saved_event_id[128];
  char save_snapshot[128];
  uint64_t sid;
  uint64_t pending_calls;
  int save_pending;
  int save_again;
  int retry_armed;
  int retry_load;
  int stopping;
  int failed;
} events_app;

static void report_status(mndw_core *core, const char *action, mndw_status status) {
  fprintf(stderr, "events %s: %s: %s\n", action, mndw_status_name(status), mndw_core_error_text(core));
}

static int copy_id(char *destination, size_t capacity, const char *source, size_t length) {
  if (length >= capacity) { return 0; }
  memcpy(destination, source, length);
  destination[length] = '\0';
  return 1;
}

static mndw_status subscribe_events(mndw_core *core, events_app *app) {
  static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
  uint64_t call_id = 0;
  const char *after = app->last_event_id[0] == '\0' ? NULL : app->last_event_id;
  const size_t after_len = after == NULL ? 0 : strlen(after);
  const mndw_status status = mndw_core_events_subscribe(core, topics, 1, after, after_len, 1, TAG_SUBSCRIBE, &call_id);
  if (status == MNDW_OK) { app->pending_calls += 1; }
  return status;
}

static mndw_status schedule_retry(mndw_core *core, events_app *app, int load_first) {
  if (app->stopping || app->retry_armed) {
    app->retry_load = load_first;
    return MNDW_OK;
  }
  uint64_t call_id = 0;
  const mndw_status status = mndw_core_timer_set(core, TIMER_RETRY, 60000, 0, TAG_RETRY_TIMER, &call_id);
  if (status == MNDW_OK) {
    app->pending_calls += 1;
    app->retry_armed = 1;
    app->retry_load = load_first;
  }
  return status;
}

static mndw_status save_cursor(mndw_core *core, events_app *app, int force) {
  if (app->last_event_id[0] == '\0' || strcmp(app->last_event_id, app->saved_event_id) == 0) { return MNDW_OK; }
  if (app->save_pending) {
    app->save_again = 1;
    return MNDW_OK;
  }
  if (!force) { return MNDW_OK; }

  yyjson_mut_doc *document = yyjson_mut_doc_new(NULL);
  if (document == NULL) { return MNDW_E_MEMORY; }
  yyjson_mut_val *root = yyjson_mut_obj(document);
  yyjson_mut_doc_set_root(document, root);
  if (root == NULL || !yyjson_mut_obj_add_str(document, root, "id", app->last_event_id)) {
    yyjson_mut_doc_free(document);
    return MNDW_E_MEMORY;
  }
  size_t payload_len = 0;
  char *payload = yyjson_mut_write(document, YYJSON_WRITE_NOFLAG, &payload_len);
  yyjson_mut_doc_free(document);
  if (payload == NULL) { return MNDW_E_MEMORY; }

  memcpy(app->save_snapshot, app->last_event_id, strlen(app->last_event_id) + 1);
  uint64_t call_id = 0;
  const mndw_status status = mndw_core_storage_put(core, "last-event-id.json", sizeof("last-event-id.json") - 1,
                                                   payload, payload_len, TAG_SAVE, &call_id);
  free(payload);
  if (status == MNDW_OK) {
    app->pending_calls += 1;
    app->save_pending = 1;
    app->save_again = 0;
  }
  return status;
}

static mndw_status load_cursor(mndw_core *core, events_app *app) {
  uint64_t call_id = 0;
  const mndw_status status =
      mndw_core_storage_get(core, "last-event-id.json", sizeof("last-event-id.json") - 1, TAG_LOAD, &call_id);
  if (status == MNDW_OK) { app->pending_calls += 1; }
  return status;
}

static void schedule_or_fail(mndw_core *core, events_app *app, const char *action, mndw_status status, int load_first) {
  if (status == MNDW_OK) { return; }
  report_status(core, action, status);
  if (status == MNDW_E_CLOSED) {
    app->stopping = 1;
    return;
  }
  const mndw_status retry_status = schedule_retry(core, app, load_first);
  if (retry_status != MNDW_OK) {
    report_status(core, "retry timer", retry_status);
    app->failed = 1;
  }
}

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  events_app *app = user;
  if (event->kind == MNDW_EV_HELLO) {
    mndw_status status = mndw_core_ready(core);
    if (status != MNDW_OK) {
      report_status(core, "ready", status);
      app->failed = 1;
      return 1;
    }
    status = load_cursor(core, app);
    schedule_or_fail(core, app, "storage_get", status, 1);
    uint64_t timer_call = 0;
    status = mndw_core_timer_set(core, TIMER_SAVE, 60000, 60000, TAG_SAVE_TIMER, &timer_call);
    if (status == MNDW_OK) {
      app->pending_calls += 1;
    } else {
      report_status(core, "save timer", status);
    }
  } else if (event->kind == MNDW_EV_CALL_RESULT) {
    if (app->pending_calls > 0) { app->pending_calls -= 1; }
    if (event->tag == TAG_LOAD) {
      if (event->code == MNDW_OK) {
        yyjson_doc *document = yyjson_read(event->payload.ptr, event->payload.len, YYJSON_READ_NOFLAG);
        yyjson_val *id = document == NULL ? NULL : yyjson_obj_get(yyjson_doc_get_root(document), "id");
        if (yyjson_is_str(id) &&
            !copy_id(app->last_event_id, sizeof(app->last_event_id), yyjson_get_str(id), yyjson_get_len(id))) {
          fprintf(stderr, "events cursor is too long\n");
          app->failed = 1;
        }
        if (yyjson_is_str(id)) { memcpy(app->saved_event_id, app->last_event_id, strlen(app->last_event_id) + 1); }
        yyjson_doc_free(document);
        if (!app->stopping) { schedule_or_fail(core, app, "subscribe", subscribe_events(core, app), 0); }
      } else if (event->code == MNDW_E_NOT_FOUND) {
        if (!app->stopping) { schedule_or_fail(core, app, "subscribe", subscribe_events(core, app), 0); }
      } else {
        report_status(core, "storage_get result", event->code);
        if (!app->stopping) { schedule_or_fail(core, app, "retry timer", schedule_retry(core, app, 1), 1); }
      }
    } else if (event->tag == TAG_SUBSCRIBE) {
      if (event->code == MNDW_OK && event->sid > 0) {
        app->sid = event->sid;
        if (app->stopping) {
          uint64_t call_id = 0;
          const mndw_status status = mndw_core_events_unsubscribe(core, app->sid, TAG_UNSUBSCRIBE, &call_id);
          if (status == MNDW_OK) {
            app->pending_calls += 1;
          } else if (status != MNDW_E_STATE && status != MNDW_E_CLOSED) {
            report_status(core, "late unsubscribe", status);
            app->failed = 1;
          }
        }
      } else if (!app->stopping) {
        report_status(core, "events.subscribe result", event->code);
        schedule_or_fail(core, app, "retry timer", schedule_retry(core, app, 0), 0);
      }
    } else if (event->tag == TAG_SAVE) {
      app->save_pending = 0;
      if (event->code == MNDW_OK) {
        memcpy(app->saved_event_id, app->save_snapshot, strlen(app->save_snapshot) + 1);
      } else {
        report_status(core, "storage_put result", event->code);
      }
      if (event->code == MNDW_OK &&
          (app->save_again || (app->stopping && strcmp(app->last_event_id, app->saved_event_id) != 0))) {
        const mndw_status status = save_cursor(core, app, 1);
        if (status != MNDW_OK) { report_status(core, "storage_put", status); }
      }
    } else if (event->tag == TAG_SAVE_TIMER) {
      if (event->code != MNDW_OK) { report_status(core, "save timer", event->code); }
    } else if (event->tag == TAG_RETRY_TIMER) {
      if (event->code != MNDW_OK) {
        app->retry_armed = 0;
        report_status(core, "retry timer", event->code);
      }
    } else if (event->code != MNDW_OK && event->tag != TAG_UNSUBSCRIBE) {
      report_status(core, "host call", event->code);
    }
    if (app->stopping && app->pending_calls == 0) { return 1; }
  } else if (event->kind == MNDW_EV_TIMER) {
    if (event->id == TIMER_SAVE && !app->stopping) {
      const mndw_status status = save_cursor(core, app, 1);
      if (status != MNDW_OK) { report_status(core, "storage_put", status); }
    } else if (event->id == TIMER_RETRY) {
      app->retry_armed = 0;
      if (!app->stopping) {
        const mndw_status status = app->retry_load ? load_cursor(core, app) : subscribe_events(core, app);
        schedule_or_fail(core, app, app->retry_load ? "storage_get" : "subscribe", status, app->retry_load);
      }
    }
  } else if (event->kind == MNDW_EV_STREAM_DATA && event->stream_kind == MNDW_STREAM_EVENTS && event->sid == app->sid) {
    if (event->data_kind == MNDW_DATA_RESYNC) {
      if (event->reason == MNDW_RESYNC_CURSOR_EXPIRED) {
        fprintf(stderr, "events cursor expired; read current WAN state\n");
      }
    } else if (event->data_kind == MNDW_DATA_EVENT) {
      yyjson_doc *document = yyjson_read(event->payload.ptr, event->payload.len, YYJSON_READ_NOFLAG);
      yyjson_val *item = document == NULL ? NULL : yyjson_obj_get(yyjson_doc_get_root(document), "event");
      yyjson_val *id = yyjson_is_obj(item) ? yyjson_obj_get(item, "id") : NULL;
      if (yyjson_is_str(id) &&
          !copy_id(app->last_event_id, sizeof(app->last_event_id), yyjson_get_str(id), yyjson_get_len(id))) {
        fprintf(stderr, "events cursor is too long\n");
        app->failed = 1;
      }
      yyjson_doc_free(document);
    }
    const mndw_status status = mndw_core_stream_consumed(core, event->sid);
    if (status != MNDW_OK) {
      report_status(core, "stream credit", status);
      app->failed = 1;
      return 1;
    }
  } else if (event->kind == MNDW_EV_STREAM_CLOSED && event->stream_kind == MNDW_STREAM_EVENTS &&
             event->sid == app->sid) {
    app->sid = 0;
    if (event->code == MNDW_E_CLOSED) {
      app->stopping = 1;
    } else if (!app->stopping) {
      schedule_or_fail(core, app, "retry timer", schedule_retry(core, app, 0), 0);
    }
  } else if (event->kind == MNDW_EV_SHUTDOWN) {
    app->stopping = 1;
    const mndw_status status = save_cursor(core, app, 1);
    if (status != MNDW_OK) { report_status(core, "storage_put", status); }
    if (app->pending_calls == 0) { return 1; }
  } else if (event->kind == MNDW_EV_END) {
    return 1;
  }
  return app->failed;
}

#ifndef MNDW_DOCS_EVENTS_TEST
int main(void) {
  mndw_core *core = NULL;
  events_app app = {0};
  const mndw_status created = mndw_core_create(MNDW_CORE_ABI, &core);
  if (created != MNDW_OK) {
    fprintf(stderr, "mndw core: %s\n", mndw_status_name(created));
    return 1;
  }
  const mndw_status status = mndw_run(core, 3, on_event, &app);
  mndw_core_destroy(core);
  return status == MNDW_OK && !app.failed ? 0 : 1;
}
#endif
