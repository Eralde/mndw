/* mndw_core.h: the guest side of the mndw host protocol (contracts/hostproto/PROTOCOL.md) behind a C ABI.
 *
 * One handle, one thread. The core does no I/O, owns no loop and never calls back. The caller reads and writes
 * descriptor 3, feeds the bytes in (mndw_core_received), takes bytes out (mndw_core_pending_output and
 * mndw_core_written) and pulls events (mndw_core_next_event). Every function returns a mndw_status; no exception
 * leaves the library.
 *
 * Memory. The core copies what it is given before it returns and keeps no caller pointer. What it hands out is
 * borrowed and is never freed by the caller:
 *   - the pointers of an event, and of the lookups on it, live until the next mndw_core_next_event or
 *     mndw_core_next_event_deferred;
 *   - the span of mndw_core_pending_output lives until the next mndw_core_written;
 *   - mndw_core_error_text lives until the next failing call.
 * All three end at mndw_core_destroy. Borrowed text and payloads have a NUL after the last byte, not counted in
 * `len`.
 *
 * Text and bytes go in as pointer plus length. Only the JSON pointer of the lookups is NUL-terminated, because it is a
 * constant in every caller. No struct crosses the boundary by value.
 *
 * States: created, HELLO, ready (mndw_core_ready, once), SHUTDOWN, END. The host takes exactly one frame after
 * `hello` and it must be `ready`, so before mndw_core_ready every answer, stream function and call returns
 * MNDW_E_STATE, and so does a second mndw_core_ready. SHUTDOWN can come at any time after HELLO, also before
 * mndw_core_ready. END can come in any state, also before HELLO: it follows mndw_core_end, and from that call on
 * (not from the moment END is pulled) everything that would send returns MNDW_E_CLOSED.
 *
 * What the caller can count on:
 *   - CALL_RESULT: exactly one per call of ours;
 *   - STREAM_CLOSED: exactly one per stream the plugin holds and has not closed itself. A process stream is held
 *     from the `ok` of process.start, a WebSocket from a mndw_core_ws_accept that returned MNDW_OK;
 *   - no event for a sid after mndw_core_ws_close for it returned MNDW_OK: its STREAM_DATA and STREAM_CLOSED still
 *     in the queue are dropped;
 *   - CANCELED: at most one per host call.
 *
 * Errors. MNDW_E_ARGUMENT, MNDW_E_STATE, MNDW_E_NOT_FOUND, MNDW_E_LIMIT and MNDW_E_CLOSED queue nothing and leave
 * the handle as it was; a `*call_id` is then 0. MNDW_E_LIMIT is for text or bytes longer than the protocol
 * carries (a payload above 1 MiB in a call or an answer, a WebSocket message above 4 MiB, a close reason above
 * 123 bytes, a frame header above 16 KiB); any other bad value is MNDW_E_ARGUMENT. */
#ifndef MNDW_CORE_H
#define MNDW_CORE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define MNDW_CORE_ABI 2   /* adding functions without changing structs or enums does not bump this number */
#define MNDW_CORE_PROTO 1 /* the hello.proto the core speaks */

/* "literal" as the pointer and length pair the functions below take, and as the initializer of a mndw_str field.
 * Anything but a literal fails to compile. */
#define MNDW_LIT(text) ("" text), (sizeof("" text) - 1)
#define MNDW_STR_INIT(text) \
  { "" text, sizeof("" text) - 1 }

typedef struct mndw_core mndw_core;

typedef int32_t mndw_status;
enum {
  MNDW_OK = 0,
  /* The host's error codes (PROTOCOL.md "Guest calls"), in the same order. An event's `code` holds one of
   * these; a code the core does not know becomes MNDW_E_INTERNAL. Functions return three of them too:
   * MNDW_E_NOT_FOUND (a lookup found nothing), MNDW_E_LIMIT and MNDW_E_CLOSED (mndw_core_end was called). */
  MNDW_E_BAD_REQUEST = 1,
  MNDW_E_UNSUPPORTED,
  MNDW_E_NOT_PERMITTED,
  MNDW_E_NOT_FOUND,
  MNDW_E_PERMISSION,
  MNDW_E_LIMIT,
  MNDW_E_OUTPUT_LIMIT,
  MNDW_E_TIMEOUT,
  MNDW_E_CANCELED,
  MNDW_E_CLOSED,
  MNDW_E_BUSY,
  MNDW_E_TARGET_UNREACHABLE,
  MNDW_E_INTERNAL,
  /* The library's own. */
  MNDW_E_ARGUMENT = 100, /* a null, a value out of range, invalid JSON or UTF-8 */
  MNDW_E_STATE,          /* not valid in this state: before mndw_core_ready, a second mndw_core_ready, an id with
                            no open call or stream (answered or closed already, or never used; the error text says
                            which) */
  /* Only from mndw_core_create, which then gives no handle. */
  MNDW_E_ABI, /* the caller was built for another MNDW_CORE_ABI */
  /* These three are final: every later call on the handle returns the same code, but mndw_core_dropped still reads.
   * Close the descriptor and exit. */
  MNDW_E_PROTOCOL, /* the host broke the protocol (PROTOCOL.md "Host frames that end the connection") */
  MNDW_E_MEMORY,   /* an allocation failed */
  MNDW_E_FAILED    /* any other error caught at the boundary */
};

typedef struct mndw_str {
  const char *ptr;
  size_t len;
} mndw_str;

/* mndw_event.kind, with the PROTOCOL.md section it comes from */
enum {
  MNDW_EV_NONE = 0,      /* the queue is empty */
  MNDW_EV_HELLO,         /* "Handshake and messages": read it, then mndw_core_ready. Nothing else goes out before,
                            so state needed that early comes from files in /plugin/dataDir, not from storage calls. */
  MNDW_EV_HTTP_REQUEST,  /* "Host calls", http.request: answer with mndw_core_http_respond */
  MNDW_EV_WS_OPEN,       /* "Host calls", ws.open: answer with mndw_core_ws_accept or mndw_core_ws_refuse */
  MNDW_EV_CANCELED,      /* stop the work for host call `id`: the host sent `cancel` and the core has answered
                            `canceled`, or the connection ended (nothing is sent then) */
  MNDW_EV_CALL_RESULT,   /* `ok` or `err` for a call of ours; exactly one per call */
  MNDW_EV_STREAM_DATA,   /* "Streams", `data`: a WebSocket message or process output */
  MNDW_EV_STREAM_CLOSED, /* "Close codes and stream endings", `close` */
  MNDW_EV_TIMER,         /* `timer`: a host timer fired */
  MNDW_EV_SHUTDOWN,      /* "Limits and lifetime", `shutdown`: every WebSocket stream has ended (a STREAM_CLOSED
                            each, before this event); calls and process streams still work. Save state and exit. */
  MNDW_EV_END            /* the host is gone; the last event. Before it: CANCELED for each unanswered host call,
                            CALL_RESULT `closed` for each call of ours, STREAM_CLOSED for each held stream. */
};

enum { MNDW_STREAM_WEBSOCKET = 1, MNDW_STREAM_PROCESS, MNDW_STREAM_EVENTS };
enum {
  MNDW_DATA_TEXT = 1,
  MNDW_DATA_BINARY,
  MNDW_DATA_OUTPUT, /* a process line or chunk */
  MNDW_DATA_EVENT,  /* an event item */
  MNDW_DATA_RESYNC  /* a resync item; reason is MNDW_RESYNC_* */
};
enum { MNDW_CLOSE_EXIT = 1, MNDW_CLOSE_TIMEOUT, MNDW_CLOSE_CANCELED }; /* a process `close.reason` */
enum { MNDW_CLOSE_EVENTS_UNSUBSCRIBED = 4, MNDW_CLOSE_EVENTS_CLOSED };
enum { MNDW_RESYNC_STARTED = 1, MNDW_RESYNC_CURSOR_EXPIRED };
enum { MNDW_SCOPE_PLUGIN = 0, MNDW_SCOPE_CALL, MNDW_SCOPE_STREAM }; /* PROTOCOL.md "Scopes" */
enum { MNDW_STDOUT_LINES = 0, MNDW_STDOUT_BYTES, MNDW_STDOUT_DISCARD };
enum { MNDW_SIGNAL_TERM = 1, MNDW_SIGNAL_KILL };

/* One event. A field its kind does not use is zero or empty, and so is a field the host's frame leaves out or sends
 * with another type; exit_code is -1 wherever the frame has none. */
typedef struct mndw_event {
  uint32_t kind;
  mndw_status code;         /* CALL_RESULT: MNDW_OK or the host's error code. STREAM_CLOSED: MNDW_OK when the host sent
                               the close; MNDW_E_CLOSED when the core ended the stream itself (a WebSocket at shutdown,
                               any stream at END); MNDW_E_CANCELED when the host canceled the ws.open before the
                               plugin's accept could go out. */
  uint64_t id;              /* HTTP_REQUEST, WS_OPEN, CANCELED: the host's call id. CALL_RESULT: our call id.
                               TIMER: the timerId. */
  uint64_t sid;             /* WS_OPEN, STREAM_DATA, STREAM_CLOSED; CALL_RESULT of process.start */
  uint64_t tag;             /* the caller's own value, which the core never reads. CALL_RESULT: the call's tag.
                               TIMER: the tag of the timer_set that made the timer. STREAM_DATA, STREAM_CLOSED: the tag
                               of the mndw_core_ws_accept, or of the process.start. */
  mndw_str header;          /* the frame's JSON header, for what this struct does not name: the bytes the host sent,
                               with its key order, spacing and numbers */
  mndw_str payload;         /* request body, answer payload, WebSocket message, process output, stderr tail */
  mndw_str route;           /* HTTP_REQUEST, WS_OPEN: the route's id in the manifest */
  mndw_str method;          /* HTTP_REQUEST */
  mndw_str query;           /* HTTP_REQUEST, WS_OPEN: raw, without '?' */
  mndw_str protocol;        /* WS_OPEN: the raw Sec-WebSocket-Protocol offer */
  mndw_str message;         /* CALL_RESULT with an error: the host's text */
  uint32_t stream_kind;     /* STREAM_DATA, STREAM_CLOSED: MNDW_STREAM_* */
  uint32_t data_kind;       /* STREAM_DATA: MNDW_DATA_*; events streams distinguish event items from resync items */
  uint32_t reason;          /* process close: MNDW_CLOSE_*; events resync: MNDW_RESYNC_*; events close:
                               MNDW_CLOSE_EVENTS_*; 0 when the core ended the stream */
  uint32_t close_code;      /* STREAM_CLOSED of a WebSocket: the host's close code; 1012 at shutdown; 1006 at END and
                               for a canceled ws.open whose `close` has not come yet */
  int64_t status;           /* CALL_RESULT of rci.request */
  int64_t pid;              /* CALL_RESULT of process.start */
  int64_t exit_code;        /* STREAM_CLOSED of a process, CALL_RESULT of process.capture */
  int64_t signal;           /* the same two; 0 when none */
  int64_t stdout_bytes;     /* CALL_RESULT of process.capture: the payload is stdout, then stderr;
                               0 <= stdout_bytes <= payload.len */
  int64_t dropped;          /* STREAM_CLOSED of a process: lines the host dropped */
  int64_t at_ms;            /* TIMER: host wall clock, Unix milliseconds */
  int64_t deadline_ms;      /* SHUTDOWN */
  mndw_str shutdown_reason; /* SHUTDOWN: why the host is stopping this plugin. */
  uint32_t timer_canceled;  /* CALL_RESULT of timer.cancel: the wire's `cancelled` */
} mndw_event;

/* ---- Life ---- */
mndw_status mndw_core_create(uint32_t abi, mndw_core **out); /* pass MNDW_CORE_ABI */
void mndw_core_destroy(mndw_core *core);                     /* a null is allowed */
const char *mndw_status_name(mndw_status status);            /* "not_found"; static storage */
/* Why the last failing call on this handle failed; a later success does not clear it. "" before any failure. */
const char *mndw_core_error_text(const mndw_core *core);

/* ---- Bytes in, bytes out, events ---- */
mndw_status mndw_core_received(mndw_core *core, const void *bytes, size_t len);
/* read returned 0 or failed (ECONNRESET). Queues the last events (see MNDW_EV_END); a second call does nothing. */
mndw_status mndw_core_end(mndw_core *core);
/* The next bytes for descriptor 3, zero length when there are none. Control frames go before stream frames,
 * streams take turns, a frame is never interleaved with another. The span does not change until
 * mndw_core_written says how much of it was written. */
mndw_status mndw_core_pending_output(mndw_core *core, const void **bytes, size_t *len);
mndw_status mndw_core_written(mndw_core *core, size_t len);
mndw_status mndw_core_output_queued(mndw_core *core, size_t *bytes); /* everything not yet written */
/* MNDW_OK with kind MNDW_EV_NONE when the queue is empty. Handing out a WebSocket or process STREAM_DATA event queues
 * its credit (PROTOCOL.md "Streams": the payload length plus 64); the caller never computes or sends one. Events
 * stream data waits for mndw_core_stream_consumed so a slow reader does not return credit before taking the item. */
mndw_status mndw_core_next_event(mndw_core *core, mndw_event *event);
/* The same event queue without automatic credit. A STREAM_DATA delivered by this function can be acknowledged with
 * mndw_core_stream_consumed for its sid; acknowledgements return the oldest delivered message's payload length plus
 * 64. If the stream ends first, outstanding messages are discarded: consuming a recently ended sid returns MNDW_OK
 * and queues no credit. MNDW_E_STATE when that sid has no unacknowledged delivered message and has not ended
 * recently. */
mndw_status mndw_core_next_event_deferred(mndw_core *core, mndw_event *event);
/* After mndw_core_end, consuming a queued stream item returns MNDW_E_CLOSED. mndw_run dispatches queued data before
 * MNDW_EV_END, so this only affects loops that manage their own dispatch order. */
mndw_status mndw_core_stream_consumed(mndw_core *core, uint64_t sid);
/* Host frames the core dropped and why it dropped the last one, "" before any; the text lives until
 * mndw_core_destroy. Either pointer may be null. Late data/close frames for one of the last 256 host-ended or
 * plugin-closed streams, and a close for a canceled ws.open, are races and do not increment the count. Other dropped
 * frames, including a frame for a sid the core never held, do. It reads also a handle with a final code and then
 * returns MNDW_OK; only a null handle is MNDW_E_ARGUMENT, with 0 and "". */
mndw_status mndw_core_dropped(mndw_core *core, uint64_t *count, mndw_str *last);
/* A field of the current event's header by JSON pointer: "/services/process", "/plugin/dataDir",
 * "/headers/content-type/0". MNDW_E_NOT_FOUND when it is absent or of another type, an array index past the end
 * included; MNDW_E_ARGUMENT for a pointer that is not RFC 6901. The host writes the names of request headers in
 * lowercase (http.request, ws.open); the core does not change them. */
mndw_status mndw_core_event_int(mndw_core *core, const char *pointer, int64_t *out);
mndw_status mndw_core_event_str(mndw_core *core, const char *pointer, mndw_str *out);
/* Three more lookups with the same rules: the pointer "" names the whole header, an event the core made itself has
 * no header (MNDW_E_NOT_FOUND), and none of them allocates. */
/* mndw_core_event_type: the type of a JSON value. Every integer is MNDW_JSON_INT, also one that event_int cannot
 * read; a number with a fraction or an exponent is MNDW_JSON_REAL, 1.0 included. */
enum {
  MNDW_JSON_NULL = 1,
  MNDW_JSON_FALSE,
  MNDW_JSON_TRUE,
  MNDW_JSON_INT,
  MNDW_JSON_REAL,
  MNDW_JSON_STRING,
  MNDW_JSON_ARRAY,
  MNDW_JSON_OBJECT
};
/* The number of members of the object, or of elements of the array, at `pointer`. MNDW_E_NOT_FOUND when it is
 * absent or neither. */
mndw_status mndw_core_event_count(mndw_core *core, const char *pointer, size_t *out);
/* The name of member `index` of the object at `pointer`, unescaped, in the order the host sent the members. It lives
 * as long as the event_str text. MNDW_E_NOT_FOUND when it is absent, not an object, or `index` is past the end. To
 * look the member up again, escape `~` and `/` in the name as RFC 6901 says (`~0`, `~1`). Each call walks the
 * object from its start. */
mndw_status mndw_core_event_key(mndw_core *core, const char *pointer, size_t index, mndw_str *out);
/* The type of the value at `pointer`: MNDW_JSON_*. MNDW_E_NOT_FOUND only when it is absent. */
mndw_status mndw_core_event_type(mndw_core *core, const char *pointer, uint32_t *out);

/* ---- Answers to the host ----
 * `ping` is answered by the core; `diagnostics` and unknown operations get `unsupported` from it.
 * Races pass, mistakes return a code. When the host cancels a call the core answers `canceled` at once, and the
 * CANCELED event may still be in the queue: the plugin's answer for that id returns MNDW_OK and sends nothing. The
 * core remembers the last 256 such ids, each until it is answered. Any other answer for a call that is no longer
 * open (a second answer, or a canceled id pushed out of the 256), and an id the host never used, return MNDW_E_STATE.
 * A host `cancel` for a call that is already answered is ignored.
 * When the race drops a mndw_core_ws_accept, the plugin still holds that sid, so the core queues its
 * STREAM_CLOSED itself, with code MNDW_E_CANCELED. */
mndw_status mndw_core_ready(mndw_core *core); /* once, after MNDW_EV_HELLO */
typedef struct mndw_header {
  mndw_str name;
  mndw_str value;
} mndw_header;
typedef struct mndw_translation {
  mndw_str language;
  mndw_str text;
} mndw_translation;
/* `status` is 100 to 999, and a body above 1 MiB is MNDW_E_LIMIT. Without headers the answer has no `headers` field;
 * the names are written sorted by their bytes, and the values of a repeated name go into one array, in the order
 * given. */
mndw_status mndw_core_http_respond(mndw_core *core, uint64_t id, uint32_t status, const mndw_header *headers,
                                   size_t header_count, const void *body, size_t body_len);
/* `window` up to 4 MiB; 0 leaves it out and the host uses its default. `tag` comes back in the stream's events. */
mndw_status mndw_core_ws_accept(mndw_core *core, uint64_t id, uint32_t window, uint64_t tag);
/* Refuses a ws.open: the browser gets `http_status` (400, 401, 403, 404, 409, 429 or 503; 0 leaves it out and the
 * host uses 503) and `message`, which the host cuts at 512 bytes, as the refusal's `error`. An id of an http.request is
 * MNDW_E_ARGUMENT, as in mndw_core_ws_accept: an HTTP request is refused through mndw_core_http_respond. */
mndw_status mndw_core_ws_refuse(mndw_core *core, uint64_t id, uint32_t http_status, const char *message,
                                size_t message_len);

/* ---- WebSocket streams ----
 * When the host ends a stream (its `close`, a canceled ws.open, shutdown), guest data still queued for it is dropped,
 * and ws_send/ws_close return MNDW_OK and send nothing; a STREAM_CLOSED may still be queued. The core remembers the
 * last 256 host-ended and last 256 plugin-closed sids to ignore late host data/close races without counting them as
 * dropped.
 * A sid the plugin closed or refused itself, has not accepted yet, or the host never gave returns MNDW_E_STATE. */
mndw_status mndw_core_ws_send(mndw_core *core, uint64_t sid, uint32_t data_kind, const void *bytes, size_t len);
/* Code follows PROTOCOL.md's WebSocket close-code list; a reason is valid UTF-8 and at most 123 bytes. Queued behind
 * the stream's data. From its MNDW_OK on, the core drops queued stream events for this sid. */
mndw_status mndw_core_ws_close(mndw_core *core, uint64_t sid, uint32_t close_code, const char *reason,
                               size_t reason_len);

/* ---- Calls to the host. Each puts the call's id in *call_id; its answer is a CALL_RESULT event. ----
 * `tag` is the caller's own value, an enum or a pointer cast through uintptr_t, so the result can be matched without a
 * table of call ids;
 * the core never reads it and hands it back in the CALL_RESULT (and in a timer's TIMER events, a process's stream
 * events).
 * Each call stays pending until the host's answer, also after mndw_core_cancel. At END a pending call gets a
 * CALL_RESULT with code MNDW_E_CLOSED, except a written events.publish call gets MNDW_E_TIMEOUT with a message because
 * mndw may have published the notice before its answer was lost. An events.publish call not written yet gets
 * MNDW_E_CLOSED. A call's payload above 1 MiB is MNDW_E_LIMIT. */
/* A request; the CALL_RESULT still comes. Only storage, RCI, capture and events.publish calls stop early: the host
 * ignores a cancel of process.start, stop, signal and of timer calls. MNDW_OK and nothing sent when the call already
 * has its result or was canceled before; MNDW_E_STATE for an id the core never gave. */
mndw_status mndw_core_cancel(mndw_core *core, uint64_t call_id);

mndw_status mndw_core_storage_get(mndw_core *core, const char *name, size_t name_len, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_storage_put(mndw_core *core, const char *name, size_t name_len, const void *document,
                                  size_t document_len, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_storage_remove(mndw_core *core, const char *name, size_t name_len, uint64_t tag,
                                     uint64_t *call_id);
mndw_status mndw_core_storage_list(mndw_core *core, uint64_t tag, uint64_t *call_id);

/* History uses the plugin's host-service declaration. The daemon owns all schema, rate, range and storage checks.
 * `samples_json` is a JSON sample array; `event_json` is one JSON event object; `query` and `events_query` are
 * UTF-8 URL-encoded query strings. The answer is the unmodified JSON payload in CALL_RESULT; it is borrowed for the
 * same lifetime as other event payloads. A gauge with no value is JSON `null`. The host caps history answers at
 * 262,144 bytes; the core's general 1 MiB call-payload ceiling still applies to requests. */
mndw_status mndw_core_history_write_samples(mndw_core *core, const char *series, size_t series_len,
                                            const char *samples_json, size_t samples_len, uint64_t tag,
                                            uint64_t *call_id);
mndw_status mndw_core_history_write_event(mndw_core *core, const char *series, size_t series_len,
                                          const char *event_json, size_t event_len, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_history_query(mndw_core *core, const char *series, size_t series_len, const char *query,
                                    size_t query_len, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_history_events(mndw_core *core, const char *series, size_t series_len, const char *events_query,
                                     size_t query_len, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_history_status(mndw_core *core, uint64_t tag, uint64_t *call_id);

/* `topics` are topic filters; the host narrows them to the grants. `after` starts after its retained cursor; null
 * starts live-only. Pass a window of 1 for one event at a time. `window` is at most 4 MiB; 0 leaves it out and the
 * host uses its default. On success, CALL_RESULT has the subscription `sid` and the host's granted `topics` and
 * optional `dropped` list in its header. Event stream data is raw JSON in `mndw_event.payload`; call
 * mndw_core_stream_consumed after the application takes each item. */
mndw_status mndw_core_events_subscribe(mndw_core *core, const mndw_str *topics, size_t topic_count, const char *after,
                                       size_t after_len, uint32_t window, uint64_t tag, uint64_t *call_id);
/* One active unsubscribe call per events stream. The stream ends with host `close`, after the unsubscribe CALL_RESULT.
 */
mndw_status mndw_core_events_unsubscribe(mndw_core *core, uint64_t sid, uint64_t tag, uint64_t *call_id);
/* Sends one notice through the host's events service. The daemon owns notice rules and rate limits. `texts` is an
 * optional array of unique language/text pairs. Invalid UTF-8 or duplicate languages return MNDW_E_ARGUMENT before the
 * write; a header above 16 KiB returns MNDW_E_LIMIT. The ordinary call result is MNDW_OK or the daemon's code/message.
 */
mndw_status mndw_core_events_publish(mndw_core *core, const char *key, size_t key_len, const char *level,
                                     size_t level_len, const char *text, size_t text_len, const mndw_translation *texts,
                                     size_t text_count, uint64_t tag, uint64_t *call_id);

mndw_status mndw_core_rci_targets(mndw_core *core, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_rci_request(mndw_core *core, const char *target, size_t target_len, const char *method,
                                  size_t method_len, const char *path, size_t path_len, uint32_t timeout_ms,
                                  const char *body_json, size_t body_len, uint64_t tag, uint64_t *call_id);

/* A zeroed struct with a path starts a process in the plugin scope with the host's defaults. On the wire `path`,
 * `args`, `scope` and (for start) `stdout` are always written; every other field only when it is not zero or
 * empty, and the host then uses its default. */
typedef struct mndw_process {
  mndw_str path;
  const mndw_str *args;
  size_t arg_count;
  const mndw_str *env; /* NAME=value */
  size_t env_count;
  uint32_t scope;            /* MNDW_SCOPE_* */
  uint64_t scope_id;         /* the host call id or the sid the scope names */
  uint32_t stdout_mode;      /* start: MNDW_STDOUT_* */
  uint64_t timeout_ms;       /* at most INT64_MAX */
  uint32_t max_line_bytes;   /* start, lines mode */
  uint32_t window;           /* start */
  uint32_t max_stdout_bytes; /* capture */
  uint32_t max_stderr_bytes; /* capture */
} mndw_process;
/* A host `ok` without a positive integer `sid` gives MNDW_E_INTERNAL with message "process.start ok had no positive
 * sid", increments mndw_core_dropped, and creates no stream. An already-held sid also gives MNDW_E_INTERNAL and creates
 * no stream. */
mndw_status mndw_core_process_start(mndw_core *core, const mndw_process *spec, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_process_capture(mndw_core *core, const mndw_process *spec, uint64_t tag, uint64_t *call_id);
/* grace_ms below zero leaves `graceMs` out and the host uses its default; zero is written. */
mndw_status mndw_core_process_stop(mndw_core *core, uint64_t sid, int32_t grace_ms, uint64_t tag, uint64_t *call_id);
mndw_status mndw_core_process_signal(mndw_core *core, uint64_t sid, uint32_t signal, uint64_t tag, uint64_t *call_id);

/* Host timers; the firing is a TIMER event with `id` == timer_id. every_ms 0 makes a one-shot timer. timer_id 0 is
 * MNDW_E_ARGUMENT; the host checks the rest (PROTOCOL.md "Timers") and answers with the CALL_RESULT. A timer is
 * active from the host's `ok` to its timer_set (a CALL_RESULT MNDW_OK) until a one-shot one fires, or timer_cancel; a
 * firing for an id with no active timer is dropped. Once timer_cancel returns MNDW_OK, no TIMER for that id is handed
 * out, also one already in the queue, and until the host answers the cancel (its CALL_RESULT then waits in the queue),
 * a timer_set of that id returns MNDW_E_STATE. */
mndw_status mndw_core_timer_set(mndw_core *core, uint64_t timer_id, uint64_t after_ms, uint64_t every_ms, uint64_t tag,
                                uint64_t *call_id);
mndw_status mndw_core_timer_cancel(mndw_core *core, uint64_t timer_id, uint64_t tag, uint64_t *call_id);

/* ---- The optional loop (mndw_run.c, Linux only; uses only the functions above) ----
 * Polls `fd`, feeds the core and calls `on_event` for every event, between calls into the core, so the function
 * may call any mndw_core_* function except mndw_core_destroy, mndw_core_received, mndw_core_end,
 * mndw_core_written, mndw_core_next_event and mndw_run. To stop, it returns nonzero. mndw_run never blocks in send
 * or recv (MSG_DONTWAIT; the descriptor's flags are not changed), raises no SIGPIPE (MSG_NOSIGNAL), sets no signal
 * disposition and starts no thread. It reads into a 64 KiB buffer on its own stack, so a thread that runs it needs
 * that much more stack than its callback uses.
 * It returns MNDW_OK in two cases: right after MNDW_EV_END (any failure of the descriptor counts as the end of
 * the connection), or when `on_event` returns nonzero. In the second case it first writes what is queued, or
 * until the descriptor fails, and reads nothing meanwhile, so no event and no `ping` answer comes during that; after
 * such a failure END comes in the next run. It keeps no state: it can be called again, and then starts with the
 * events still in the queue; after MNDW_EV_END it hands out nothing and returns as soon as `fd` reports its end
 * again or the host sends anything, at once for the descriptor that gave the END. Any other result is
 * MNDW_E_ARGUMENT (a null) or one of the three final codes of the handle. */
typedef int (*mndw_event_fn)(mndw_core *core, const mndw_event *event, void *user);
mndw_status mndw_run(mndw_core *core, int fd, mndw_event_fn on_event, void *user);

#ifdef __cplusplus
}
#endif
#endif
