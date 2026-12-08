// Guest-side host-protocol core. One thread, no I/O, no callbacks; every exported call catches exceptions.
#include "mndw_core.h"

#include <algorithm>
#include <deque>
#include <new>
#include <optional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

namespace {
using json = nlohmann::json;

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

struct Event {
  mndw_event pub{};
  json header;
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

uint64_t positive(const json &header, const char *key) {
  auto found = header.find(key);
  if (found == header.end() || !found->is_number_unsigned() || found->get<uint64_t>() == 0) {
    throw Fail{MNDW_E_PROTOCOL, std::string("frame has no positive ") + key};
  }
  return found->get<uint64_t>();
}

std::string text(const json &header, const char *key) {
  auto found = header.find(key);
  if (found == header.end() || !found->is_string()) {
    throw Fail{MNDW_E_PROTOCOL, std::string("frame has no string ") + key};
  }
  return found->get<std::string>();
}

int64_t number(const json &header, const char *key, int64_t fallback) {
  auto found = header.find(key);
  if (found == header.end()) { return fallback; }
  if (!found->is_number_integer()) { throw Fail{MNDW_E_PROTOCOL, std::string("frame has no integer ") + key}; }
  if (found->is_number_unsigned() && found->get<uint64_t>() > uint64_t(INT64_MAX)) {
    throw Fail{MNDW_E_PROTOCOL, std::string("frame integer out of range: ") + key};
  }
  return found->get<int64_t>();
}
}  // namespace

struct mndw_core {
  std::string input;
  std::optional<json> partial_header;
  size_t header_end = 0;
  size_t skip_payload = 0;
  bool greeted = false;
  bool ready_sent = false;
  bool ended = false;
  mndw_status dead = MNDW_OK;
  std::string error;

  std::deque<Event> events;
  Event current;
  std::deque<std::string> lookups;

  std::deque<std::string> control;
  std::string writing;
  size_t sent = 0;
  size_t queued = 0;

  static std::string encode(const json &header, std::string_view payload = {}) {
    std::string encoded_header = header.dump();
    if (encoded_header.size() > max_header) { throw Fail{MNDW_E_LIMIT, "frame header above 16 KiB"}; }
    const size_t body = encoded_header.size() + 1 + payload.size();
    std::string wire{char(body >> 24), char(body >> 16), char(body >> 8), char(body)};
    wire.reserve(4 + body);
    wire.append(encoded_header).push_back('\n');
    wire.append(payload);
    return wire;
  }

  void send_control(const json &header, std::string_view payload = {}) {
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

        json header = json::parse(seen.begin(), seen.begin() + separator, nullptr, false);
        if (!header.is_object() || !header.contains("t") || !header["t"].is_string() ||
            header["t"].get_ref<const std::string &>().empty()) {
          throw Fail{MNDW_E_PROTOCOL, "frame header is not an object with a type"};
        }
        partial_header = std::move(header);
        header_end = separator;

        const size_t payload = body - separator - 1;
        const std::string &type = (*partial_header)["t"].get_ref<const std::string &>();
        if (type == "call" && payload > max_call_payload) {
          const uint64_t id = positive(*partial_header, "id");
          send_control({{"code", "limit"}, {"id", id}, {"message", "call payload exceeds limit"}, {"t", "err"}});
          partial_header.reset();
          skip_payload = payload;
          at += 4 + separator + 1;
          continue;
        }
      }

      if (have - 4 < body) { break; }
      json header = std::move(*partial_header);
      partial_header.reset();
      const size_t payload_len = body - header_end - 1;
      std::string payload(input.data() + at + 4 + header_end + 1, payload_len);
      receive(std::move(header), std::move(payload));
      at += 4 + body;
    }
    input.erase(0, at);
  }

  void receive(json header, std::string payload) {
    (void)payload;
    const std::string type_name = header["t"].get<std::string>();
    if (!greeted) {
      if (type_name != "hello") { throw Fail{MNDW_E_PROTOCOL, "first host message is not hello"}; }
      auto proto = header.find("proto");
      const bool valid_proto = proto != header.end() && proto->is_number_integer() &&
                               (proto->is_number_unsigned() ? proto->get<uint64_t>() == MNDW_CORE_PROTO
                                                            : proto->get<int64_t>() == MNDW_CORE_PROTO);
      if (!valid_proto) { throw Fail{MNDW_E_PROTOCOL, "unsupported protocol version"}; }
      greeted = true;
      push(MNDW_EV_HELLO).header = std::move(header);
      return;
    }

    if (type_name == "call") {
      const uint64_t id = positive(header, "id");
      const std::string op = text(header, "op");
      if (op == "ping") {
        send_control({{"id", id}, {"t", "ok"}});
      } else {
        send_control({{"code", "unsupported"}, {"id", id}, {"message", "unsupported operation"}, {"t", "err"}});
      }
      return;
    }
    if (type_name == "shutdown") {
      Event &event = push(MNDW_EV_SHUTDOWN);
      event.pub.deadline_ms = number(header, "deadlineMs", 0);
      event.header = std::move(header);
      return;
    }
    if (type_name == "cancel") {
      (void)positive(header, "id");
      return;
    }
    if (type_name == "credit") { throw Fail{MNDW_E_PROTOCOL, "unexpected host message type: credit"}; }
    if (type_name == "hello") { throw Fail{MNDW_E_PROTOCOL, "second hello"}; }
    throw Fail{MNDW_E_PROTOCOL, "unknown or unexpected message type: " + type_name};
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
  } catch (const json::exception &failure) {
    status = MNDW_E_ARGUMENT;
    try {
      core->error = failure.what();
    } catch (...) { status = MNDW_E_MEMORY; }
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
    try {
      self.feed(input);
    } catch (const json::exception &failure) { throw Fail{MNDW_E_PROTOCOL, failure.what()}; }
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
    self.lookups.clear();
    if (self.events.empty()) {
      self.current = Event{};
      self.current.pub.exit_code = -1;
      self.expose_current();
      *out = self.current.pub;
      return;
    }

    Event &next = self.events.front();
    if (!next.header.is_null()) { next.header_text = next.header.dump(); }
    self.current = std::move(next);
    self.events.pop_front();
    self.expose_current();
    *out = self.current.pub;
  });
}

mndw_status mndw_core_event_int(mndw_core *core, const char *pointer, int64_t *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    const json::json_pointer path(pointer);
    if (!self.current.header.contains(path) || !self.current.header[path].is_number_integer()) {
      throw Fail{MNDW_E_NOT_FOUND, "no integer at the pointer"};
    }
    const json &value = self.current.header[path];
    if (value.is_number_unsigned() && value.get<uint64_t>() > uint64_t(INT64_MAX)) {
      throw Fail{MNDW_E_NOT_FOUND, "integer at the pointer is out of range"};
    }
    *out = value.get<int64_t>();
  });
}

mndw_status mndw_core_event_str(mndw_core *core, const char *pointer, mndw_str *out) {
  return guarded(core, [&](mndw_core &self) {
    require(pointer != nullptr && out != nullptr, "null argument");
    const json::json_pointer path(pointer);
    if (!self.current.header.contains(path) || !self.current.header[path].is_string()) {
      throw Fail{MNDW_E_NOT_FOUND, "no string at the pointer"};
    }
    self.lookups.push_back(self.current.header[path].get<std::string>());
    *out = borrowed(self.lookups.back());
  });
}

mndw_status mndw_core_ready(mndw_core *core) {
  return guarded(core, [&](mndw_core &self) {
    if (self.ended) { throw Fail{MNDW_E_CLOSED, "host connection closed"}; }
    if (!self.greeted) { throw Fail{MNDW_E_STATE, "no hello yet"}; }
    if (self.ready_sent) { throw Fail{MNDW_E_STATE, "ready was sent already"}; }
    self.send_control({{"proto", MNDW_CORE_PROTO}, {"t", "ready"}});
    self.ready_sent = true;
  });
}

}  // extern "C"
