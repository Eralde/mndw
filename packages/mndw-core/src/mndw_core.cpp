// Guest-side host-protocol core. One thread, no I/O, no callbacks; every exported call catches exceptions.
#include "mndw_core.h"

#include <algorithm>
#include <cstring>
#include <deque>
#include <iterator>
#include <map>
#include <memory>
#include <new>
#include <string>
#include <string_view>
#include <vector>

#include <yyjson.h>

namespace {
constexpr size_t max_header = 16 * 1024;
constexpr size_t max_payload = 4 * 1024 * 1024;
constexpr size_t max_body = max_header + 1 + max_payload;
constexpr size_t max_call_payload = 1024 * 1024;

const char *const code_names[] = {"",           "bad_request", "unsupported",        "not_permitted", "not_found",
                                  "permission", "limit",       "output_limit",       "timeout",       "canceled",
                                  "closed",     "busy",        "target_unreachable", "internal"};

// A failure inside an export. A fixed text is kept as a pointer: storing it allocates nothing, so a lookup that finds
// nothing cannot turn into MNDW_E_MEMORY. The pointer form takes static text only; any other text goes through the
// std::string form, which the guard copies.
struct Fail {
  Fail(mndw_status code, const char *message) : status(code), fixed(message) {}
  Fail(mndw_status code, std::string message) : status(code), text(std::move(message)) {}

  mndw_status status;
  const char *fixed = nullptr;
  std::string text;
};

// yyjson allocates through the global operator new like the rest of the core, so a plugin's replacement of it sees
// every allocation, and a failed one comes back as a null, never as an exception.
void *json_malloc(void *, size_t size) { return ::operator new(size, std::nothrow); }
void json_free(void *, void *memory) { ::operator delete(memory); }
void *json_realloc(void *, void *memory, size_t old_size, size_t size) {
  void *grown = ::operator new(size, std::nothrow);
  if (grown == nullptr) { return nullptr; }
  if (memory != nullptr) {
    std::memcpy(grown, memory, std::min(old_size, size));
    ::operator delete(memory);
  }
  return grown;
}
const yyjson_alc allocator = {json_malloc, json_realloc, json_free, nullptr};

struct DocFree {
  void operator()(yyjson_doc *doc) const { yyjson_doc_free(doc); }
};
struct MutDocFree {
  void operator()(yyjson_mut_doc *doc) const { yyjson_mut_doc_free(doc); }
};
struct TextFree {
  void operator()(char *text) const { json_free(nullptr, text); }
};
using Doc = std::unique_ptr<yyjson_doc, DocFree>;

// Null for text that is not one JSON object. A host header is read with YYJSON_READ_BIGNUM_AS_RAW: an integer beyond
// 64 bits, or a real too large for a double, stays its text (a raw value), so event_type can still tell an integer
// from a real.
Doc parse_object(std::string_view text) {
  yyjson_read_err err{};
  // Without YYJSON_READ_INSITU the reader does not write to the text.
  Doc doc(yyjson_read_opts(const_cast<char *>(text.data()), text.size(), YYJSON_READ_BIGNUM_AS_RAW, &allocator, &err));
  if (!doc && err.code == YYJSON_READ_ERROR_MEMORY_ALLOCATION) { throw std::bad_alloc(); }
  if (doc && !yyjson_is_obj(yyjson_doc_get_root(doc.get()))) { doc.reset(); }
  return doc;
}

yyjson_val *field(const Doc &doc, const char *key) { return yyjson_obj_get(yyjson_doc_get_root(doc.get()), key); }

std::string_view str_of(yyjson_val *value) { return {yyjson_get_str(value), yyjson_get_len(value)}; }

std::string_view view(const void *bytes, size_t len) {
  if (bytes == nullptr && len > 0) { throw Fail{MNDW_E_ARGUMENT, "null pointer with a length"}; }
  if (bytes == nullptr) { return {}; }
  return {static_cast<const char *>(bytes), len};
}

// One guest header. yyjson writes keys in the order they are added, and the host's transcripts have them sorted, so
// every builder adds them sorted by their bytes. Keys and values added are not copied: they must outlive the Header.
class Header {
 public:
  Header() : doc_(yyjson_mut_doc_new(&allocator)) {
    if (!doc_) { throw std::bad_alloc(); }
    root_ = yyjson_mut_obj(doc_.get());
    if (root_ == nullptr) { throw std::bad_alloc(); }
    yyjson_mut_doc_set_root(doc_.get(), root_);
  }

  Header &str(const char *key, std::string_view value) {
    return added(yyjson_mut_obj_add_strn(doc_.get(), root_, key, value.empty() ? "" : value.data(), value.size()));
  }
  Header &uint(const char *key, uint64_t value) {
    return added(yyjson_mut_obj_add_uint(doc_.get(), root_, key, value));
  }
  Header &sint(const char *key, int64_t value) { return added(yyjson_mut_obj_add_sint(doc_.get(), root_, key, value)); }

  // An array of strings; the caller's null with a count is MNDW_E_ARGUMENT.
  Header &strs(const char *key, const mndw_str *items, size_t count) {
    if (items == nullptr && count > 0) { throw Fail{MNDW_E_ARGUMENT, "null list with a count"}; }
    yyjson_mut_val *list = yyjson_mut_arr(doc_.get());
    if (list == nullptr) { throw std::bad_alloc(); }
    for (size_t at = 0; at < count; at++) {
      const std::string_view text = view(items[at].ptr, items[at].len);
      if (!yyjson_mut_arr_add_strn(doc_.get(), list, text.empty() ? "" : text.data(), text.size())) {
        throw std::bad_alloc();
      }
    }
    return added(yyjson_mut_obj_add_val(doc_.get(), root_, key, list));
  }

  Header &translations(const char *key, const mndw_translation *items, size_t count) {
    if (items == nullptr && count > 0) { throw Fail{MNDW_E_ARGUMENT, "null translations with a count"}; }
    std::vector<size_t> order(count);
    for (size_t at = 0; at < count; at++) {
      order[at] = at;
    }
    std::sort(order.begin(), order.end(), [&](size_t left, size_t right) {
      const mndw_str left_language = items[left].language;
      const mndw_str right_language = items[right].language;
      const int compared =
          view(left_language.ptr, left_language.len).compare(view(right_language.ptr, right_language.len));
      return compared != 0 ? compared < 0 : left < right;
    });

    yyjson_mut_val *object = yyjson_mut_obj(doc_.get());
    if (object == nullptr) { throw std::bad_alloc(); }
    std::string_view previous_language;
    bool has_previous_language = false;
    for (size_t index : order) {
      const std::string_view language = view(items[index].language.ptr, items[index].language.len);
      const std::string_view text = view(items[index].text.ptr, items[index].text.len);
      if (has_previous_language && previous_language == language) {
        throw Fail{MNDW_E_ARGUMENT, "events.publish texts has a duplicate language"};
      }
      yyjson_mut_val *name = yyjson_mut_strn(doc_.get(), language.empty() ? "" : language.data(), language.size());
      yyjson_mut_val *value = yyjson_mut_strn(doc_.get(), text.empty() ? "" : text.data(), text.size());
      if (name == nullptr || value == nullptr || !yyjson_mut_obj_add(object, name, value)) { throw std::bad_alloc(); }
      previous_language = language;
      has_previous_language = true;
    }
    return added(yyjson_mut_obj_add_val(doc_.get(), root_, key, object));
  }

  // PROTOCOL.md "Scopes": "plugin", {"call": id} or {"sid": sid}.
  Header &scope(uint32_t scope, uint64_t id) {
    if (scope == MNDW_SCOPE_PLUGIN) { return str("scope", "plugin"); }
    if (scope != MNDW_SCOPE_CALL && scope != MNDW_SCOPE_STREAM) { throw Fail{MNDW_E_ARGUMENT, "unknown scope"}; }
    yyjson_mut_val *object = yyjson_mut_obj(doc_.get());
    if (object == nullptr ||
        !yyjson_mut_obj_add_uint(doc_.get(), object, scope == MNDW_SCOPE_CALL ? "call" : "sid", id)) {
      throw std::bad_alloc();
    }
    return added(yyjson_mut_obj_add_val(doc_.get(), root_, "scope", object));
  }

  // An HTTP answer's `headers`: one array per name, the names sorted by their bytes, the values of a name in the
  // order given. The caller has checked the pointers.
  Header &headers(const mndw_header *items, size_t count) {
    std::vector<size_t> order(count);
    for (size_t at = 0; at < count; at++) {
      order[at] = at;
    }
    std::sort(order.begin(), order.end(), [&](size_t left, size_t right) {
      const int compared = text_of(items[left].name).compare(text_of(items[right].name));
      return compared != 0 ? compared < 0 : left < right;
    });

    yyjson_mut_val *object = yyjson_mut_obj(doc_.get());
    if (object == nullptr) { throw std::bad_alloc(); }
    yyjson_mut_val *values = nullptr;
    for (size_t at = 0; at < count; at++) {
      const mndw_header &item = items[order[at]];
      if (at == 0 || text_of(item.name) != text_of(items[order[at - 1]].name)) {
        const std::string_view name = text_of(item.name);
        yyjson_mut_val *key = yyjson_mut_strn(doc_.get(), name.data(), name.size());
        values = yyjson_mut_arr(doc_.get());
        if (key == nullptr || values == nullptr) { throw std::bad_alloc(); }
        yyjson_mut_obj_add(object, key, values);
      }
      const std::string_view text = text_of(item.value);
      yyjson_mut_val *value = yyjson_mut_strn(doc_.get(), text.data(), text.size());
      if (value == nullptr) { throw std::bad_alloc(); }
      yyjson_mut_arr_append(values, value);
    }
    return added(yyjson_mut_obj_add_val(doc_.get(), root_, "headers", object));
  }

  std::string text() const {
    size_t len = 0;
    yyjson_write_err err{};
    std::unique_ptr<char, TextFree> out(
        yyjson_mut_write_opts(doc_.get(), YYJSON_WRITE_LOWERCASE_HEX, &allocator, &len, &err));
    if (!out && err.code == YYJSON_WRITE_ERROR_MEMORY_ALLOCATION) { throw std::bad_alloc(); }
    if (!out) { throw Fail{MNDW_E_ARGUMENT, err.msg}; }
    return std::string(out.get(), len);
  }

 private:
  // yyjson takes a null string as an error, so empty text points at "".
  static std::string_view text_of(mndw_str value) {
    return value.len == 0 ? "" : std::string_view(value.ptr, value.len);
  }

  Header &added(bool done) {
    if (!done) { throw std::bad_alloc(); }
    return *this;
  }

  std::unique_ptr<yyjson_mut_doc, MutDocFree> doc_;
  yyjson_mut_val *root_ = nullptr;
};

struct Event {
  mndw_event pub{};
  Doc header;
  std::string header_text;
  std::string shutdown_reason;
  std::string payload;
  std::string route;
  std::string method;
  std::string query;
  std::string protocol;
  std::string message;
};

mndw_str borrowed(const std::string &text) { return {text.c_str(), text.size()}; }

// A host frame that is well-formed but wrong (PROTOCOL.md "Host frames that end the connection"): the core drops it and
// counts it. `reason` is static text, so dropping allocates nothing.
struct Drop {
  const char *reason;
};

uint64_t positive(const Doc &header, const char *key, const char *reason) {
  yyjson_val *found = field(header, key);
  if (!yyjson_is_uint(found) || yyjson_get_uint(found) == 0) { throw Drop{reason}; }
  return yyjson_get_uint(found);
}

std::string_view text(const Doc &header, const char *key, const char *reason) {
  yyjson_val *found = field(header, key);
  if (!yyjson_is_str(found)) { throw Drop{reason}; }
  return str_of(found);
}

// A field the core reads but does not require: `fallback` when it is absent or not an integer in int64_t's range. The
// plugin can still look the field up.
int64_t optional_int(const Doc &header, const char *key, int64_t fallback) {
  yyjson_val *found = field(header, key);
  if (!yyjson_is_int(found) || (yyjson_is_uint(found) && yyjson_get_uint(found) > uint64_t(INT64_MAX))) {
    return fallback;
  }
  return yyjson_get_sint(found);
}

uint32_t host_close_code(const Doc &header) {
  const int64_t code = optional_int(header, "code", 1006);
  return code >= 0 && uint64_t(code) <= UINT32_MAX ? static_cast<uint32_t>(code) : 1006;
}

uint64_t optional_uint(const Doc &header, const char *key) {
  yyjson_val *found = field(header, key);
  return yyjson_is_uint(found) ? yyjson_get_uint(found) : 0;
}

// The `code` of a host `err`; a code the core does not know, or none, is MNDW_E_INTERNAL.
mndw_status error_code(yyjson_val *code) {
  const std::string_view name = yyjson_is_str(code) ? str_of(code) : std::string_view();
  for (mndw_status at = MNDW_E_BAD_REQUEST; at <= MNDW_E_INTERNAL; at++) {
    if (name == code_names[at]) { return at; }
  }
  return MNDW_E_INTERNAL;
}

// RFC 6901 syntax, checked whole: yyjson stops at the first token it cannot resolve, and a pointer the caller got
// wrong must be MNDW_E_ARGUMENT whatever the header holds.
bool valid_pointer(std::string_view pointer) {
  if (!pointer.empty() && pointer.front() != '/') { return false; }
  for (size_t at = pointer.find('~'); at != std::string_view::npos; at = pointer.find('~', at + 1)) {
    if (at + 1 == pointer.size() || (pointer[at + 1] != '0' && pointer[at + 1] != '1')) { return false; }
  }
  return true;
}

uint32_t json_type(yyjson_val *value) {
  switch (yyjson_get_type(value)) {
    case YYJSON_TYPE_NULL: return MNDW_JSON_NULL;
    case YYJSON_TYPE_BOOL: return yyjson_get_bool(value) ? MNDW_JSON_TRUE : MNDW_JSON_FALSE;
    case YYJSON_TYPE_NUM: return yyjson_is_real(value) ? MNDW_JSON_REAL : MNDW_JSON_INT;
    case YYJSON_TYPE_RAW: {
      // Only an integer beyond 64 bits, or a real too large for a double, is read raw (YYJSON_READ_BIGNUM_AS_RAW).
      const std::string_view digits(yyjson_get_raw(value), yyjson_get_len(value));
      return digits.find_first_of(".eE") == std::string_view::npos ? MNDW_JSON_INT : MNDW_JSON_REAL;
    }
    case YYJSON_TYPE_STR: return MNDW_JSON_STRING;
    case YYJSON_TYPE_ARR: return MNDW_JSON_ARRAY;
    default: return MNDW_JSON_OBJECT;  // YYJSON_TYPE_OBJ: the caller passes no null
  }
}

// A host call waiting for the plugin's answer.
struct HostCall {
  bool websocket = false;
  uint64_t sid = 0;
};

// A call of ours waiting for the host's answer.
struct GuestCall {
  enum Kind { plain, timer_set, timer_cancel, process_start, events_subscribe, events_publish } kind = plain;
  uint64_t timer_id = 0;  // timer_set, timer_cancel
  bool cancel_sent = false;
  bool repeating = false;  // timer_set
  bool written = false;    // events_publish
  uint64_t tag = 0;        // the caller's
};

struct ControlFrame {
  std::string wire;
  uint64_t call_id = 0;
};

// An active host timer.
struct Timer {
  bool repeating = false;
  uint64_t tag = 0;  // its timer_set's
};

struct Stream {
  uint32_t kind = 0;
  uint64_t tag = 0;
  bool unsubscribing = false;
};

struct DeferredStreamData {
  std::deque<size_t> messages;
  bool ended = false;
};

// The last 256 ids of one kind, each with a note, the oldest pushed out: enough to tell a race from a mistake, and
// bounded.
class Recent {
 public:
  void add(uint64_t id, uint64_t note) {
    if (!notes_.emplace(id, note).second) { return; }
    order_.push_back(id);
    if (order_.size() > 256) {
      notes_.erase(order_.front());
      order_.pop_front();
    }
  }
  const uint64_t *find(uint64_t id) const {
    const auto found = notes_.find(id);
    return found != notes_.end() ? &found->second : nullptr;
  }
  void take(uint64_t id) {
    if (notes_.erase(id) == 0) { return; }
    order_.erase(std::find(order_.begin(), order_.end(), id));
  }

 private:
  std::map<uint64_t, uint64_t> notes_;
  std::deque<uint64_t> order_;
};

enum class Answer { http, websocket };

// The statuses a refused ws.open may carry (PROTOCOL.md "Host calls"), and 0 for none.
bool refusal_status(uint32_t status) {
  static const uint32_t allowed[] = {0, 400, 401, 403, 404, 409, 429, 503};
  return std::find(std::begin(allowed), std::end(allowed), status) != std::end(allowed);
}

bool websocket_close_code(uint32_t code) {
  static const uint32_t allowed[] = {1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013};
  return std::find(std::begin(allowed), std::end(allowed), code) != std::end(allowed) || (code >= 4000 && code <= 4999);
}

bool valid_utf8(std::string_view text) {
  for (size_t at = 0; at < text.size();) {
    const unsigned char first = static_cast<unsigned char>(text[at]);
    if (first <= 0x7f) {
      at++;
      continue;
    }
    if (first >= 0xc2 && first <= 0xdf) {
      if (at + 1 >= text.size() || (static_cast<unsigned char>(text[at + 1]) & 0xc0) != 0x80) { return false; }
      at += 2;
      continue;
    }
    if (first >= 0xe0 && first <= 0xef) {
      if (at + 2 >= text.size()) { return false; }
      const unsigned char second = static_cast<unsigned char>(text[at + 1]);
      const unsigned char third = static_cast<unsigned char>(text[at + 2]);
      if ((third & 0xc0) != 0x80 || (second & 0xc0) != 0x80 || (first == 0xe0 && second < 0xa0) ||
          (first == 0xed && second >= 0xa0)) {
        return false;
      }
      at += 3;
      continue;
    }
    if (first >= 0xf0 && first <= 0xf4) {
      if (at + 3 >= text.size()) { return false; }
      const unsigned char second = static_cast<unsigned char>(text[at + 1]);
      if ((second & 0xc0) != 0x80 || (static_cast<unsigned char>(text[at + 2]) & 0xc0) != 0x80 ||
          (static_cast<unsigned char>(text[at + 3]) & 0xc0) != 0x80 || (first == 0xf0 && second < 0x90) ||
          (first == 0xf4 && second >= 0x90)) {
        return false;
      }
      at += 4;
      continue;
    }
    return false;
  }
  return true;
}
}  // namespace

struct mndw_core {
  std::string input;
  bool greeted = false;
  bool ready_sent = false;
  bool shutdown_seen = false;
  bool ended = false;
  mndw_status dead = MNDW_OK;
  uint64_t dropped = 0;        // host frames dropped (Drop)
  const char *last_drop = "";  // why the last one was
  const char *error = "";
  std::string error_text;  // the text `error` points at when it is not fixed

  std::deque<Event> events;
  Event current;

  std::deque<ControlFrame> control;
  std::map<uint64_t, std::deque<std::string>> stream_output;
  std::deque<uint64_t> stream_turns;
  std::string writing;
  uint64_t writing_call_id = 0;
  size_t sent = 0;
  size_t queued = 0;

  std::map<uint64_t, HostCall> serving;  // the host's calls waiting for the plugin's answer
  uint64_t highest_host_id = 0;          // above it: an id the host never used
  // Host calls the core answered `canceled` itself and the plugin has not answered yet; the note is a ws.open's sid.
  Recent canceled;

  std::map<uint64_t, Stream> streams;
  std::map<uint64_t, DeferredStreamData> deferred_stream_data;
  Recent ended_by_host;
  Recent closed_by_plugin;
  Recent closed_processes;
  Recent canceled_websockets;

  uint64_t next_call_id = 1;
  std::map<uint64_t, GuestCall> pending;  // our calls without the host's answer
  std::map<uint64_t, Timer> timers;       // active timers by id
  // Timers whose cancel awaits the host's answer, by id: the timer.cancel call whose answer ends the wait.
  std::map<uint64_t, uint64_t> timer_cancels;

  static std::string encode(const Header &header, std::string_view payload = {}) {
    std::string encoded_header = header.text();
    if (encoded_header.size() > max_header) { throw Fail{MNDW_E_LIMIT, "frame header above 16 KiB"}; }
    const size_t body = encoded_header.size() + 1 + payload.size();
    std::string wire{char(body >> 24), char(body >> 16), char(body >> 8), char(body)};
    wire.reserve(4 + body);
    wire.append(encoded_header).push_back('\n');
    wire.append(payload);
    return wire;
  }

  void send_control(const Header &header, std::string_view payload = {}) {
    control.push_back({encode(header, payload), 0});
    queued += control.back().wire.size();
  }

  void send_stream(uint64_t sid, const Header &header, std::string_view payload = {}) {
    std::string wire = encode(header, payload);
    auto found = stream_output.find(sid);
    const bool new_lane = found == stream_output.end();
    if (new_lane) { found = stream_output.emplace(sid, std::deque<std::string>{}).first; }
    found->second.push_back(std::move(wire));
    queued += found->second.back().size();
    if (new_lane) { stream_turns.push_back(sid); }
  }

  void discard_stream_output(uint64_t sid) {
    const auto found = stream_output.find(sid);
    if (found == stream_output.end()) { return; }
    for (const std::string &wire : found->second) {
      queued -= wire.size();
    }
    stream_output.erase(found);
    stream_turns.erase(std::remove(stream_turns.begin(), stream_turns.end(), sid), stream_turns.end());
  }

  void discard_stream_events(uint64_t sid) {
    events.erase(std::remove_if(events.begin(), events.end(),
                                [&](const Event &event) {
                                  return event.pub.sid == sid && (event.pub.kind == MNDW_EV_STREAM_DATA ||
                                                                  event.pub.kind == MNDW_EV_STREAM_CLOSED);
                                }),
                 events.end());
  }

  void remember_host_close(uint64_t sid, uint32_t code) { ended_by_host.add(sid, code); }

  bool pending_websocket_sid(uint64_t sid) const {
    for (const auto &waiting : serving) {
      if (waiting.second.websocket && waiting.second.sid == sid) { return true; }
    }
    return false;
  }

  Event &push(uint32_t kind) {
    events.emplace_back();
    Event &event = events.back();
    event.pub.kind = kind;
    event.pub.exit_code = -1;
    return event;
  }

  void expose_current() {
    current.pub.header = borrowed(current.header_text);
    current.pub.payload = borrowed(current.payload);
    current.pub.route = borrowed(current.route);
    current.pub.method = borrowed(current.method);
    current.pub.query = borrowed(current.query);
    current.pub.protocol = borrowed(current.protocol);
    current.pub.message = borrowed(current.message);
    current.pub.shutdown_reason = borrowed(current.shutdown_reason);
  }

  void next_event(mndw_event *out, bool deferred_credit) {
    if (out == nullptr) { throw Fail{MNDW_E_ARGUMENT, "null event"}; }
    if (events.empty()) {
      current = Event{};
      current.pub.exit_code = -1;
      expose_current();
      *out = current.pub;
      return;
    }

    Event &next = events.front();
    if (next.pub.kind == MNDW_EV_STREAM_DATA) {
      if (deferred_credit || next.pub.stream_kind == MNDW_STREAM_EVENTS) {
        const uint64_t sid = next.pub.sid;
        const bool ended = ended_by_host.find(sid) != nullptr || closed_by_plugin.find(sid) != nullptr ||
                           closed_processes.find(sid) != nullptr;
        if (!ended) {
          DeferredStreamData &pending = deferred_stream_data[sid];
          if (!pending.ended) { pending.messages.push_back(next.payload.size()); }
        }
      } else {
        send_control(Header().uint("bytes", next.payload.size() + 64).uint("sid", next.pub.sid).str("t", "credit"));
      }
    } else if (next.pub.kind == MNDW_EV_STREAM_CLOSED) {
      deferred_stream_data.erase(next.pub.sid);
    }

    current = std::move(next);
    events.pop_front();
    expose_current();
    *out = current.pub;
  }

  void stream_consumed(uint64_t sid) {
    serving_state();
    if (sid == 0) { throw Fail{MNDW_E_ARGUMENT, "stream id must be positive"}; }
    const auto found = deferred_stream_data.find(sid);
    const bool ended = (found != deferred_stream_data.end() && found->second.ended) ||
                       ended_by_host.find(sid) != nullptr || closed_by_plugin.find(sid) != nullptr ||
                       closed_processes.find(sid) != nullptr;
    if (ended) {
      deferred_stream_data.erase(sid);
      return;
    }
    if (found == deferred_stream_data.end() || found->second.messages.empty()) {
      throw Fail{MNDW_E_STATE, "no delivered stream message is awaiting credit"};
    }

    send_control(Header().uint("bytes", found->second.messages.front() + 64).uint("sid", sid).str("t", "credit"));
    found->second.messages.pop_front();
    if (found->second.messages.empty()) { deferred_stream_data.erase(found); }
  }

  // A frame is read once it is whole. Only the frame ceiling is checked: the host sends no call or answer payload above
  // 1 MiB (PROTOCOL.md "Limits and lifetime").
  void feed(std::string_view bytes) {
    input.append(bytes);
    size_t at = 0;
    while (input.size() - at >= 4) {
      const auto *raw = reinterpret_cast<const unsigned char *>(input.data() + at);
      const size_t body = (size_t(raw[0]) << 24) | (size_t(raw[1]) << 16) | (size_t(raw[2]) << 8) | size_t(raw[3]);
      if (body < 3 || body > max_body) { throw Fail{MNDW_E_PROTOCOL, "frame length out of range"}; }
      if (input.size() - at - 4 < body) { break; }

      const std::string_view frame(input.data() + at + 4, body);
      const size_t separator = frame.substr(0, max_header + 1).find('\n');
      if (separator == std::string_view::npos) { throw Fail{MNDW_E_PROTOCOL, "frame has no separator"}; }
      Doc header = parse_object(frame.substr(0, separator));
      yyjson_val *type = header ? field(header, "t") : nullptr;
      if (!yyjson_is_str(type) || yyjson_get_len(type) == 0) {
        throw Fail{MNDW_E_PROTOCOL, "frame header is not an object with a type"};
      }
      at += 4 + body;
      try {
        receive(std::move(header), frame.substr(0, separator), std::string(frame.substr(separator + 1)));
      } catch (const Drop &drop) {
        dropped++;
        last_drop = drop.reason;
      }
    }
    input.erase(0, at);
  }

  // `wire` is the header's text as it came; an event hands out these bytes, not a re-serialized copy.
  void receive(Doc header, std::string_view wire, std::string payload) {
    const std::string_view type_name = str_of(field(header, "t"));
    if (!greeted) {
      if (type_name != "hello") { throw Fail{MNDW_E_PROTOCOL, "first host message is not hello"}; }
      yyjson_val *proto = field(header, "proto");
      const bool valid_proto =
          yyjson_is_int(proto) && (yyjson_is_uint(proto) ? yyjson_get_uint(proto) == MNDW_CORE_PROTO
                                                         : yyjson_get_sint(proto) == MNDW_CORE_PROTO);
      if (!valid_proto) { throw Fail{MNDW_E_PROTOCOL, "unsupported protocol version"}; }
      std::string header_text(wire);
      greeted = true;
      Event &event = push(MNDW_EV_HELLO);
      event.header = std::move(header);
      event.header_text = std::move(header_text);
      return;
    }

    if (type_name == "call") {
      const uint64_t id = positive(header, "id", "a host call without a positive id");
      const std::string_view op = text(header, "op", "a host call without a string op");
      if (shutdown_seen && (op == "http.request" || op == "ws.open")) {
        throw Drop{"a new host request after shutdown"};
      }
      if (op == "ping") {
        send_control(Header().uint("id", id).str("t", "ok"));
      } else if (op == "http.request" || op == "ws.open") {
        host_call(id, op == "ws.open", std::move(header), wire, std::move(payload));
      } else {
        send_control(
            Header().str("code", "unsupported").uint("id", id).str("message", "unsupported operation").str("t", "err"));
      }
      highest_host_id = std::max(highest_host_id, id);
      return;
    }
    if (type_name == "shutdown") {
      host_shutdown(std::move(header), wire);
      return;
    }
    if (type_name == "cancel") {
      // A call answered or canceled already, or one the host never made, is ignored.
      const auto found = serving.find(positive(header, "id", "a cancel without a positive id"));
      if (found == serving.end()) { return; }
      const uint64_t id = found->first;
      send_control(Header().str("code", "canceled").uint("id", id).str("message", "request canceled").str("t", "err"));
      push(MNDW_EV_CANCELED).pub.id = id;
      canceled.add(id, found->second.sid);
      if (found->second.websocket) { canceled_websockets.add(found->second.sid, 1006); }
      serving.erase(found);
      return;
    }
    if (type_name == "ok" || type_name == "err") {
      answer(type_name == "ok", std::move(header), wire, std::move(payload));
      return;
    }
    if (type_name == "timer") {
      fire(std::move(header), wire);
      return;
    }
    if (type_name == "data" || type_name == "close") {
      stream_frame(type_name == "data", std::move(header), wire, std::move(payload));
      return;
    }
    if (type_name == "hello") { throw Drop{"a second hello"}; }
    if (type_name == "ready" || type_name == "credit") { throw Drop{"a ready or credit from the host"}; }
    throw Fail{MNDW_E_PROTOCOL, "unknown message type: " + std::string(type_name)};
  }

  void host_shutdown(Doc header, std::string_view wire) {
    if (shutdown_seen) { throw Drop{"a second shutdown"}; }
    shutdown_seen = true;
    auto stream = streams.begin();
    while (stream != streams.end()) {
      if (stream->second.kind != MNDW_STREAM_WEBSOCKET) {
        ++stream;
        continue;
      }
      const uint64_t sid = stream->first;
      const Stream held = stream->second;
      deferred_stream_data.erase(sid);
      Event &closed = push(MNDW_EV_STREAM_CLOSED);
      closed.pub.code = MNDW_E_CLOSED;
      closed.pub.sid = sid;
      closed.pub.tag = held.tag;
      closed.pub.stream_kind = MNDW_STREAM_WEBSOCKET;
      closed.pub.close_code = 1012;
      remember_host_close(sid, 1012);
      discard_stream_output(sid);
      stream = streams.erase(stream);
    }
    std::string header_text(wire);
    Event &event = push(MNDW_EV_SHUTDOWN);
    event.pub.deadline_ms = optional_int(header, "deadlineMs", 0);
    event.shutdown_reason = "stop";
    yyjson_val *reason = field(header, "reason");
    if (yyjson_is_str(reason)) {
      const std::string_view value = str_of(reason);
      if (value == "remove" || value == "disable" || value == "restart" || value == "upgrade" || value == "stop" ||
          value == "reconcile") {
        event.shutdown_reason = std::string(value);
      }
    }
    event.header = std::move(header);
    event.header_text = std::move(header_text);
  }

  void stream_frame(bool data, Doc header, std::string_view wire, std::string payload) {
    const uint64_t sid = positive(header, "sid", "a stream frame without a positive sid");
    const auto found = streams.find(sid);
    if (found == streams.end()) {
      if (ended_by_host.find(sid) != nullptr || closed_by_plugin.find(sid) != nullptr) {
        if (!data) {
          remember_host_close(sid, host_close_code(header));
          discard_stream_output(sid);
        }
        return;
      }
      if (canceled_websockets.find(sid) != nullptr) {
        if (!data) {
          remember_host_close(sid, host_close_code(header));
          canceled_websockets.take(sid);
          return;
        }
      }
      throw Drop{"data or close for a sid the core does not hold"};
    }
    const Stream stream = found->second;
    std::string header_text(wire);
    if (data) {
      uint32_t data_kind = stream.kind == MNDW_STREAM_EVENTS ? MNDW_DATA_EVENT : MNDW_DATA_OUTPUT;
      uint32_t item_reason = 0;
      if (stream.kind == MNDW_STREAM_WEBSOCKET) {
        const std::string_view kind = text(header, "kind", "a WebSocket data frame without a kind");
        if (kind == "text") {
          data_kind = MNDW_DATA_TEXT;
        } else if (kind == "binary") {
          data_kind = MNDW_DATA_BINARY;
        } else {
          throw Drop{"a WebSocket data frame with an invalid kind"};
        }
      } else if (stream.kind == MNDW_STREAM_EVENTS) {
        try {
          const Doc item = parse_object(payload);
          if (!item) { throw Drop{"an events data frame without an object item"}; }
          const std::string_view item_type = text(item, "type", "an events data item without a type");
          if (item_type == "event") {
            yyjson_val *event = field(item, "event");
            if (!yyjson_is_obj(event)) { throw Drop{"an events item without an event object"}; }
            if (!yyjson_is_obj(yyjson_obj_get(event, "payload"))) {
              throw Drop{"an events event with a non-object payload"};
            }
          } else if (item_type == "resync") {
            const std::string_view reason = text(item, "reason", "an events resync item without a reason");
            if (reason == "started") {
              data_kind = MNDW_DATA_RESYNC;
              item_reason = MNDW_RESYNC_STARTED;
            } else if (reason == "cursor_expired") {
              data_kind = MNDW_DATA_RESYNC;
              item_reason = MNDW_RESYNC_CURSOR_EXPIRED;
            } else {
              throw Drop{"an events resync item with an invalid reason"};
            }
          } else {
            throw Drop{"an events data frame with an invalid item type"};
          }
        } catch (const Drop &) {
          send_control(Header().uint("bytes", payload.size() + 64).uint("sid", sid).str("t", "credit"));
          throw;
        }
      }
      Event &event = push(MNDW_EV_STREAM_DATA);
      event.pub.sid = sid;
      event.pub.tag = stream.tag;
      event.pub.stream_kind = stream.kind;
      event.pub.data_kind = data_kind;
      event.pub.reason = item_reason;
      event.header = std::move(header);
      event.header_text = std::move(header_text);
      event.payload = std::move(payload);
      return;
    }

    uint32_t reason_kind = 0;
    int64_t exit_code = -1;
    int64_t signal = 0;
    int64_t dropped_lines = 0;
    uint32_t close_code = 0;
    if (stream.kind == MNDW_STREAM_PROCESS) {
      const std::string_view reason = text(header, "reason", "a process close without a reason");
      if (reason == "exit") {
        reason_kind = MNDW_CLOSE_EXIT;
      } else if (reason == "timeout") {
        reason_kind = MNDW_CLOSE_TIMEOUT;
      } else if (reason == "canceled") {
        reason_kind = MNDW_CLOSE_CANCELED;
      } else {
        throw Drop{"a process close with an invalid reason"};
      }
      exit_code = optional_int(header, "exitCode", -1);
      signal = optional_int(header, "signal", 0);
      dropped_lines = optional_int(header, "dropped", 0);
    } else if (stream.kind == MNDW_STREAM_EVENTS) {
      const std::string_view reason = text(header, "reason", "an events close without a reason");
      if (reason == "unsubscribed") {
        reason_kind = MNDW_CLOSE_EVENTS_UNSUBSCRIBED;
      } else if (reason == "closed") {
        reason_kind = MNDW_CLOSE_EVENTS_CLOSED;
      } else {
        throw Drop{"an events close with an invalid reason"};
      }
    } else {
      close_code = host_close_code(header);
    }
    Event &event = push(MNDW_EV_STREAM_CLOSED);
    event.pub.sid = sid;
    event.pub.tag = stream.tag;
    event.pub.stream_kind = stream.kind;
    event.pub.reason = reason_kind;
    event.pub.exit_code = exit_code;
    event.pub.signal = signal;
    event.pub.dropped = dropped_lines;
    event.pub.close_code = close_code;
    event.header = std::move(header);
    event.header_text = std::move(header_text);
    event.payload = std::move(payload);
    remember_host_close(sid, stream.kind == MNDW_STREAM_EVENTS ? reason_kind : close_code);
    deferred_stream_data[sid].ended = true;
    if (stream.kind == MNDW_STREAM_WEBSOCKET) {
      discard_stream_output(sid);
    } else if (stream.kind == MNDW_STREAM_PROCESS) {
      closed_processes.add(sid, 0);
    }
    streams.erase(found);
  }

  void host_call(uint64_t id, bool websocket, Doc header, std::string_view wire, std::string payload) {
    if (serving.count(id) != 0) { throw Drop{"a host call whose id is still pending"}; }
    static const char *const missing = "an http.request or ws.open without a string route, method, query or protocol";
    const uint64_t sid = websocket ? positive(header, "sid", "a ws.open without a positive sid") : 0;
    if (websocket &&
        (streams.count(sid) != 0 || ended_by_host.find(sid) != nullptr || closed_by_plugin.find(sid) != nullptr ||
         canceled_websockets.find(sid) != nullptr || pending_websocket_sid(sid))) {
      throw Drop{"a ws.open reuses a recent sid"};
    }
    std::string route(text(header, "route", missing));
    std::string method(websocket ? std::string_view() : text(header, "method", missing));
    std::string query(text(header, "query", missing));
    std::string protocol(websocket ? text(header, "protocol", missing) : std::string_view());
    std::string header_text(wire);
    Event &event = push(websocket ? MNDW_EV_WS_OPEN : MNDW_EV_HTTP_REQUEST);
    event.pub.id = id;
    event.pub.sid = sid;
    event.route = std::move(route);
    event.method = std::move(method);
    event.query = std::move(query);
    event.protocol = std::move(protocol);
    if (!websocket) { event.payload = std::move(payload); }
    event.header = std::move(header);
    event.header_text = std::move(header_text);
    serving[id] = HostCall{websocket, sid};
  }

  // The host's answer to a call of ours: exactly one CALL_RESULT per call. An answer for an id with no pending call,
  // a second answer among them, is dropped.
  void answer(bool ok, Doc header, std::string_view wire, std::string payload) {
    const auto found = pending.find(positive(header, "id", "an answer without a positive id"));
    if (found == pending.end()) { throw Drop{"an answer for no pending guest call"}; }
    const uint64_t id = found->first;
    const GuestCall call = found->second;
    std::string header_text(wire);
    std::string message;
    yyjson_val *text = field(header, "message");
    if (!ok && yyjson_is_str(text)) { message = str_of(text); }

    Event &event = push(MNDW_EV_CALL_RESULT);
    event.pub.id = id;
    event.pub.tag = call.tag;
    if (ok) {
      event.pub.sid = optional_uint(header, "sid");
      event.pub.status = optional_int(header, "status", 0);
      event.pub.pid = optional_int(header, "pid", 0);
      event.pub.exit_code = optional_int(header, "exitCode", -1);
      event.pub.signal = optional_int(header, "signal", 0);
      // The plugin splits the payload here, so a value it cannot split at is as absent.
      const int64_t stdout_bytes = optional_int(header, "stdoutBytes", 0);
      event.pub.stdout_bytes = stdout_bytes >= 0 && uint64_t(stdout_bytes) <= payload.size() ? stdout_bytes : 0;
      event.pub.timer_canceled = yyjson_is_true(field(header, "cancelled")) ? 1 : 0;
      if (call.kind == GuestCall::process_start) {
        yyjson_val *sid = field(header, "sid");
        if (yyjson_is_uint(sid) && yyjson_get_uint(sid) > 0) {
          const uint64_t process_sid = yyjson_get_uint(sid);
          if (streams.emplace(process_sid, Stream{MNDW_STREAM_PROCESS, call.tag}).second) {
            event.pub.sid = process_sid;
          } else {
            static const char *const reason = "process.start ok reused a held sid";
            event.pub.sid = 0;
            event.pub.code = MNDW_E_INTERNAL;
            event.message = reason;
            dropped++;
            last_drop = reason;
          }
        } else {
          static const char *const reason = "process.start ok without a positive sid";
          event.pub.code = MNDW_E_INTERNAL;
          event.message = "process.start ok had no positive sid";
          dropped++;
          last_drop = reason;
        }
      } else if (call.kind == GuestCall::events_subscribe) {
        yyjson_val *sid = field(header, "sid");
        if (yyjson_is_uint(sid) && yyjson_get_uint(sid) > 0) {
          const uint64_t event_sid = yyjson_get_uint(sid);
          if (streams.emplace(event_sid, Stream{MNDW_STREAM_EVENTS, call.tag}).second) {
            event.pub.sid = event_sid;
          } else {
            static const char *const reason = "events.subscribe ok reused a held sid";
            event.pub.sid = 0;
            event.pub.code = MNDW_E_INTERNAL;
            event.message = reason;
            dropped++;
            last_drop = reason;
          }
        } else {
          static const char *const reason = "events.subscribe ok had no positive sid";
          event.pub.sid = 0;
          event.pub.code = MNDW_E_INTERNAL;
          event.message = reason;
          dropped++;
          last_drop = reason;
        }
      }
    } else {
      event.pub.code = error_code(field(header, "code"));
      event.message = std::move(message);
    }
    event.payload = std::move(payload);
    event.header = std::move(header);
    event.header_text = std::move(header_text);
    pending.erase(found);

    if (call.kind == GuestCall::timer_cancel) {
      const auto waiting = timer_cancels.find(call.timer_id);
      if (waiting != timer_cancels.end() && waiting->second == id) { timer_cancels.erase(waiting); }
    } else if (call.kind == GuestCall::timer_set && ok && timer_cancels.count(call.timer_id) == 0) {
      // Active from the ok of its set: the host fires nothing before it (PROTOCOL.md "Timers"). A one-shot id is free
      // on the host once it fires, so this set may cross the old timer's firing; a set of an id still active gets an
      // err and changes nothing. While a cancel of the id waits for its answer, the cancel wins.
      timers[call.timer_id] = Timer{call.repeating, call.tag};
    }
  }

  // A firing for no active timer is dropped: a timerId the core never set, a one-shot timer that fired, a timer whose
  // set has no ok yet or failed, or one the plugin has canceled (PROTOCOL.md "Host frames that end the connection").
  void fire(Doc header, std::string_view wire) {
    const auto found = timers.find(positive(header, "timerId", "a timer without a positive timerId"));
    if (found == timers.end()) { return; }
    std::string header_text(wire);
    Event &event = push(MNDW_EV_TIMER);
    event.pub.id = found->first;
    event.pub.tag = found->second.tag;
    event.pub.at_ms = optional_int(header, "atMs", 0);
    event.header = std::move(header);
    event.header_text = std::move(header_text);
    if (!found->second.repeating) { timers.erase(found); }
  }

  void serving_state() const {
    if (ended) { throw Fail{MNDW_E_CLOSED, "host connection closed"}; }
    if (!ready_sent) { throw Fail{MNDW_E_STATE, "not valid before mndw_core_ready"}; }
  }

  // The host call an answer is for, after the state check. False: the host canceled the call and the answer is
  // dropped; `call` is filled in either way.
  bool open_call(uint64_t id, Answer kind, HostCall &call) {
    serving_state();
    bool open = true;
    if (const auto found = serving.find(id); found != serving.end()) {
      call = found->second;
    } else if (const uint64_t *sid = canceled.find(id)) {
      call = HostCall{*sid != 0, *sid};
      open = false;
    } else if (id == 0 || id > highest_host_id) {
      throw Fail{MNDW_E_STATE, "the host never used this call id"};
    } else {
      throw Fail{MNDW_E_STATE, "the host call is answered already"};
    }
    if (kind == Answer::http && call.websocket) { throw Fail{MNDW_E_ARGUMENT, "the call is a ws.open"}; }
    if (kind == Answer::websocket && !call.websocket) { throw Fail{MNDW_E_ARGUMENT, "the call is an http.request"}; }
    return open;
  }

  // The value at a JSON pointer in the current event's header; null when it is absent or the event has no header.
  yyjson_val *lookup(const char *pointer) const {
    const std::string_view path(pointer);
    if (!valid_pointer(path)) { throw Fail{MNDW_E_ARGUMENT, "invalid JSON pointer"}; }
    return current.header ? yyjson_doc_ptr_getn(current.header.get(), path.data(), path.size()) : nullptr;
  }

  // Queues a call after the state check. `header` is the whole frame header, its `id` next_call_id, which is taken
  // only once the frame is queued. Returns the call's id.
  uint64_t call(const Header &header, uint64_t tag, std::string_view payload = {}, GuestCall kind = {}) {
    serving_state();
    const uint64_t id = next_call_id;
    kind.tag = tag;
    std::string wire = encode(header, payload);
    pending.emplace(id, kind);
    try {
      control.push_back({std::move(wire), id});
    } catch (...) {
      pending.erase(id);
      throw;
    }
    queued += control.back().wire.size();
    next_call_id++;
    return id;
  }

  void end() {
    if (ended) { return; }
    ended = true;
    for (const auto &waiting : serving) {
      push(MNDW_EV_CANCELED).pub.id = waiting.first;
    }
    serving.clear();
    for (const auto &waiting : pending) {
      Event &event = push(MNDW_EV_CALL_RESULT);
      event.pub.id = waiting.first;
      event.pub.tag = waiting.second.tag;
      if (waiting.second.kind == GuestCall::events_publish && waiting.second.written) {
        event.pub.code = MNDW_E_TIMEOUT;
        event.message = "connection ended before the notice answer";
      } else {
        event.pub.code = MNDW_E_CLOSED;
      }
    }
    pending.clear();
    for (const auto &held : streams) {
      Event &event = push(MNDW_EV_STREAM_CLOSED);
      event.pub.code = MNDW_E_CLOSED;
      event.pub.sid = held.first;
      event.pub.tag = held.second.tag;
      event.pub.stream_kind = held.second.kind;
      if (held.second.kind == MNDW_STREAM_WEBSOCKET) { event.pub.close_code = 1006; }
    }
    streams.clear();
    push(MNDW_EV_END);
  }
};

namespace {
// Copies a text that will not outlive the exception into the handle; a refused copy makes `status` MNDW_E_MEMORY.
mndw_status keep_error(mndw_core &core, const char *text, mndw_status status) noexcept {
  try {
    core.error_text = text;
    core.error = core.error_text.c_str();
    return status;
  } catch (...) {
    core.error = "";
    return MNDW_E_MEMORY;
  }
}

template <class Body>
mndw_status guarded(const mndw_core *handle, Body &&body) noexcept {
  if (handle == nullptr) { return MNDW_E_ARGUMENT; }
  auto *core = const_cast<mndw_core *>(handle);
  if (core->dead != MNDW_OK) { return core->dead; }

  mndw_status status = MNDW_E_FAILED;
  try {
    body(*core);
    return MNDW_OK;
  } catch (const Fail &failure) {
    status = failure.status;
    if (failure.fixed != nullptr) {
      core->error = failure.fixed;
    } else {
      status = keep_error(*core, failure.text.c_str(), status);
    }
  } catch (const std::bad_alloc &) {
    status = MNDW_E_MEMORY;
    core->error = "";
  } catch (const std::exception &failure) { status = keep_error(*core, failure.what(), MNDW_E_FAILED); } catch (...) {
    status = MNDW_E_FAILED;
    core->error = "";
  }

  if (status >= MNDW_E_PROTOCOL) { core->dead = status; }
  return status;
}

void require(bool condition, const char *message) {
  if (!condition) { throw Fail{MNDW_E_ARGUMENT, message}; }
}

// Every call export: `*call_id` is 0 unless the call is queued. `body` returns the call's id.
template <class Body>
mndw_status guarded_call(mndw_core *core, uint64_t *call_id, Body &&body) noexcept {
  if (call_id != nullptr) { *call_id = 0; }
  return guarded(core, [&](mndw_core &self) {
    require(call_id != nullptr, "null call_id");
    *call_id = body(self);
  });
}

std::string_view call_payload(const void *bytes, size_t len) {
  const std::string_view payload = view(bytes, len);
  if (payload.size() > max_call_payload) { throw Fail{MNDW_E_LIMIT, "call payload above 1 MiB"}; }
  return payload;
}

// The header of process.start (`start`) or process.capture with call id `id`: `path`, `args` and `scope` always, the
// rest only when set, every key in sorted order.
void process_header(Header &header, uint64_t id, const mndw_process *spec, bool start) {
  static const char *const modes[] = {"lines", "bytes", "discard"};
  require(spec != nullptr, "null process");
  require(spec->path.len > 0, "no process path");
  // The host reads timeoutMs as a signed 64-bit number.
  require(spec->timeout_ms <= uint64_t(INT64_MAX), "timeout_ms above INT64_MAX");
  require(!start || spec->stdout_mode <= MNDW_STDOUT_DISCARD, "unknown stdout mode");
  header.strs("args", spec->args, spec->arg_count);
  if (spec->env_count > 0) { header.strs("env", spec->env, spec->env_count); }
  header.uint("id", id);
  if (start && spec->max_line_bytes > 0) { header.uint("maxLineBytes", spec->max_line_bytes); }
  if (!start && spec->max_stderr_bytes > 0) { header.uint("maxStderrBytes", spec->max_stderr_bytes); }
  if (!start && spec->max_stdout_bytes > 0) { header.uint("maxStdoutBytes", spec->max_stdout_bytes); }
  header.str("op", start ? "process.start" : "process.capture")
      .str("path", view(spec->path.ptr, spec->path.len))
      .scope(spec->scope, spec->scope_id);
  if (start) { header.str("stdout", modes[spec->stdout_mode]); }
  header.str("t", "call");
  if (spec->timeout_ms > 0) { header.uint("timeoutMs", spec->timeout_ms); }
  if (start && spec->window > 0) { header.uint("window", spec->window); }
}
}  // namespace

extern "C" {

mndw_status mndw_core_create(uint32_t abi, mndw_core **out) {
  if (out == nullptr) { return MNDW_E_ARGUMENT; }
  *out = nullptr;
  if (abi != MNDW_CORE_ABI) { return MNDW_E_ABI; }
  try {
    *out = new (std::nothrow) mndw_core;
    return *out != nullptr ? MNDW_OK : MNDW_E_MEMORY;
  } catch (...) { return MNDW_E_MEMORY; }
}

void mndw_core_destroy(mndw_core *core) { delete core; }

const char *mndw_status_name(mndw_status status) {
  if (status == MNDW_OK) { return "ok"; }
  if (status >= MNDW_E_BAD_REQUEST && status <= MNDW_E_INTERNAL) { return code_names[status]; }
  switch (status) {
    case MNDW_E_ARGUMENT: return "argument";
    case MNDW_E_STATE: return "state";
    case MNDW_E_ABI: return "abi";
    case MNDW_E_PROTOCOL: return "protocol";
    case MNDW_E_MEMORY: return "memory";
    case MNDW_E_FAILED: return "failed";
    default: return "unknown";
  }
}

const char *mndw_core_error_text(const mndw_core *core) { return core != nullptr ? core->error : ""; }

mndw_status mndw_core_received(mndw_core *core, const void *bytes, size_t len) {
  return guarded(core, [&](mndw_core &self) {
    const std::string_view input = view(bytes, len);
    if (self.ended) { throw Fail{MNDW_E_CLOSED, "host connection closed"}; }
    self.feed(input);
  });
}

mndw_status mndw_core_end(mndw_core *core) {
  return guarded(core, [&](mndw_core &self) { self.end(); });
}

mndw_status mndw_core_pending_output(mndw_core *core, const void **bytes, size_t *len) {
  return guarded(core, [&](mndw_core &self) {
    require(bytes != nullptr && len != nullptr, "null output pointer");
    if (self.sent == self.writing.size()) {
      self.writing.clear();
      self.writing_call_id = 0;
      self.sent = 0;
      if (!self.control.empty()) {
        self.writing = std::move(self.control.front().wire);
        self.writing_call_id = self.control.front().call_id;
        self.control.pop_front();
      } else {
        while (!self.stream_turns.empty()) {
          const uint64_t sid = self.stream_turns.front();
          self.stream_turns.pop_front();
          const auto lane = self.stream_output.find(sid);
          if (lane == self.stream_output.end() || lane->second.empty()) { continue; }
          self.writing = std::move(lane->second.front());
          lane->second.pop_front();
          if (lane->second.empty()) {
            self.stream_output.erase(lane);
          } else {
            self.stream_turns.push_back(sid);
          }
          break;
        }
      }
    }
    *bytes = self.writing.empty() ? nullptr : self.writing.data() + self.sent;
    *len = self.writing.size() - self.sent;
  });
}

mndw_status mndw_core_written(mndw_core *core, size_t len) {
  return guarded(core, [&](mndw_core &self) {
    require(len <= self.writing.size() - self.sent, "more written than was pending");
    self.sent += len;
    self.queued -= len;
    if (self.sent == self.writing.size() && self.writing_call_id != 0) {
      const auto call = self.pending.find(self.writing_call_id);
      if (call != self.pending.end() && call->second.kind == GuestCall::events_publish) { call->second.written = true; }
    }
  });
}

mndw_status mndw_core_output_queued(mndw_core *core, size_t *bytes) {
  return guarded(core, [&](mndw_core &self) {
    require(bytes != nullptr, "null output pointer");
    *bytes = self.queued;
  });
}

mndw_status mndw_core_next_event(mndw_core *core, mndw_event *out) {
  return guarded(core, [&](mndw_core &self) { self.next_event(out, false); });
}

mndw_status mndw_core_next_event_deferred(mndw_core *core, mndw_event *out) {
  return guarded(core, [&](mndw_core &self) { self.next_event(out, true); });
}

mndw_status mndw_core_stream_consumed(mndw_core *core, uint64_t sid) {
  return guarded(core, [&](mndw_core &self) { self.stream_consumed(sid); });
}

// Not guarded: it also reads a handle with a final code, when a plugin writes its last log line. It cannot fail.
mndw_status mndw_core_dropped(mndw_core *core, uint64_t *count, mndw_str *last) {
  if (count != nullptr) { *count = core != nullptr ? core->dropped : 0; }
  if (last != nullptr) {
    *last = core != nullptr ? mndw_str{core->last_drop, std::strlen(core->last_drop)} : mndw_str{"", 0};
  }
  return core != nullptr ? MNDW_OK : MNDW_E_ARGUMENT;
}

mndw_status mndw_core_event_int(mndw_core *core, const char *pointer, int64_t *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    yyjson_val *value = self.lookup(pointer);
    if (!yyjson_is_int(value)) { throw Fail{MNDW_E_NOT_FOUND, "no integer at the pointer"}; }
    if (yyjson_is_uint(value) && yyjson_get_uint(value) > uint64_t(INT64_MAX)) {
      throw Fail{MNDW_E_NOT_FOUND, "integer at the pointer is out of range"};
    }
    *out = yyjson_get_sint(value);
  });
}

mndw_status mndw_core_event_str(mndw_core *core, const char *pointer, mndw_str *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    yyjson_val *value = self.lookup(pointer);
    if (!yyjson_is_str(value)) { throw Fail{MNDW_E_NOT_FOUND, "no string at the pointer"}; }
    // Strings in a document yyjson read are NUL-terminated and live with the event.
    *out = {yyjson_get_str(value), yyjson_get_len(value)};
  });
}

mndw_status mndw_core_event_count(mndw_core *core, const char *pointer, size_t *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    yyjson_val *value = self.lookup(pointer);
    if (!yyjson_is_arr(value) && !yyjson_is_obj(value)) {
      throw Fail{MNDW_E_NOT_FOUND, "no array or object at the pointer"};
    }
    *out = yyjson_get_len(value);
  });
}

mndw_status mndw_core_event_key(mndw_core *core, const char *pointer, size_t index, mndw_str *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    yyjson_val *object = self.lookup(pointer);
    if (!yyjson_is_obj(object) || index >= yyjson_get_len(object)) {
      throw Fail{MNDW_E_NOT_FOUND, "no object member at the index"};
    }
    yyjson_obj_iter members = yyjson_obj_iter_with(object);
    yyjson_val *key = yyjson_obj_iter_next(&members);
    for (size_t at = 0; at < index; at++) {
      key = yyjson_obj_iter_next(&members);
    }
    // A name, like any string yyjson read, is unescaped, NUL-terminated and lives with the event.
    *out = {yyjson_get_str(key), yyjson_get_len(key)};
  });
}

mndw_status mndw_core_event_type(mndw_core *core, const char *pointer, uint32_t *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    yyjson_val *value = self.lookup(pointer);
    if (value == nullptr) { throw Fail{MNDW_E_NOT_FOUND, "no value at the pointer"}; }
    *out = json_type(value);
  });
}

mndw_status mndw_core_ready(mndw_core *core) {
  return guarded(core, [&](mndw_core &self) {
    if (self.ended) { throw Fail{MNDW_E_CLOSED, "host connection closed"}; }
    if (!self.greeted) { throw Fail{MNDW_E_STATE, "no hello yet"}; }
    if (self.ready_sent) { throw Fail{MNDW_E_STATE, "ready was sent already"}; }
    self.send_control(Header().uint("proto", MNDW_CORE_PROTO).str("t", "ready"));
    self.ready_sent = true;
  });
}

mndw_status mndw_core_http_respond(mndw_core *core, uint64_t id, uint32_t status, const mndw_header *headers,
                                   size_t header_count, const void *body, size_t body_len) {
  return guarded(core, [&](mndw_core &self) {
    require(headers != nullptr || header_count == 0, "null headers with a count");
    for (size_t at = 0; at < header_count; at++) {
      (void)view(headers[at].name.ptr, headers[at].name.len);
      (void)view(headers[at].value.ptr, headers[at].value.len);
    }
    require(status >= 100 && status <= 999, "HTTP status must be 100 to 999");
    const std::string_view payload = view(body, body_len);
    if (payload.size() > max_call_payload) { throw Fail{MNDW_E_LIMIT, "HTTP answer above 1 MiB"}; }
    HostCall call;
    if (!self.open_call(id, Answer::http, call)) {
      self.canceled.take(id);
      return;
    }
    Header header;
    if (header_count > 0) { header.headers(headers, header_count); }
    self.send_control(header.uint("id", id).uint("status", status).str("t", "ok"), payload);
    self.serving.erase(id);
  });
}

mndw_status mndw_core_ws_accept(mndw_core *core, uint64_t id, uint32_t window, uint64_t tag) {
  return guarded(core, [&](mndw_core &self) {
    require(window <= max_payload, "window above 4 MiB");
    HostCall call;
    if (!self.open_call(id, Answer::websocket, call)) {
      self.canceled.take(id);
      self.canceled_websockets.take(call.sid);
      uint32_t close_code = 1006;
      if (const uint64_t *closed_code = self.ended_by_host.find(call.sid)) {
        close_code = static_cast<uint32_t>(*closed_code);
      } else {
        self.remember_host_close(call.sid, close_code);
      }
      Event &closed = self.push(MNDW_EV_STREAM_CLOSED);
      closed.pub.code = MNDW_E_CANCELED;
      closed.pub.sid = call.sid;
      closed.pub.tag = tag;
      closed.pub.stream_kind = MNDW_STREAM_WEBSOCKET;
      closed.pub.close_code = close_code;
      return;
    }
    Header header;
    header.uint("id", id).str("t", "ok");
    if (window > 0) { header.uint("window", window); }
    self.send_control(header);
    self.streams.emplace(call.sid, Stream{MNDW_STREAM_WEBSOCKET, tag});
    self.serving.erase(id);
  });
}

mndw_status mndw_core_ws_refuse(mndw_core *core, uint64_t id, uint32_t http_status, const char *message,
                                size_t message_len) {
  return guarded(core, [&](mndw_core &self) {
    require(refusal_status(http_status), "not a status a refused ws.open can have");
    const std::string_view text = view(message, message_len);
    HostCall call;
    if (!self.open_call(id, Answer::websocket, call)) {
      self.canceled.take(id);
      self.canceled_websockets.take(call.sid);
      if (self.ended_by_host.find(call.sid) == nullptr) { self.remember_host_close(call.sid, 1006); }
      return;
    }
    // The host reads only the status and the message of a refused ws.open; `code` is there because every err has one.
    Header header;
    header.str("code", "not_permitted").uint("id", id).str("message", text);
    if (http_status > 0) { header.uint("status", http_status); }
    self.send_control(header.str("t", "err"));
    self.serving.erase(id);
  });
}

mndw_status mndw_core_ws_send(mndw_core *core, uint64_t sid, uint32_t data_kind, const void *bytes, size_t len) {
  return guarded(core, [&](mndw_core &self) {
    const std::string_view payload = view(bytes, len);
    require(data_kind == MNDW_DATA_TEXT || data_kind == MNDW_DATA_BINARY, "unknown WebSocket data kind");
    if (payload.size() > max_payload) { throw Fail{MNDW_E_LIMIT, "WebSocket message above 4 MiB"}; }
    self.serving_state();
    const auto found = self.streams.find(sid);
    if (found == self.streams.end()) {
      if (self.closed_by_plugin.find(sid) != nullptr) { throw Fail{MNDW_E_STATE, "the WebSocket stream is closed"}; }
      if (self.ended_by_host.find(sid) != nullptr || self.canceled_websockets.find(sid) != nullptr) {
        if (self.closed_processes.find(sid) != nullptr) { throw Fail{MNDW_E_ARGUMENT, "a process stream"}; }
        return;
      }
      throw Fail{MNDW_E_STATE, "the WebSocket stream is not open"};
    }
    if (found->second.kind != MNDW_STREAM_WEBSOCKET) { throw Fail{MNDW_E_ARGUMENT, "a process stream"}; }
    Header header;
    header.str("kind", data_kind == MNDW_DATA_TEXT ? "text" : "binary").uint("sid", sid).str("t", "data");
    self.send_stream(sid, header, payload);
  });
}

mndw_status mndw_core_ws_close(mndw_core *core, uint64_t sid, uint32_t close_code, const char *reason,
                               size_t reason_len) {
  return guarded(core, [&](mndw_core &self) {
    require(websocket_close_code(close_code), "close code is not allowed by PROTOCOL.md");
    const std::string_view text = view(reason, reason_len);
    if (text.size() > 123) { throw Fail{MNDW_E_LIMIT, "WebSocket close reason above 123 bytes"}; }
    require(valid_utf8(text), "WebSocket close reason is not UTF-8");
    self.serving_state();
    const auto found = self.streams.find(sid);
    if (found == self.streams.end()) {
      if (self.closed_by_plugin.find(sid) != nullptr) { throw Fail{MNDW_E_STATE, "the WebSocket stream is closed"}; }
      if (self.ended_by_host.find(sid) != nullptr || self.canceled_websockets.find(sid) != nullptr) {
        if (self.closed_processes.find(sid) != nullptr) { throw Fail{MNDW_E_ARGUMENT, "a process stream"}; }
        self.discard_stream_events(sid);
        self.deferred_stream_data.erase(sid);
        return;
      }
      throw Fail{MNDW_E_STATE, "the WebSocket stream is not open"};
    }
    if (found->second.kind != MNDW_STREAM_WEBSOCKET) { throw Fail{MNDW_E_ARGUMENT, "a process stream"}; }
    Header header;
    header.uint("code", close_code);
    if (!text.empty()) { header.str("reason", text); }
    header.uint("sid", sid).str("t", "close");
    self.send_stream(sid, header);
    self.closed_by_plugin.add(sid, 0);
    self.discard_stream_events(sid);
    self.deferred_stream_data.erase(sid);
    self.streams.erase(found);
  });
}

mndw_status mndw_core_cancel(mndw_core *core, uint64_t call_id) {
  return guarded(core, [&](mndw_core &self) {
    self.serving_state();
    const auto found = self.pending.find(call_id);
    if (found == self.pending.end()) {
      if (call_id == 0 || call_id >= self.next_call_id) { throw Fail{MNDW_E_STATE, "the core never gave this id"}; }
      return;  // the call has its result
    }
    if (found->second.cancel_sent) { return; }
    self.send_control(Header().uint("id", call_id).str("t", "cancel"));
    found->second.cancel_sent = true;
  });
}

mndw_status mndw_core_storage_get(mndw_core *core, const char *name, size_t name_len, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id).str("name", view(name, name_len)).str("op", "storage.get").str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_storage_put(mndw_core *core, const char *name, size_t name_len, const void *document,
                                  size_t document_len, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id).str("name", view(name, name_len)).str("op", "storage.put").str("t", "call");
    return self.call(header, tag, call_payload(document, document_len));
  });
}

mndw_status mndw_core_storage_remove(mndw_core *core, const char *name, size_t name_len, uint64_t tag,
                                     uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id).str("name", view(name, name_len)).str("op", "storage.remove").str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_storage_list(mndw_core *core, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id).str("op", "storage.list").str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_history_write_samples(mndw_core *core, const char *series, size_t series_len,
                                            const char *samples_json, size_t samples_len, uint64_t tag,
                                            uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id)
        .str("op", "history.samples")
        .str("series", view(series, series_len))
        .str("t", "call");
    return self.call(header, tag, call_payload(samples_json, samples_len));
  });
}

mndw_status mndw_core_history_write_event(mndw_core *core, const char *series, size_t series_len,
                                          const char *event_json, size_t event_len, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id)
        .str("op", "history.event")
        .str("series", view(series, series_len))
        .str("t", "call");
    return self.call(header, tag, call_payload(event_json, event_len));
  });
}

mndw_status mndw_core_history_query(mndw_core *core, const char *series, size_t series_len, const char *query,
                                    size_t query_len, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id)
        .str("op", "history.query")
        .str("series", view(series, series_len))
        .str("t", "call");
    return self.call(header, tag, call_payload(query, query_len));
  });
}

mndw_status mndw_core_history_events(mndw_core *core, const char *series, size_t series_len, const char *events_query,
                                     size_t query_len, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id)
        .str("op", "history.events")
        .str("series", view(series, series_len))
        .str("t", "call");
    return self.call(header, tag, call_payload(events_query, query_len));
  });
}

mndw_status mndw_core_history_status(mndw_core *core, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id).str("op", "history.status").str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_events_subscribe(mndw_core *core, const mndw_str *topics, size_t topic_count, const char *after,
                                       size_t after_len, uint32_t window, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    require(window <= max_payload, "events window above 4 MiB");
    Header header;
    if (after != nullptr || after_len > 0) { header.str("after", view(after, after_len)); }
    header.uint("id", self.next_call_id)
        .str("op", "events.subscribe")
        .str("t", "call")
        .strs("topics", topics, topic_count);
    if (window > 0) { header.uint("window", window); }
    return self.call(header, tag, {}, GuestCall{GuestCall::events_subscribe});
  });
}

mndw_status mndw_core_events_unsubscribe(mndw_core *core, uint64_t sid, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    if (sid == 0) { throw Fail{MNDW_E_ARGUMENT, "events stream id must be positive"}; }
    self.serving_state();
    const auto found = self.streams.find(sid);
    if (found == self.streams.end()) { throw Fail{MNDW_E_STATE, "events stream is not open"}; }
    if (found->second.kind != MNDW_STREAM_EVENTS) { throw Fail{MNDW_E_ARGUMENT, "stream is not an events stream"}; }
    if (found->second.unsubscribing) { throw Fail{MNDW_E_STATE, "events unsubscribe is already pending"}; }
    const uint64_t id = self.call(
        Header().uint("id", self.next_call_id).str("op", "events.unsubscribe").uint("sid", sid).str("t", "call"), tag);
    found->second.unsubscribing = true;
    return id;
  });
}

mndw_status mndw_core_events_publish(mndw_core *core, const char *key, size_t key_len, const char *level,
                                     size_t level_len, const char *text, size_t text_len, const mndw_translation *texts,
                                     size_t text_count, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    const std::string_view key_text = view(key, key_len);
    const std::string_view level_text = view(level, level_len);
    const std::string_view notice_text = view(text, text_len);
    Header header;
    header.uint("id", self.next_call_id)
        .str("key", key_text)
        .str("level", level_text)
        .str("op", "events.publish")
        .str("t", "call")
        .str("text", notice_text);
    if (text_count > 0) { header.translations("texts", texts, text_count); }
    return self.call(header, tag, {}, GuestCall{GuestCall::events_publish});
  });
}

mndw_status mndw_core_rci_targets(mndw_core *core, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id).str("op", "rci.targets").str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_rci_request(mndw_core *core, const char *target, size_t target_len, const char *method,
                                  size_t method_len, const char *path, size_t path_len, uint32_t timeout_ms,
                                  const char *body_json, size_t body_len, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    header.uint("id", self.next_call_id)
        .str("method", view(method, method_len))
        .str("op", "rci.request")
        .str("path", view(path, path_len))
        .str("t", "call")
        .str("target", view(target, target_len));
    if (timeout_ms > 0) { header.uint("timeoutMs", timeout_ms); }
    return self.call(header, tag, call_payload(body_json, body_len));
  });
}

mndw_status mndw_core_process_start(mndw_core *core, const mndw_process *spec, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    process_header(header, self.next_call_id, spec, true);
    return self.call(header, tag, {}, GuestCall{GuestCall::process_start});
  });
}

mndw_status mndw_core_process_capture(mndw_core *core, const mndw_process *spec, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    process_header(header, self.next_call_id, spec, false);
    return self.call(header, tag);
  });
}

mndw_status mndw_core_process_stop(mndw_core *core, uint64_t sid, int32_t grace_ms, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    Header header;
    if (grace_ms >= 0) { header.sint("graceMs", grace_ms); }
    header.uint("id", self.next_call_id).str("op", "process.stop").uint("sid", sid).str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_process_signal(mndw_core *core, uint64_t sid, uint32_t signal, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    require(signal == MNDW_SIGNAL_TERM || signal == MNDW_SIGNAL_KILL, "unknown signal");
    Header header;
    header.uint("id", self.next_call_id)
        .str("name", signal == MNDW_SIGNAL_TERM ? "TERM" : "KILL")
        .str("op", "process.signal")
        .uint("sid", sid)
        .str("t", "call");
    return self.call(header, tag);
  });
}

mndw_status mndw_core_timer_set(mndw_core *core, uint64_t timer_id, uint64_t after_ms, uint64_t every_ms, uint64_t tag,
                                uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    require(timer_id > 0, "timer id 0");
    Header header;
    header.uint("afterMs", after_ms)
        .uint("everyMs", every_ms)
        .uint("id", self.next_call_id)
        .str("op", "timer.set")
        .str("t", "call")
        .uint("timerId", timer_id);
    self.serving_state();
    if (self.timer_cancels.count(timer_id) != 0) { throw Fail{MNDW_E_STATE, "the timer's cancel awaits its answer"}; }
    return self.call(header, tag, {}, GuestCall{GuestCall::timer_set, timer_id, false, every_ms > 0});
  });
}

mndw_status mndw_core_timer_cancel(mndw_core *core, uint64_t timer_id, uint64_t tag, uint64_t *call_id) {
  return guarded_call(core, call_id, [&](mndw_core &self) {
    require(timer_id > 0, "timer id 0");
    Header header;
    header.uint("id", self.next_call_id).str("op", "timer.cancel").str("t", "call").uint("timerId", timer_id);
    const uint64_t id = self.call(header, tag, {}, GuestCall{GuestCall::timer_cancel, timer_id});
    // A firing that crosses the cancel is for the canceled timer (PROTOCOL.md "Timers"): those in the queue go now,
    // later ones find no active timer.
    self.timers.erase(timer_id);
    self.timer_cancels[timer_id] = id;
    self.events.erase(
        std::remove_if(self.events.begin(), self.events.end(),
                       [&](const Event &event) { return event.pub.kind == MNDW_EV_TIMER && event.pub.id == timer_id; }),
        self.events.end());
    return id;
  });
}

}  // extern "C"
