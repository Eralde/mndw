#include "mndw_core.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define MAX_PENDING_RUNS 8
#define MAX_OUTPUT_LINES 8
#define MAX_LINE_BYTES 1024
#define RUN_BODY_BYTES (MAX_OUTPUT_LINES * (MAX_LINE_BYTES * 6 + 8) + 64)

enum { TAG_ECHO = 1 };

typedef struct run_state {
  uint64_t request_id;
  size_t line_count;
  size_t line_lengths[MAX_OUTPUT_LINES];
  char lines[MAX_OUTPUT_LINES][MAX_LINE_BYTES];
  int active;
  int failed;
} run_state;

typedef struct app_state {
  run_state runs[MAX_PENDING_RUNS];
  int failed;
} app_state;

static const mndw_header PLAIN_HEADER = {
    MNDW_STR_INIT("content-type"),
    MNDW_STR_INIT("text/plain"),
};

static const mndw_header JSON_HEADER = {
    MNDW_STR_INIT("content-type"),
    MNDW_STR_INIT("application/json"),
};

static int fail(mndw_core *core, app_state *state, mndw_status status, const char *what) {
  fprintf(stderr, "%s: %s: %s\n", what, mndw_status_name(status), mndw_core_error_text(core));
  state->failed = 1;

  return 1;
}

static int same_text(mndw_str value, const char *text) {
  const size_t len = strlen(text);

  return value.len == len && (len == 0 || memcmp(value.ptr, text, len) == 0);
}

static run_state *find_run(app_state *state, uint64_t request_id) {
  for (size_t index = 0; index < MAX_PENDING_RUNS; index += 1) {
    if (state->runs[index].active && state->runs[index].request_id == request_id) { return &state->runs[index]; }
  }

  return NULL;
}

static run_state *reserve_run(app_state *state, uint64_t request_id) {
  for (size_t index = 0; index < MAX_PENDING_RUNS; index += 1) {
    if (!state->runs[index].active) {
      run_state *run = &state->runs[index];

      memset(run, 0, sizeof(*run));
      run->active = 1;
      run->request_id = request_id;

      return run;
    }
  }

  return NULL;
}

static void forget_run(app_state *state, uint64_t request_id) {
  run_state *run = find_run(state, request_id);

  if (run != NULL) { run->active = 0; }
}

static int append_bytes(char *buffer, size_t capacity, size_t *length, const char *bytes, size_t count) {
  if (*length > capacity || count > capacity - *length) { return 0; }

  memcpy(buffer + *length, bytes, count);
  *length += count;

  return 1;
}

static int append_json_string(char *buffer, size_t capacity, size_t *length, const char *text, size_t text_len) {
  static const char HEX[] = "0123456789abcdef";

  if (!append_bytes(buffer, capacity, length, "\"", 1)) { return 0; }

  for (size_t index = 0; index < text_len; index += 1) {
    const unsigned char byte = (unsigned char)text[index];
    char escaped[6];

    if (byte == '"' || byte == '\\') {
      escaped[0] = '\\';
      escaped[1] = (char)byte;

      if (!append_bytes(buffer, capacity, length, escaped, 2)) { return 0; }
    } else if (byte < 0x20) {
      escaped[0] = '\\';
      escaped[1] = 'u';
      escaped[2] = '0';
      escaped[3] = '0';
      escaped[4] = HEX[byte >> 4];
      escaped[5] = HEX[byte & 0x0f];

      if (!append_bytes(buffer, capacity, length, escaped, sizeof(escaped))) { return 0; }
    } else if (!append_bytes(buffer, capacity, length, (const char *)&text[index], 1)) {
      return 0;
    }
  }

  return append_bytes(buffer, capacity, length, "\"", 1);
}

static mndw_status respond_run(mndw_core *core, const run_state *run, uint32_t status, int64_t exit_code) {
  char body[RUN_BODY_BYTES];
  char code[32];
  size_t body_len = 0;

  if (!append_bytes(body, sizeof(body), &body_len, "{\"lines\":[", sizeof("{\"lines\":[") - 1)) { return MNDW_E_LIMIT; }

  for (size_t index = 0; index < run->line_count; index += 1) {
    if (index > 0 && !append_bytes(body, sizeof(body), &body_len, ",", 1)) { return MNDW_E_LIMIT; }

    if (!append_json_string(body, sizeof(body), &body_len, run->lines[index], run->line_lengths[index])) {
      return MNDW_E_LIMIT;
    }
  }

  int code_len = snprintf(code, sizeof(code), "],\"exitCode\":%lld}", (long long)exit_code);

  if (code_len < 0 || (size_t)code_len >= sizeof(code) ||
      !append_bytes(body, sizeof(body), &body_len, code, (size_t)code_len)) {
    return MNDW_E_LIMIT;
  }

  return mndw_core_http_respond(core, run->request_id, status, &JSON_HEADER, 1, body, body_len);
}

static mndw_status respond_start_error(mndw_core *core, const run_state *run, mndw_status status) {
  char body[96];
  const int body_len = snprintf(body, sizeof(body), "process.start failed: %s", mndw_status_name(status));

  if (body_len < 0 || (size_t)body_len >= sizeof(body)) { return MNDW_E_LIMIT; }

  return mndw_core_http_respond(core, run->request_id, 500, &PLAIN_HEADER, 1, body, (size_t)body_len);
}

static int start_scenario(mndw_core *core, app_state *state, const mndw_event *event) {
  run_state *run = reserve_run(state, event->id);

  if (run == NULL) {
    static const char BODY[] = "too many running requests";
    const mndw_status status = mndw_core_http_respond(core, event->id, 503, &PLAIN_HEADER, 1, BODY, sizeof(BODY) - 1);

    if (status != MNDW_OK) { return fail(core, state, status, "respond when /run slots are full"); }

    return 0;
  }

  const mndw_process process = {
      .path = MNDW_STR_INIT("mndw-c-smoke"),
      .scope = MNDW_SCOPE_CALL,
      .scope_id = event->id,
      .stdout_mode = MNDW_STDOUT_LINES,
      .window = 4096,
      .max_line_bytes = MAX_LINE_BYTES,
  };

  uint64_t call_id = 0;
  const mndw_status status = mndw_core_process_start(core, &process, event->id, &call_id);

  if (status == MNDW_OK) { return 0; }

  run->active = 0;

  return fail(core, state, status, "start scenario process");
}

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  app_state *state = user;

  switch (event->kind) {
    case MNDW_EV_HELLO: {
      const mndw_status status = mndw_core_ready(core);

      if (status != MNDW_OK) { return fail(core, state, status, "mndw_core_ready"); }
    }

      return 0;
    case MNDW_EV_HTTP_REQUEST:
      if (same_text(event->route, "hello")) {
        const mndw_status status =
            mndw_core_http_respond(core, event->id, 200, &PLAIN_HEADER, 1, event->query.ptr, event->query.len);

        if (status != MNDW_OK) { return fail(core, state, status, "respond to GET /hello"); }
      } else if (same_text(event->route, "run")) {
        return start_scenario(core, state, event);
      } else {
        const mndw_status status =
            mndw_core_http_respond(core, event->id, 404, &PLAIN_HEADER, 1, MNDW_LIT("not found"));

        if (status != MNDW_OK) { return fail(core, state, status, "respond to unknown HTTP route"); }
      }

      return 0;
    case MNDW_EV_WS_OPEN:
      if (same_text(event->route, "echo")) {
        if (same_text(event->query, "refuse=1")) {
          const mndw_status status = mndw_core_ws_refuse(core, event->id, 403, MNDW_LIT("refused"));

          if (status != MNDW_OK) { return fail(core, state, status, "refuse WebSocket /echo"); }
        } else {
          const mndw_status status = mndw_core_ws_accept(core, event->id, 256 * 1024, TAG_ECHO);

          if (status != MNDW_OK) { return fail(core, state, status, "accept WebSocket /echo"); }
        }
      } else {
        const mndw_status status = mndw_core_ws_refuse(core, event->id, 404, MNDW_LIT("unknown route"));

        if (status != MNDW_OK) { return fail(core, state, status, "refuse unknown WebSocket route"); }
      }

      return 0;
    case MNDW_EV_CANCELED: forget_run(state, event->id); return 0;
    case MNDW_EV_CALL_RESULT:
      if (event->code == MNDW_E_CLOSED) {
        forget_run(state, event->tag);

        return 0;
      }

      if (event->code != MNDW_OK) {
        run_state *run = find_run(state, event->tag);

        if (run != NULL) {
          const mndw_status status = respond_start_error(core, run, event->code);
          run->active = 0;

          if (status == MNDW_E_CLOSED) { return 0; }

          if (status != MNDW_OK) { return fail(core, state, status, "respond to process.start error"); }
        }

        return 0;
      }

      return 0;
    case MNDW_EV_STREAM_DATA:
      if (event->stream_kind == MNDW_STREAM_WEBSOCKET && event->tag == TAG_ECHO) {
        const mndw_status send_status =
            mndw_core_ws_send(core, event->sid, event->data_kind, event->payload.ptr, event->payload.len);

        if (send_status != MNDW_OK) { return fail(core, state, send_status, "echo WebSocket message"); }

        if (event->data_kind == MNDW_DATA_TEXT && same_text(event->payload, "close")) {
          const mndw_status close_status = mndw_core_ws_close(core, event->sid, 1000, NULL, 0);

          if (close_status != MNDW_OK) { return fail(core, state, close_status, "close WebSocket /echo"); }
        }
      } else if (event->stream_kind == MNDW_STREAM_PROCESS && event->data_kind == MNDW_DATA_OUTPUT) {
        run_state *run = find_run(state, event->tag);

        if (run != NULL) {
          if (run->line_count == MAX_OUTPUT_LINES || event->payload.len > MAX_LINE_BYTES) {
            run->failed = 1;
          } else {
            const size_t index = run->line_count;

            memcpy(run->lines[index], event->payload.ptr, event->payload.len);
            run->line_lengths[index] = event->payload.len;
            run->line_count += 1;
          }
        }
      }

      return 0;
    case MNDW_EV_STREAM_CLOSED:
      if (event->stream_kind == MNDW_STREAM_PROCESS) {
        run_state *run = find_run(state, event->tag);

        if (run != NULL) {
          if (event->code == MNDW_E_CLOSED) {
            run->active = 0;

            return 0;
          }

          const uint32_t http_status = run->failed ? 500 : 200;
          const mndw_status status = respond_run(core, run, http_status, event->exit_code);
          run->active = 0;

          if (status == MNDW_E_CLOSED) { return 0; }

          if (status != MNDW_OK) { return fail(core, state, status, "respond to completed /run"); }
        }
      }

      return 0;
    case MNDW_EV_SHUTDOWN: return 1;
    default: return 0;
  }
}

int main(void) {
  mndw_core *core = NULL;
  app_state state = {0};
  mndw_status status = mndw_core_create(MNDW_CORE_ABI, &core);

  if (status != MNDW_OK) {
    (void)fail(core, &state, status, "mndw_core_create");

    return 1;
  }

  status = mndw_run(core, 3, on_event, &state);

  if (status != MNDW_OK) { (void)fail(core, &state, status, "mndw_run"); }

  mndw_core_destroy(core);

  return state.failed ? 1 : 0;
}
