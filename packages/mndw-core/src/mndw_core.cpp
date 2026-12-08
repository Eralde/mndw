// Guest-side host-protocol core. One thread, no I/O, no callbacks; every exported call catches exceptions.
#include "mndw_core.h"

#include <algorithm>
#include <cstring>
#include <deque>
#include <memory>
#include <new>
#include <string>
#include <string_view>

#include <yyjson.h>

namespace {
constexpr size_t max_header = 16 * 1024;
constexpr size_t max_payload = 4 * 1024 * 1024;
constexpr size_t max_body = max_header + 1 + max_payload;
constexpr size_t max_call_payload = 1024 * 1024;

const char *const code_names[] = {"",           "bad_request", "unsupported",        "not_permitted", "not_found",
                                  "permission", "limit",       "output_limit",       "timeout",       "canceled",
                                  "closed",     "busy",        "target_unreachable", "internal"};

struct Fail {
  mndw_status status;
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
  // Without YYJSON_READ_INSITU the reader does not write to the text.
  Doc doc(yyjson_read_opts(const_cast<char *>(text.data()), text.size(), YYJSON_READ_NOFLAG, &allocator, &err));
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
  std::string error;

  std::deque<Event> events;
  Event current;

  std::deque<std::string> control;
  std::string writing;
  size_t sent = 0;
  size_t queued = 0;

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
    (void)payload;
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
      if (text(header, "op") == "ping") {
        send_control(Header().uint("id", id).str("t", "ok"));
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
      (void)positive(header, "id");
      return;
    }
    if (type_name == "credit") { throw Fail{MNDW_E_PROTOCOL, "unexpected host message type: credit"}; }
    if (type_name == "hello") { throw Fail{MNDW_E_PROTOCOL, "second hello"}; }
    throw Fail{MNDW_E_PROTOCOL, "unknown or unexpected message type: " + std::string(type_name)};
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
    try {
      core->error = failure.text;
    } catch (...) { status = MNDW_E_MEMORY; }
  } catch (const std::bad_alloc &) {
    status = MNDW_E_MEMORY;
    core->error.clear();
  } catch (const std::exception &failure) {
    status = MNDW_E_FAILED;
    try {
      core->error = failure.what();
    } catch (...) { status = MNDW_E_MEMORY; }
  } catch (...) {
    status = MNDW_E_FAILED;
    core->error.clear();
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

const char *mndw_core_error_text(const mndw_core *core) { return core != nullptr ? core->error.c_str() : ""; }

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

mndw_status mndw_core_ready(mndw_core *core) {
  return guarded(core, [&](mndw_core &self) {
    if (self.ended) { throw Fail{MNDW_E_CLOSED, "host connection closed"}; }
    if (!self.greeted) { throw Fail{MNDW_E_STATE, "no hello yet"}; }
    if (self.ready_sent) { throw Fail{MNDW_E_STATE, "ready was sent already"}; }
    self.send_control(Header().uint("proto", MNDW_CORE_PROTO).str("t", "ready"));
    self.ready_sent = true;
  });
}

}  // extern "C"
