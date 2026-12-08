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

// Null for text that is not one JSON object.
Doc parse_object(std::string_view text) {
  yyjson_read_err err{};
  // Without YYJSON_READ_INSITU the reader does not write to the text. An integer beyond 64 bits, or a real too large
  // for a double, stays its text (a raw value), so event_type can still tell an integer from a real.
  Doc doc(yyjson_read_opts(const_cast<char *>(text.data()), text.size(), YYJSON_READ_BIGNUM_AS_RAW, &allocator, &err));
  if (!doc && err.code == YYJSON_READ_ERROR_MEMORY_ALLOCATION) { throw std::bad_alloc(); }
  if (doc && !yyjson_is_obj(yyjson_doc_get_root(doc.get()))) { doc.reset(); }
  return doc;
}

yyjson_val *field(const Doc &doc, const char *key) { return yyjson_obj_get(yyjson_doc_get_root(doc.get()), key); }

std::string_view str_of(yyjson_val *value) { return {yyjson_get_str(value), yyjson_get_len(value)}; }

// One guest header. yyjson writes keys in the order they are added, and the host's transcripts have them sorted, so
// every caller adds them sorted. Keys and values are not copied: they must outlive the Header.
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
  std::string payload;
  std::string route;
  std::string method;
  std::string query;
  std::string protocol;
  std::string message;
};

mndw_str borrowed(const std::string &text) { return {text.c_str(), text.size()}; }

std::string_view view(const void *bytes, size_t len) {
  if (bytes == nullptr && len > 0) { throw Fail{MNDW_E_ARGUMENT, "null pointer with a length"}; }
  if (bytes == nullptr) { return {}; }
  return {static_cast<const char *>(bytes), len};
}

uint64_t positive(const Doc &header, const char *key) {
  yyjson_val *found = field(header, key);
  if (!yyjson_is_uint(found) || yyjson_get_uint(found) == 0) {
    throw Fail{MNDW_E_PROTOCOL, std::string("frame has no positive ") + key};
  }
  return yyjson_get_uint(found);
}

std::string_view text(const Doc &header, const char *key) {
  yyjson_val *found = field(header, key);
  if (!yyjson_is_str(found)) { throw Fail{MNDW_E_PROTOCOL, std::string("frame has no string ") + key}; }
  return str_of(found);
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

int64_t number(const Doc &header, const char *key, int64_t fallback) {
  yyjson_val *found = field(header, key);
  if (found == nullptr) { return fallback; }
  if (!yyjson_is_int(found)) { throw Fail{MNDW_E_PROTOCOL, std::string("frame has no integer ") + key}; }
  if (yyjson_is_uint(found) && yyjson_get_uint(found) > uint64_t(INT64_MAX)) {
    throw Fail{MNDW_E_PROTOCOL, std::string("frame integer out of range: ") + key};
  }
  return yyjson_get_sint(found);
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

enum class Answer { http, websocket, either };

// The statuses a refused ws.open may carry (PROTOCOL.md "Host calls"), and 0 for none.
bool refusal_status(uint32_t status) {
  static const uint32_t allowed[] = {0, 400, 401, 403, 404, 409, 429, 503};
  return std::find(std::begin(allowed), std::end(allowed), status) != std::end(allowed);
}
}  // namespace

struct mndw_core {
  std::string input;
  Doc partial_header;
  size_t header_end = 0;
  size_t skip_payload = 0;
  bool greeted = false;
  bool ready_sent = false;
  bool ended = false;
  mndw_status dead = MNDW_OK;
  const char *error = "";
  std::string error_text;  // the text `error` points at when it is not fixed

  std::deque<Event> events;
  Event current;

  std::deque<std::string> control;
  std::string writing;
  size_t sent = 0;
  size_t queued = 0;

  std::map<uint64_t, HostCall> serving;  // the host's calls waiting for the plugin's answer
  uint64_t highest_host_id = 0;          // above it: an id the host never used
  // Host calls the core answered `canceled` itself and the plugin has not answered yet; the note is a ws.open's sid.
  Recent canceled;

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
    control.push_back(encode(header, payload));
    queued += control.back().size();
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
  }

  void feed(std::string_view bytes) {
    input.append(bytes);
    size_t at = 0;
    for (;;) {
      const size_t have = input.size() - at;
      if (skip_payload > 0) {
        const size_t drop = std::min(skip_payload, have);
        skip_payload -= drop;
        at += drop;
        if (skip_payload > 0) { break; }
        continue;
      }
      if (have < 4) { break; }

      const auto *raw = reinterpret_cast<const unsigned char *>(input.data() + at);
      const size_t body = (size_t(raw[0]) << 24) | (size_t(raw[1]) << 16) | (size_t(raw[2]) << 8) | size_t(raw[3]);
      if (body < 3 || body > max_body) { throw Fail{MNDW_E_PROTOCOL, "frame length out of range"}; }

      if (!partial_header) {
        const size_t window = std::min({have - 4, body, max_header + 1});
        const std::string_view seen(input.data() + at + 4, window);
        const size_t separator = seen.find('\n');
        if (separator == std::string_view::npos) {
          if (window == std::min(body, max_header + 1)) { throw Fail{MNDW_E_PROTOCOL, "frame has no separator"}; }
          break;
        }

        Doc header = parse_object(seen.substr(0, separator));
        yyjson_val *type = header ? field(header, "t") : nullptr;
        if (!yyjson_is_str(type) || yyjson_get_len(type) == 0) {
          throw Fail{MNDW_E_PROTOCOL, "frame header is not an object with a type"};
        }

        const size_t payload = body - separator - 1;
        if (str_of(type) == "call" && payload > max_call_payload) {
          const uint64_t id = positive(header, "id");
          highest_host_id = std::max(highest_host_id, id);
          send_control(Header()
                           .str("code", "limit")
                           .uint("id", id)
                           .str("message", "call payload exceeds limit")
                           .str("t", "err"));
          skip_payload = payload;
          at += 4 + separator + 1;
          continue;
        }
        partial_header = std::move(header);
        header_end = separator;
      }

      if (have - 4 < body) { break; }
      Doc header = std::move(partial_header);
      const char *frame = input.data() + at + 4;
      std::string payload(frame + header_end + 1, body - header_end - 1);
      receive(std::move(header), std::string_view(frame, header_end), std::move(payload));
      at += 4 + body;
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
      const uint64_t id = positive(header, "id");
      highest_host_id = std::max(highest_host_id, id);
      const std::string_view op = text(header, "op");
      if (op == "ping") {
        send_control(Header().uint("id", id).str("t", "ok"));
      } else if (op == "http.request" || op == "ws.open") {
        host_call(id, op == "ws.open", std::move(header), wire, std::move(payload));
      } else {
        send_control(
            Header().str("code", "unsupported").uint("id", id).str("message", "unsupported operation").str("t", "err"));
      }
      return;
    }
    if (type_name == "shutdown") {
      const int64_t deadline_ms = number(header, "deadlineMs", 0);
      std::string header_text(wire);
      Event &event = push(MNDW_EV_SHUTDOWN);
      event.pub.deadline_ms = deadline_ms;
      event.header = std::move(header);
      event.header_text = std::move(header_text);
      return;
    }
    if (type_name == "cancel") {
      // A call answered or canceled already, or one the host never made, is ignored.
      const auto found = serving.find(positive(header, "id"));
      if (found == serving.end()) { return; }
      const uint64_t id = found->first;
      send_control(Header().str("code", "canceled").uint("id", id).str("message", "request canceled").str("t", "err"));
      push(MNDW_EV_CANCELED).pub.id = id;
      canceled.add(id, found->second.sid);
      serving.erase(found);
      return;
    }
    if (type_name == "credit") { throw Fail{MNDW_E_PROTOCOL, "unexpected host message type: credit"}; }
    if (type_name == "hello") { throw Fail{MNDW_E_PROTOCOL, "second hello"}; }
    throw Fail{MNDW_E_PROTOCOL, "unknown or unexpected message type: " + std::string(type_name)};
  }

  void host_call(uint64_t id, bool websocket, Doc header, std::string_view wire, std::string payload) {
    if (serving.count(id) != 0) { throw Fail{MNDW_E_PROTOCOL, "a host call id that is still pending"}; }
    const uint64_t sid = websocket ? positive(header, "sid") : 0;
    std::string route(text(header, "route"));
    std::string method(websocket ? std::string_view() : text(header, "method"));
    std::string query(text(header, "query"));
    std::string protocol(websocket ? text(header, "protocol") : std::string_view());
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
      throw Fail{MNDW_E_NOT_FOUND, "the host never used this call id"};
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

  void end() {
    if (ended) { return; }
    ended = true;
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
      self.sent = 0;
      if (!self.control.empty()) {
        self.writing = std::move(self.control.front());
        self.control.pop_front();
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
  });
}

mndw_status mndw_core_output_queued(mndw_core *core, size_t *bytes) {
  return guarded(core, [&](mndw_core &self) {
    require(bytes != nullptr, "null output pointer");
    *bytes = self.queued;
  });
}

mndw_status mndw_core_next_event(mndw_core *core, mndw_event *out) {
  return guarded(core, [&](mndw_core &self) {
    require(out != nullptr, "null event");
    if (self.events.empty()) {
      self.current = Event{};
      self.current.pub.exit_code = -1;
      self.expose_current();
      *out = self.current.pub;
      return;
    }

    self.current = std::move(self.events.front());
    self.events.pop_front();
    self.expose_current();
    *out = self.current.pub;
  });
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

mndw_status mndw_core_ws_accept(mndw_core *core, uint64_t id, uint32_t window) {
  return guarded(core, [&](mndw_core &self) {
    require(window <= max_payload, "window above 4 MiB");
    HostCall call;
    if (!self.open_call(id, Answer::websocket, call)) {
      self.canceled.take(id);
      return;
    }
    Header header;
    header.uint("id", id).str("t", "ok");
    if (window > 0) { header.uint("window", window); }
    self.send_control(header);
    self.serving.erase(id);
  });
}

mndw_status mndw_core_refuse(mndw_core *core, uint64_t id, mndw_status code, uint32_t http_status, const char *message,
                             size_t message_len) {
  return guarded(core, [&](mndw_core &self) {
    require(code >= MNDW_E_BAD_REQUEST && code <= MNDW_E_INTERNAL, "not one of the host's 13 error codes");
    require(refusal_status(http_status), "not a status a refused ws.open can have");
    const std::string_view text = view(message, message_len);
    HostCall call;
    const bool open = self.open_call(id, Answer::either, call);
    require(call.websocket || http_status == 0, "a refused http.request takes no status");
    if (!open) {
      self.canceled.take(id);
      return;
    }
    Header header;
    header.str("code", code_names[code]).uint("id", id).str("message", text);
    if (http_status > 0) { header.uint("status", http_status); }
    self.send_control(header.str("t", "err"));
    self.serving.erase(id);
  });
}

}  // extern "C"
