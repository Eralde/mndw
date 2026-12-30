#include <yyjson.h>
#include "mndw_core.h"

#include <ctype.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define MAX_PENDING_RUNS 8
#define MAX_OUTPUT_LINES 8
#define MAX_LINE_BYTES 1024
#define RUN_BODY_BYTES (MAX_OUTPUT_LINES * (MAX_LINE_BYTES * 6 + 8) + 64)
#define MAX_STREAMS 16
#define MAX_MODE_BYTES 32
#define MAX_PROGRAM_BYTES 4096
#define MAX_FAILURE_BYTES 200
#define STREAM_BODY_BYTES (MAX_OUTPUT_LINES * (MAX_LINE_BYTES * 6 + 64) + 512)
#define TAG_STREAM_PROCESS_BASE (UINT64_C(1) << 60)
#define TAG_RUN_PROCESS_BASE (UINT64_C(1) << 61)
#define TAG_STREAM_ACCEPT_BASE (UINT64_C(1) << 62)
#define TAG_EVENTS_SUBSCRIBE (UINT64_C(1) << 59)
#define TAG_NOTICE (UINT64_C(1) << 58)

enum { TAG_ECHO = 1 };

typedef struct run_state {
  uint64_t request_id;
  uint64_t start_call_id;
  uint64_t process_tag;
  size_t line_count;
  size_t line_lengths[MAX_OUTPUT_LINES];
  char lines[MAX_OUTPUT_LINES][MAX_LINE_BYTES];
  int active;
  int failed;
} run_state;

typedef struct stream_run {
  uint64_t accept_tag;
  uint64_t start_call_id;
  uint64_t timer_call_id;
  uint64_t ws_id;
  uint64_t process_sid;
  uint64_t timer_id;
  uint64_t started_ms;
  uint64_t process_tag;
  size_t line_count;
  size_t stored_line_count;
  size_t line_lengths[MAX_OUTPUT_LINES];
  char lines[MAX_OUTPUT_LINES][MAX_LINE_BYTES];
  char mode[MAX_MODE_BYTES + 1];
  int used;
  int open;
  int pending;
  int running;
  int stopping;
  int timer_active;
  int cancel_timer_when_ready;
} stream_run;

typedef struct last_result {
  size_t line_count;
  size_t line_lengths[MAX_OUTPUT_LINES];
  char lines[MAX_OUTPUT_LINES][MAX_LINE_BYTES];
  char mode[MAX_MODE_BYTES + 1];
  char status[16];
  char message[MAX_FAILURE_BYTES + 1];
  uint64_t duration_ms;
  int has_message;
  int valid;
} last_result;

typedef struct app_state {
  run_state runs[MAX_PENDING_RUNS];
  stream_run streams[MAX_STREAMS];
  last_result last;
  char program[MAX_PROGRAM_BYTES];
  uint64_t started_ms;
  uint64_t run_timeout_ms;
  uint64_t next_stream_process_tag;
  uint64_t next_run_process_tag;
  uint64_t next_timer_id;
  uint64_t next_accept_tag;
  uint64_t events_sid;
  uint64_t notice_request_id;
  unsigned int event_count;
  unsigned int event_resyncs;
  int events_closed;
  int active_runs;
  int total_runs;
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

static run_state *find_run_call(app_state *state, uint64_t call_id) {
  for (size_t index = 0; index < MAX_PENDING_RUNS; index += 1) {
    if (call_id != 0 && state->runs[index].active && state->runs[index].start_call_id == call_id) {
      return &state->runs[index];
    }
  }

  return NULL;
}

static run_state *find_run_process(app_state *state, uint64_t process_tag) {
  for (size_t index = 0; index < MAX_PENDING_RUNS; index += 1) {
    if (process_tag != 0 && state->runs[index].active && state->runs[index].process_tag == process_tag) {
      return &state->runs[index];
    }
  }

  return NULL;
}

static uint64_t allocate_stream_process_tag(app_state *state) {
  if (state->next_stream_process_tag >= TAG_STREAM_PROCESS_BASE - 1) { return 0; }

  return TAG_STREAM_PROCESS_BASE | ++state->next_stream_process_tag;
}

static uint64_t allocate_run_process_tag(app_state *state) {
  if (state->next_run_process_tag >= TAG_RUN_PROCESS_BASE - 1) { return 0; }

  return TAG_RUN_PROCESS_BASE | ++state->next_run_process_tag;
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

static uint64_t now_ms(void) {
  struct timespec now;

  if (timespec_get(&now, TIME_UTC) != TIME_UTC) { return 0; }

  return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}

static int json_equal(const yyjson_val *value, const char *text) {
  if (!yyjson_is_str(value)) { return 0; }

  const char *bytes = yyjson_get_str(value);
  const size_t len = yyjson_get_len(value);
  const size_t expected = strlen(text);

  return len == expected && (len == 0 || memcmp(bytes, text, len) == 0);
}

static mndw_str event_string(mndw_core *core, const char *pointer) {
  mndw_str value = {0};

  if (mndw_core_event_str(core, pointer, &value) != MNDW_OK) { return (mndw_str){0}; }

  return value;
}

static int parse_positive_seconds(const char *text, size_t len, uint64_t *seconds) {
  uint64_t value = 0;

  if (len == 0) { return 0; }

  for (size_t index = 0; index < len; index += 1) {
    const unsigned char digit = (unsigned char)text[index];

    if (digit < '0' || digit > '9' || value > (UINT64_MAX - (digit - '0')) / 10) { return 0; }

    value = value * 10 + (digit - '0');
  }

  if (value == 0 || value >= UINT64_C(9223372037)) { return 0; }

  *seconds = value;

  return 1;
}

static int configure(mndw_core *core, app_state *state) {
  size_t argument_count = 0;
  const mndw_str plugin_dir = event_string(core, "/plugin/dir");
  char path[MAX_PROGRAM_BYTES] = "./lines.sh";
  uint64_t timeout_seconds = 90;

  if (mndw_core_event_count(core, "/args", &argument_count) != MNDW_OK) { return 0; }

  for (size_t index = 0; index < argument_count; index += 1) {
    char pointer[32];
    const int pointer_len = snprintf(pointer, sizeof(pointer), "/args/%zu", index);

    if (pointer_len < 0 || (size_t)pointer_len >= sizeof(pointer)) { return 0; }

    mndw_str argument = event_string(core, pointer);
    const char *name = argument.ptr;
    size_t name_len = argument.len;
    const char *value = NULL;
    size_t value_len = 0;
    const char *equals = argument.ptr == NULL ? NULL : memchr(argument.ptr, '=', argument.len);

    if (equals != NULL) {
      name_len = (size_t)(equals - argument.ptr);
      value = equals + 1;
      value_len = argument.len - name_len - 1;
    } else if (same_text(argument, "--program") || same_text(argument, "--run-timeout")) {
      if (++index >= argument_count) { return 0; }
      (void)snprintf(pointer, sizeof(pointer), "/args/%zu", index);
      argument = event_string(core, pointer);
      value = argument.ptr;
      value_len = argument.len;
    }

    if (name_len == sizeof("--program") - 1 && memcmp(name, "--program", name_len) == 0) {
      if (value == NULL || value_len == 0 || value_len >= sizeof(path)) { return 0; }
      memcpy(path, value, value_len);
      path[value_len] = '\0';
    } else if (name_len == sizeof("--run-timeout") - 1 && memcmp(name, "--run-timeout", name_len) == 0) {
      if (!parse_positive_seconds(value, value_len, &timeout_seconds)) { return 0; }
    } else {
      return 0;
    }
  }

  if (strchr(path, '/') != NULL && path[0] != '/' && plugin_dir.ptr != NULL) {
    const size_t needed = plugin_dir.len + 1 + strlen(path) + 1;

    if (needed > sizeof(state->program)) { return 0; }

    memcpy(state->program, plugin_dir.ptr, plugin_dir.len);
    state->program[plugin_dir.len] = '/';
    memcpy(state->program + plugin_dir.len + 1, path, strlen(path) + 1);
  } else {
    memcpy(state->program, path, strlen(path) + 1);
  }

  state->started_ms = now_ms();
  state->run_timeout_ms = timeout_seconds * 1000;

  return 1;
}

static stream_run *find_stream(app_state *state, uint64_t ws_id) {
  for (size_t index = 0; index < MAX_STREAMS; index += 1) {
    if (state->streams[index].used && state->streams[index].ws_id == ws_id) { return &state->streams[index]; }
  }

  return NULL;
}

static stream_run *find_stream_process(app_state *state, uint64_t process_tag) {
  for (size_t index = 0; index < MAX_STREAMS; index += 1) {
    if (process_tag != 0 && state->streams[index].used && state->streams[index].process_tag == process_tag) {
      return &state->streams[index];
    }
  }

  return NULL;
}

static stream_run *find_call(app_state *state, uint64_t call_id, int timer_call) {
  for (size_t index = 0; index < MAX_STREAMS; index += 1) {
    stream_run *run = &state->streams[index];

    if (!run->used) { continue; }
    if (timer_call && run->timer_call_id == call_id) { return run; }
    if (!timer_call && run->start_call_id == call_id) { return run; }
  }

  return NULL;
}

static stream_run *reserve_stream(app_state *state, uint64_t accept_tag) {
  for (size_t index = 0; index < MAX_STREAMS; index += 1) {
    if (!state->streams[index].used) {
      stream_run *run = &state->streams[index];

      memset(run, 0, sizeof(*run));
      run->used = 1;
      run->open = 1;
      run->accept_tag = accept_tag;

      return run;
    }
  }

  return NULL;
}

static void release_stream(stream_run *run) {
  if (run != NULL && !run->open && !run->running && !run->pending) { memset(run, 0, sizeof(*run)); }
}

static int send_ws(mndw_core *core, uint64_t ws_id, const char *body, size_t body_len) {
  const mndw_status status = mndw_core_ws_send(core, ws_id, MNDW_DATA_TEXT, body, body_len);

  return status == MNDW_OK || status == MNDW_E_CLOSED ? 0 : 1;
}

static int send_error(mndw_core *core, uint64_t ws_id, const char *code, const char *message) {
  char body[512];
  size_t body_len = 0;

  if (!append_bytes(body, sizeof(body), &body_len,
                    "{\"type\":\"error\",\"code\":", sizeof("{\"type\":\"error\",\"code\":") - 1) ||
      !append_json_string(body, sizeof(body), &body_len, code, strlen(code)) ||
      !append_bytes(body, sizeof(body), &body_len, ",\"message\":", sizeof(",\"message\":") - 1) ||
      !append_json_string(body, sizeof(body), &body_len, message, strlen(message)) ||
      !append_bytes(body, sizeof(body), &body_len, "}", 1)) {
    return 0;
  }

  return send_ws(core, ws_id, body, body_len);
}

static int send_started(mndw_core *core, const stream_run *run) {
  char body[128];
  size_t body_len = 0;

  if (!append_bytes(body, sizeof(body), &body_len,
                    "{\"type\":\"started\",\"mode\":", sizeof("{\"type\":\"started\",\"mode\":") - 1) ||
      !append_json_string(body, sizeof(body), &body_len, run->mode, strlen(run->mode)) ||
      !append_bytes(body, sizeof(body), &body_len, "}", 1)) {
    return 0;
  }

  return send_ws(core, run->ws_id, body, body_len);
}

static int send_line(mndw_core *core, const stream_run *run, mndw_str text) {
  char body[STREAM_BODY_BYTES];
  char number[32];
  size_t body_len = 0;
  const int number_len = snprintf(number, sizeof(number), "%zu", run->line_count);

  if (number_len < 0 || (size_t)number_len >= sizeof(number) ||
      !append_bytes(body, sizeof(body), &body_len,
                    "{\"type\":\"line\",\"n\":", sizeof("{\"type\":\"line\",\"n\":") - 1) ||
      !append_bytes(body, sizeof(body), &body_len, number, (size_t)number_len) ||
      !append_bytes(body, sizeof(body), &body_len, ",\"text\":", sizeof(",\"text\":") - 1) ||
      !append_json_string(body, sizeof(body), &body_len, text.ptr, text.len) ||
      !append_bytes(body, sizeof(body), &body_len, "}", 1)) {
    return 0;
  }

  return send_ws(core, run->ws_id, body, body_len);
}

static int send_tick(mndw_core *core, const stream_run *run, uint64_t at_ms) {
  char body[128];
  const uint64_t elapsed = at_ms >= run->started_ms ? at_ms - run->started_ms : 0;
  const int body_len =
      snprintf(body, sizeof(body), "{\"type\":\"tick\",\"elapsedMs\":%llu}", (unsigned long long)elapsed);

  return body_len >= 0 && (size_t)body_len < sizeof(body) && send_ws(core, run->ws_id, body, (size_t)body_len);
}

static int send_done(mndw_core *core, const stream_run *run, const char *status, uint64_t duration_ms,
                     const char *message) {
  char body[512];
  char number[32];
  size_t body_len = 0;
  const int number_len = snprintf(number, sizeof(number), "%llu", (unsigned long long)duration_ms);

  if (number_len < 0 || (size_t)number_len >= sizeof(number) ||
      !append_bytes(body, sizeof(body), &body_len,
                    "{\"type\":\"done\",\"status\":", sizeof("{\"type\":\"done\",\"status\":") - 1) ||
      !append_json_string(body, sizeof(body), &body_len, status, strlen(status)) ||
      !append_bytes(body, sizeof(body), &body_len, ",\"lines\":", sizeof(",\"lines\":") - 1)) {
    return 0;
  }

  char count[32];
  const int count_len = snprintf(count, sizeof(count), "%zu", run->line_count);

  if (count_len < 0 || (size_t)count_len >= sizeof(count) ||
      !append_bytes(body, sizeof(body), &body_len, count, (size_t)count_len) ||
      !append_bytes(body, sizeof(body), &body_len, ",\"durationMs\":", sizeof(",\"durationMs\":") - 1) ||
      !append_bytes(body, sizeof(body), &body_len, number, (size_t)number_len)) {
    return 0;
  }

  if (message != NULL && message[0] != '\0') {
    if (!append_bytes(body, sizeof(body), &body_len, ",\"message\":", sizeof(",\"message\":") - 1) ||
        !append_json_string(body, sizeof(body), &body_len, message, strlen(message))) {
      return 0;
    }
  }

  if (!append_bytes(body, sizeof(body), &body_len, "}", 1)) { return 0; }

  return send_ws(core, run->ws_id, body, body_len);
}

static size_t utf8_width(const unsigned char *text, size_t remaining) {
  const unsigned char first = text[0];

  if (first < 0x80) { return 1; }
  if (first >= 0xc2 && first <= 0xdf && remaining >= 2 && (text[1] & 0xc0) == 0x80) { return 2; }
  if (remaining >= 3 && first == 0xe0 && text[1] >= 0xa0 && text[1] <= 0xbf && (text[2] & 0xc0) == 0x80) { return 3; }
  if (remaining >= 3 && first >= 0xe1 && first <= 0xec && (text[1] & 0xc0) == 0x80 && (text[2] & 0xc0) == 0x80) {
    return 3;
  }
  if (remaining >= 3 && first == 0xed && text[1] >= 0x80 && text[1] <= 0x9f && (text[2] & 0xc0) == 0x80) { return 3; }
  if (remaining >= 3 && first >= 0xee && first <= 0xef && (text[1] & 0xc0) == 0x80 && (text[2] & 0xc0) == 0x80) {
    return 3;
  }
  if (remaining >= 4 && first == 0xf0 && text[1] >= 0x90 && text[1] <= 0xbf && (text[2] & 0xc0) == 0x80 &&
      (text[3] & 0xc0) == 0x80) {
    return 4;
  }
  if (remaining >= 4 && first >= 0xf1 && first <= 0xf3 && (text[1] & 0xc0) == 0x80 && (text[2] & 0xc0) == 0x80 &&
      (text[3] & 0xc0) == 0x80) {
    return 4;
  }
  if (remaining >= 4 && first == 0xf4 && text[1] >= 0x80 && text[1] <= 0x8f && (text[2] & 0xc0) == 0x80 &&
      (text[3] & 0xc0) == 0x80) {
    return 4;
  }

  return 0;
}

static void failure_message(char *out, size_t capacity, mndw_str stderr_tail, int64_t signal, int64_t exit_code) {
  size_t line_start = 0;
  size_t last_start = 0;
  size_t last_len = 0;

  for (size_t index = 0; index <= stderr_tail.len; index += 1) {
    if (index != stderr_tail.len && stderr_tail.ptr[index] != '\n') { continue; }

    size_t start = line_start;
    size_t len = index - line_start;
    while (len > 0 &&
           (stderr_tail.ptr[start + len - 1] == '\r' || isspace((unsigned char)stderr_tail.ptr[start + len - 1]))) {
      len -= 1;
    }
    while (len > 0 && isspace((unsigned char)stderr_tail.ptr[start])) {
      start += 1;
      len -= 1;
    }
    if (len > 0) {
      last_start = start;
      last_len = len;
    }
    line_start = index + 1;
  }

  if (last_len == 0) {
    const int written = snprintf(out, capacity, "exit code %lld", (long long)(signal > 0 ? 128 + signal : exit_code));
    if (written < 0 || (size_t)written >= capacity) { out[0] = '\0'; }
    return;
  }

  size_t output_len = 0;
  for (size_t index = 0; index < last_len;) {
    const unsigned char *source = (const unsigned char *)stderr_tail.ptr + last_start + index;
    const size_t width = utf8_width(source, last_len - index);
    const char replacement[] = "\xef\xbf\xbd";
    const char *bytes = width == 0 ? replacement : (const char *)source;
    const size_t count = width == 0 ? sizeof(replacement) - 1 : width;

    if (output_len + count > MAX_FAILURE_BYTES || output_len + count >= capacity) { break; }
    memcpy(out + output_len, bytes, count);
    output_len += count;
    index += width == 0 ? 1 : width;
  }

  out[output_len] = '\0';
}

static void save_last(app_state *state, const stream_run *run, const char *status, uint64_t duration_ms,
                      const char *message) {
  last_result *last = &state->last;

  memset(last, 0, sizeof(*last));
  last->valid = 1;
  last->line_count = run->stored_line_count;
  last->duration_ms = duration_ms;
  memcpy(last->mode, run->mode, strlen(run->mode) + 1);
  memcpy(last->status, status, strlen(status) + 1);
  for (size_t index = 0; index < run->stored_line_count; index += 1) {
    last->line_lengths[index] = run->line_lengths[index];
    memcpy(last->lines[index], run->lines[index], run->line_lengths[index]);
  }
  if (message != NULL && message[0] != '\0') {
    memcpy(last->message, message, strlen(message) + 1);
    last->has_message = 1;
  }
}

static int append_lines(char *body, size_t capacity, size_t *length, size_t line_count,
                        const size_t line_lengths[MAX_OUTPUT_LINES],
                        const char lines[MAX_OUTPUT_LINES][MAX_LINE_BYTES]) {
  if (!append_bytes(body, capacity, length, "[", 1)) { return 0; }

  for (size_t index = 0; index < line_count; index += 1) {
    char number[32];
    const int number_len = snprintf(number, sizeof(number), "%zu", index + 1);

    if (number_len < 0 || (size_t)number_len >= sizeof(number) ||
        (index > 0 && !append_bytes(body, capacity, length, ",", 1)) ||
        !append_bytes(body, capacity, length, "{\"n\":", sizeof("{\"n\":") - 1) ||
        !append_bytes(body, capacity, length, number, (size_t)number_len) ||
        !append_bytes(body, capacity, length, ",\"text\":", sizeof(",\"text\":") - 1) ||
        !append_json_string(body, capacity, length, lines[index], line_lengths[index]) ||
        !append_bytes(body, capacity, length, "}", 1)) {
      return 0;
    }
  }

  return append_bytes(body, capacity, length, "]", 1);
}

static int64_t rss_kb(void) {
  FILE *status = fopen("/proc/self/status", "r");
  char line[256];
  long long value = -1;

  if (status == NULL) { return -1; }

  while (fgets(line, sizeof(line), status) != NULL) {
    if (strncmp(line, "VmRSS:", 6) == 0) {
      if (sscanf(line + 6, "%lld", &value) != 1) { value = -1; }
      break;
    }
  }
  fclose(status);

  return value;
}

static mndw_status respond_state(mndw_core *core, app_state *state, uint64_t request_id) {
  char body[STREAM_BODY_BYTES];
  char number[64];
  size_t body_len = 0;
  const uint64_t now = now_ms();
  const double uptime = now >= state->started_ms ? (double)(now - state->started_ms) / 1000.0 : 0;
  const int uptime_len = snprintf(number, sizeof(number), "%.3f", uptime);

  if (uptime_len < 0 || (size_t)uptime_len >= sizeof(number) ||
      !append_bytes(body, sizeof(body), &body_len, "{\"uptimeSeconds\":", sizeof("{\"uptimeSeconds\":") - 1) ||
      !append_bytes(body, sizeof(body), &body_len, number, (size_t)uptime_len)) {
    return MNDW_E_LIMIT;
  }

  const int active_len = snprintf(
      number, sizeof(number), ",\"activeRuns\":%d,\"totalRuns\":%d,\"rssKb\":", state->active_runs, state->total_runs);
  if (active_len < 0 || (size_t)active_len >= sizeof(number) ||
      !append_bytes(body, sizeof(body), &body_len, number, (size_t)active_len)) {
    return MNDW_E_LIMIT;
  }

  const int64_t rss = rss_kb();
  const int rss_len =
      rss < 0 ? snprintf(number, sizeof(number), "null") : snprintf(number, sizeof(number), "%lld", (long long)rss);
  if (rss_len < 0 || (size_t)rss_len >= sizeof(number) ||
      !append_bytes(body, sizeof(body), &body_len, number, (size_t)rss_len)) {
    return MNDW_E_LIMIT;
  }

  char events[128];
  const int events_len = snprintf(events, sizeof(events), ",\"eventCount\":%u,\"eventResyncs\":%u,\"eventClosed\":%s",
                                  state->event_count, state->event_resyncs, state->events_closed ? "true" : "false");
  if (events_len < 0 || (size_t)events_len >= sizeof(events) ||
      !append_bytes(body, sizeof(body), &body_len, events, (size_t)events_len) ||
      !append_bytes(body, sizeof(body), &body_len, ",\"last\":", sizeof(",\"last\":") - 1)) {
    return MNDW_E_LIMIT;
  }

  if (!state->last.valid) {
    if (!append_bytes(body, sizeof(body), &body_len, "null", 4)) { return MNDW_E_LIMIT; }
  } else {
    char duration[32];
    const int duration_len = snprintf(duration, sizeof(duration), "%llu", (unsigned long long)state->last.duration_ms);
    if (duration_len < 0 || (size_t)duration_len >= sizeof(duration) ||
        !append_bytes(body, sizeof(body), &body_len, "{\"mode\":", sizeof("{\"mode\":") - 1) ||
        !append_json_string(body, sizeof(body), &body_len, state->last.mode, strlen(state->last.mode)) ||
        !append_bytes(body, sizeof(body), &body_len, ",\"status\":", sizeof(",\"status\":") - 1) ||
        !append_json_string(body, sizeof(body), &body_len, state->last.status, strlen(state->last.status)) ||
        !append_bytes(body, sizeof(body), &body_len, ",\"durationMs\":", sizeof(",\"durationMs\":") - 1) ||
        !append_bytes(body, sizeof(body), &body_len, duration, (size_t)duration_len) ||
        !append_bytes(body, sizeof(body), &body_len, ",\"lines\":", sizeof(",\"lines\":") - 1) ||
        !append_lines(body, sizeof(body), &body_len, state->last.line_count, state->last.line_lengths,
                      state->last.lines)) {
      return MNDW_E_LIMIT;
    }
    if (state->last.has_message &&
        (!append_bytes(body, sizeof(body), &body_len, ",\"message\":", sizeof(",\"message\":") - 1) ||
         !append_json_string(body, sizeof(body), &body_len, state->last.message, strlen(state->last.message)))) {
      return MNDW_E_LIMIT;
    }
    if (!append_bytes(body, sizeof(body), &body_len, "}", 1)) { return MNDW_E_LIMIT; }
  }

  if (!append_bytes(body, sizeof(body), &body_len, "}", 1)) { return MNDW_E_LIMIT; }

  return mndw_core_http_respond(core, request_id, 200, &JSON_HEADER, 1, body, body_len);
}

static int valid_mode(mndw_str mode) {
  if (mode.ptr == NULL || mode.len == 0 || mode.len > MAX_MODE_BYTES || mode.ptr[0] == '-') { return 0; }

  for (size_t index = 0; index < mode.len; index += 1) {
    const unsigned char character = (unsigned char)mode.ptr[index];

    if ((character >= 'a' && character <= 'z') || (character >= '0' && character <= '9') || character == '-') {
      continue;
    }

    return 0;
  }

  return 1;
}

static int start_stream_run(mndw_core *core, app_state *state, stream_run *run, mndw_str mode) {
  if (run->running || run->pending) { return send_error(core, run->ws_id, "BUSY", "A run is already active"); }
  if (state->active_runs >= 2) { return send_error(core, run->ws_id, "BUSY", "Two runs are already active"); }
  if (!valid_mode(mode)) { return send_error(core, run->ws_id, "INVALID_INPUT", "Invalid message"); }

  run->process_tag = allocate_stream_process_tag(state);
  if (run->process_tag == 0) { return send_error(core, run->ws_id, "BUSY", "Unable to start another run"); }

  memset(run->mode, 0, sizeof(run->mode));
  memcpy(run->mode, mode.ptr, mode.len);
  run->line_count = 0;
  run->stored_line_count = 0;
  run->process_sid = 0;
  run->stopping = 0;
  run->pending = 1;
  run->running = 1;
  state->active_runs += 1;

  const mndw_str args[] = {{run->mode, strlen(run->mode)}};
  const mndw_process process = {
      .path = {state->program, strlen(state->program)},
      .args = args,
      .arg_count = 1,
      .scope = MNDW_SCOPE_STREAM,
      .scope_id = run->ws_id,
      .stdout_mode = MNDW_STDOUT_LINES,
      .timeout_ms = state->run_timeout_ms,
      .max_line_bytes = MAX_LINE_BYTES,
      .window = 4096,
      .max_stderr_bytes = 4096,
  };

  const mndw_status status = mndw_core_process_start(core, &process, run->process_tag, &run->start_call_id);
  if (status == MNDW_OK) { return 0; }

  run->start_call_id = 0;
  run->process_tag = 0;
  run->pending = 0;
  run->running = 0;
  state->active_runs -= 1;
  if (status == MNDW_E_BUSY || status == MNDW_E_LIMIT) {
    return send_error(core, run->ws_id, "BUSY", "Two runs are already active");
  }

  return send_error(core, run->ws_id, "MISSING_TOOL", "The line program was not found");
}

static int start_tick_timer(mndw_core *core, app_state *state, stream_run *run) {
  const uint64_t timer_id = (UINT64_C(1) << 63) | (++state->next_timer_id);
  uint64_t call_id = 0;
  const mndw_status status = mndw_core_timer_set(core, timer_id, 1000, 1000, run->ws_id, &call_id);

  if (status == MNDW_OK) {
    run->timer_id = timer_id;
    run->timer_call_id = call_id;

    return 0;
  }

  if (status == MNDW_E_CLOSED) { return 0; }

  return fail(core, state, status, "start stream tick timer");
}

static int read_stream_request(mndw_core *core, app_state *state, stream_run *run, const mndw_event *event) {
  if (event->data_kind != MNDW_DATA_TEXT) { return send_error(core, run->ws_id, "INVALID_INPUT", "Invalid message"); }

  static char empty[] = "";
  char *data = event->payload.ptr == NULL ? empty : (char *)event->payload.ptr;
  yyjson_doc *document = yyjson_read_opts(data, event->payload.len, YYJSON_READ_NOFLAG, NULL, NULL);
  const yyjson_val *root = document == NULL ? NULL : yyjson_doc_get_root(document);
  const yyjson_val *type = yyjson_is_obj(root) ? yyjson_obj_get(root, "type") : NULL;
  int result = 0;

  if (json_equal(type, "stop")) {
    if (run->running) {
      run->stopping = 1;
      if (run->process_sid != 0) {
        uint64_t call_id = 0;
        const mndw_status status = mndw_core_process_stop(core, run->process_sid, 0, run->ws_id, &call_id);
        if (status != MNDW_OK && status != MNDW_E_CLOSED) { result = fail(core, state, status, "stop stream process"); }
      }
    }
  } else if (json_equal(type, "start")) {
    const yyjson_val *mode_value = yyjson_is_obj(root) ? yyjson_obj_get(root, "mode") : NULL;
    mndw_str mode = {yyjson_get_str(mode_value), yyjson_get_len(mode_value)};

    if (run->running || run->pending) {
      result = send_error(core, run->ws_id, "BUSY", "A run is already active");
    } else if (!valid_mode(mode)) {
      result = send_error(core, run->ws_id, "INVALID_INPUT", "Invalid message");
    } else {
      result = start_stream_run(core, state, run, mode);
    }
  } else {
    result = send_error(core, run->ws_id, "INVALID_INPUT", "Invalid message");
  }

  yyjson_doc_free(document);

  return result;
}

static int finish_stream_run(mndw_core *core, app_state *state, stream_run *run, const mndw_event *event) {
  char message[MAX_FAILURE_BYTES + 1] = "";
  const uint64_t now = now_ms();
  uint64_t duration = now >= run->started_ms ? now - run->started_ms : 0;
  const char *status = "stopped";

  if (run->timer_active) {
    uint64_t call_id = 0;
    const mndw_status cancel_status = mndw_core_timer_cancel(core, run->timer_id, run->ws_id, &call_id);
    if (cancel_status != MNDW_OK && cancel_status != MNDW_E_CLOSED && cancel_status != MNDW_E_STATE) {
      return fail(core, state, cancel_status, "cancel stream tick timer");
    }
    run->timer_active = 0;
    run->timer_call_id = 0;
  } else if (run->timer_call_id != 0) {
    run->cancel_timer_when_ready = 1;
  }

  if (!run->stopping && event->reason == MNDW_CLOSE_TIMEOUT) {
    status = "timeout";
    duration = state->run_timeout_ms;
  } else if (!run->stopping && event->code == MNDW_OK && event->reason == MNDW_CLOSE_EXIT && event->exit_code == 0) {
    status = "completed";
  } else if (!run->stopping && event->code == MNDW_OK && event->reason == MNDW_CLOSE_EXIT) {
    status = "failed";
    failure_message(message, sizeof(message), event->payload, event->signal, event->exit_code);
  }

  run->running = 0;
  run->pending = 0;
  run->process_sid = 0;
  run->start_call_id = 0;
  state->active_runs -= 1;
  save_last(state, run, status, duration, message);

  if (run->open && send_done(core, run, status, duration, message) != 0) {
    return fail(core, state, MNDW_E_FAILED, "send stream completion");
  }

  run->process_tag = 0;
  release_stream(run);

  return 0;
}

static int start_scenario(mndw_core *core, app_state *state, const mndw_event *event) {
  run_state *run = reserve_run(state, event->id);

  if (run == NULL) {
    static const char BODY[] = "too many running requests";
    const mndw_status status = mndw_core_http_respond(core, event->id, 503, &PLAIN_HEADER, 1, BODY, sizeof(BODY) - 1);

    if (status != MNDW_OK) { return fail(core, state, status, "respond when /run slots are full"); }

    return 0;
  }

  run->process_tag = allocate_run_process_tag(state);
  if (run->process_tag == 0) {
    static const char BODY[] = "too many running requests";
    const mndw_status status = mndw_core_http_respond(core, event->id, 503, &PLAIN_HEADER, 1, BODY, sizeof(BODY) - 1);
    run->active = 0;
    if (status != MNDW_OK) { return fail(core, state, status, "respond when process tags are full"); }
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

  const mndw_status status = mndw_core_process_start(core, &process, run->process_tag, &run->start_call_id);

  if (status == MNDW_OK) { return 0; }

  run->active = 0;
  run->process_tag = 0;
  run->start_call_id = 0;

  return fail(core, state, status, "start scenario process");
}

static int accept_stream(mndw_core *core, app_state *state, const mndw_event *event) {
  const uint64_t accept_tag = TAG_STREAM_ACCEPT_BASE | (++state->next_accept_tag);
  stream_run *run = reserve_stream(state, accept_tag);

  if (run == NULL) {
    const mndw_status status = mndw_core_ws_refuse(core, event->id, 503, MNDW_LIT("too many connections"));
    if (status != MNDW_OK) { return fail(core, state, status, "refuse WebSocket /stream"); }
    return 0;
  }

  run->ws_id = event->sid;
  const mndw_status status = mndw_core_ws_accept(core, event->id, 4096, accept_tag);
  if (status != MNDW_OK) {
    run->open = 0;
    release_stream(run);
    if (status == MNDW_E_CLOSED) { return 0; }
    return fail(core, state, status, "accept WebSocket /stream");
  }

  return 0;
}

static int handle_stream_call_result(mndw_core *core, app_state *state, const mndw_event *event) {
  stream_run *run = find_call(state, event->id, 0);

  if (run != NULL) {
    run->start_call_id = 0;
    if (event->code != MNDW_OK) {
      run->pending = 0;
      run->running = 0;
      run->process_tag = 0;
      state->active_runs -= 1;

      if (run->open) {
        const char *code = event->code == MNDW_E_BUSY || event->code == MNDW_E_LIMIT ? "BUSY" : "MISSING_TOOL";
        const char *message = event->code == MNDW_E_BUSY || event->code == MNDW_E_LIMIT
                                  ? "Two runs are already active"
                                  : "The line program was not found";
        if (send_error(core, run->ws_id, code, message) != 0) {
          (void)fail(core, state, MNDW_E_FAILED, "send stream start error");
          return -1;
        }
      }

      release_stream(run);
      return 1;
    }

    run->pending = 0;
    run->process_sid = event->sid;
    run->started_ms = now_ms();
    state->total_runs += 1;

    if (run->open && send_started(core, run) != 0) {
      (void)fail(core, state, MNDW_E_FAILED, "send stream started");
      return -1;
    }
    if (start_tick_timer(core, state, run) != 0) { return -1; }

    if (run->stopping) {
      uint64_t call_id = 0;
      const mndw_status status = mndw_core_process_stop(core, run->process_sid, 0, run->ws_id, &call_id);
      if (status != MNDW_OK && status != MNDW_E_CLOSED) {
        (void)fail(core, state, status, "stop stream process");
        return -1;
      }
    }

    return 1;
  }

  run = find_call(state, event->id, 1);
  if (run != NULL) {
    run->timer_call_id = 0;
    if (event->code == MNDW_OK) {
      if (run->running && !run->cancel_timer_when_ready) {
        run->timer_active = 1;
      } else {
        uint64_t call_id = 0;
        const mndw_status status = mndw_core_timer_cancel(core, run->timer_id, run->ws_id, &call_id);
        if (status != MNDW_OK && status != MNDW_E_CLOSED && status != MNDW_E_STATE) {
          (void)fail(core, state, status, "cancel completed stream timer");
          return -1;
        }
      }
    }
    run->cancel_timer_when_ready = 0;
    return 1;
  }

  return 0;
}

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  app_state *state = user;

  switch (event->kind) {
    case MNDW_EV_HELLO: {
      if (!configure(core, state)) {
        fprintf(stderr, "invalid backend host arguments\n");
        state->failed = 1;
        return 1;
      }

      const mndw_status status = mndw_core_ready(core);

      if (status != MNDW_OK) { return fail(core, state, status, "mndw_core_ready"); }

      static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
      uint64_t call_id = 0;
      const mndw_status subscribe_status = mndw_core_events_subscribe(
          core, topics, 1, "smoke-before", sizeof("smoke-before") - 1, 0, TAG_EVENTS_SUBSCRIBE, &call_id);
      if (subscribe_status != MNDW_OK) { return fail(core, state, subscribe_status, "subscribe to events"); }
    }

      return 0;
    case MNDW_EV_HTTP_REQUEST:
      if (same_text(event->route, "hello")) {
        const mndw_status status =
            mndw_core_http_respond(core, event->id, 200, &PLAIN_HEADER, 1, event->query.ptr, event->query.len);

        if (status != MNDW_OK) { return fail(core, state, status, "respond to GET /hello"); }
      } else if (same_text(event->route, "notice")) {
        static const mndw_translation texts[] = {
            {MNDW_STR_INIT("ru"), MNDW_STR_INIT("Проверочное сообщение от плагина")},
        };
        uint64_t call_id = 0;
        state->notice_request_id = event->id;
        const mndw_status status =
            mndw_core_events_publish(core, MNDW_LIT("smoke.c"), MNDW_LIT("info"),
                                     MNDW_LIT("Test notice from the plugin"), texts, 1, TAG_NOTICE, &call_id);
        if (status != MNDW_OK) { return fail(core, state, status, "publish notice"); }
      } else if (same_text(event->route, "state")) {
        const mndw_status status = respond_state(core, state, event->id);
        if (status != MNDW_OK) { return fail(core, state, status, "respond to GET /state"); }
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
      } else if (same_text(event->route, "stream")) {
        return accept_stream(core, state, event);
      } else {
        const mndw_status status = mndw_core_ws_refuse(core, event->id, 404, MNDW_LIT("unknown route"));

        if (status != MNDW_OK) { return fail(core, state, status, "refuse unknown WebSocket route"); }
      }

      return 0;
    case MNDW_EV_CANCELED: forget_run(state, event->id); return 0;
    case MNDW_EV_CALL_RESULT: {
      if (event->tag == TAG_EVENTS_SUBSCRIBE) {
        if (event->code != MNDW_OK || event->sid == 0) {
          if (event->code == MNDW_E_CLOSED) {
            state->events_closed = 1;
            return 0;
          }
          return fail(core, state, event->code == MNDW_OK ? MNDW_E_FAILED : event->code, "events subscribe result");
        }
        state->events_sid = event->sid;
        return 0;
      }
      if (event->tag == TAG_NOTICE) {
        const uint32_t status_code = event->code == MNDW_OK ? 200 : 502;
        const void *body = event->code == MNDW_OK ? "notice sent" : event->message.ptr;
        const size_t body_len = event->code == MNDW_OK ? sizeof("notice sent") - 1 : event->message.len;
        const mndw_status status =
            mndw_core_http_respond(core, state->notice_request_id, status_code, &PLAIN_HEADER, 1, body, body_len);
        state->notice_request_id = 0;
        if (status != MNDW_OK) { return fail(core, state, status, "respond after notice publish"); }
        return 0;
      }

      const int stream_result = handle_stream_call_result(core, state, event);
      if (stream_result < 0) { return 1; }
      if (stream_result > 0) { return 0; }

      run_state *run = find_run_call(state, event->id);
      if (run == NULL) { return 0; }
      run->start_call_id = 0;

      if (event->code == MNDW_E_CLOSED) {
        run->active = 0;
        run->process_tag = 0;

        return 0;
      }

      if (event->code != MNDW_OK) {
        const mndw_status status = respond_start_error(core, run, event->code);
        run->active = 0;
        run->process_tag = 0;

        if (status == MNDW_E_CLOSED) { return 0; }

        if (status != MNDW_OK) { return fail(core, state, status, "respond to process.start error"); }

        return 0;
      }

      return 0;
    }
    case MNDW_EV_STREAM_DATA:
      if (event->stream_kind == MNDW_STREAM_WEBSOCKET && event->tag == TAG_ECHO) {
        const mndw_status send_status =
            mndw_core_ws_send(core, event->sid, event->data_kind, event->payload.ptr, event->payload.len);

        if (send_status != MNDW_OK) { return fail(core, state, send_status, "echo WebSocket message"); }

        if (event->data_kind == MNDW_DATA_TEXT && same_text(event->payload, "close")) {
          const mndw_status close_status = mndw_core_ws_close(core, event->sid, 1000, NULL, 0);

          if (close_status != MNDW_OK) { return fail(core, state, close_status, "close WebSocket /echo"); }
        }
      } else if (event->stream_kind == MNDW_STREAM_WEBSOCKET) {
        stream_run *run = find_stream(state, event->sid);
        if (run != NULL && run->accept_tag == event->tag && read_stream_request(core, state, run, event) != 0) {
          return fail(core, state, MNDW_E_FAILED, "handle WebSocket /stream message");
        }
      } else if (event->stream_kind == MNDW_STREAM_PROCESS && event->data_kind == MNDW_DATA_OUTPUT) {
        stream_run *stream = find_stream_process(state, event->tag);
        if (stream != NULL && stream->running && stream->process_sid == event->sid && !stream->stopping) {
          if (event->payload.len > MAX_LINE_BYTES) {
            return fail(core, state, MNDW_E_LIMIT, "stream line exceeds limit");
          }

          stream->line_count += 1;
          if (stream->stored_line_count < MAX_OUTPUT_LINES) {
            const size_t index = stream->stored_line_count;
            memcpy(stream->lines[index], event->payload.ptr, event->payload.len);
            stream->line_lengths[index] = event->payload.len;
            stream->stored_line_count += 1;
          }
          if (stream->open && send_line(core, stream, event->payload) != 0) {
            return fail(core, state, MNDW_E_FAILED, "send stream line");
          }
        } else {
          run_state *run = find_run_process(state, event->tag);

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
      } else if (event->stream_kind == MNDW_STREAM_EVENTS && event->sid == state->events_sid) {
        if (event->data_kind == MNDW_DATA_EVENT) {
          state->event_count += 1;
        } else if (event->data_kind == MNDW_DATA_RESYNC) {
          state->event_resyncs += 1;
        } else {
          return fail(core, state, MNDW_E_PROTOCOL, "unknown events stream item");
        }

        const mndw_status status = mndw_core_stream_consumed(core, event->sid);
        if (status != MNDW_OK) { return fail(core, state, status, "return events stream credit"); }
      }

      return 0;
    case MNDW_EV_STREAM_CLOSED:
      if (event->stream_kind == MNDW_STREAM_WEBSOCKET) {
        stream_run *stream = find_stream(state, event->sid);
        if (stream != NULL && stream->accept_tag == event->tag) {
          stream->open = 0;
          if (stream->running) {
            stream->stopping = 1;
            if (stream->process_sid != 0) {
              uint64_t call_id = 0;
              const mndw_status status = mndw_core_process_stop(core, stream->process_sid, 0, stream->ws_id, &call_id);
              if (status != MNDW_OK && status != MNDW_E_CLOSED) {
                return fail(core, state, status, "stop process after WebSocket close");
              }
            }
          }
          release_stream(stream);
        }
      } else if (event->stream_kind == MNDW_STREAM_PROCESS) {
        stream_run *stream = find_stream_process(state, event->tag);
        if (stream != NULL && stream->running && stream->process_sid == event->sid) {
          return finish_stream_run(core, state, stream, event);
        } else {
          run_state *run = find_run_process(state, event->tag);

          if (run != NULL) {
            if (event->code == MNDW_E_CLOSED) {
              run->active = 0;
              run->process_tag = 0;

              return 0;
            }

            const uint32_t http_status = run->failed ? 500 : 200;
            const mndw_status status = respond_run(core, run, http_status, event->exit_code);
            run->active = 0;
            run->process_tag = 0;

            if (status == MNDW_E_CLOSED) { return 0; }

            if (status != MNDW_OK) { return fail(core, state, status, "respond to completed /run"); }
          }
        }
      } else if (event->stream_kind == MNDW_STREAM_EVENTS && event->sid == state->events_sid) {
        state->events_closed = 1;
      }

      return 0;
    case MNDW_EV_TIMER: {
      for (size_t index = 0; index < MAX_STREAMS; index += 1) {
        stream_run *run = &state->streams[index];
        if (run->used && run->running && run->timer_active && run->timer_id == event->id) {
          if (run->open && send_tick(core, run, (uint64_t)event->at_ms) != 0) {
            return fail(core, state, MNDW_E_FAILED, "send stream tick");
          }
          break;
        }
      }
      return 0;
    }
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
