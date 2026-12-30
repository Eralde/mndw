#ifndef MNDW_HPP
#define MNDW_HPP

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <exception>
#include <initializer_list>
#include <memory>
#include <new>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

#include "mndw_core.h"

namespace mndw {

class Plugin;
class Request;
class Reply;
class Timer;
class Socket;
class Offer;
class Message;
class Closed;
class Process;
class Exit;
class EventsItem;
class EventsSubscription;
struct ProcessSpec;

struct Header {
  std::string_view name;
  std::string_view value;
};
using Headers = std::initializer_list<Header>;

enum class Code : int32_t {
  ok,
  bad_request,
  unsupported,
  not_permitted,
  not_found,
  permission,
  limit,
  output_limit,
  timeout,
  canceled,
  closed,
  busy,
  target_unreachable,
  internal
};

static_assert(static_cast<int32_t>(Code::ok) == MNDW_OK &&
                  static_cast<int32_t>(Code::bad_request) == MNDW_E_BAD_REQUEST &&
                  static_cast<int32_t>(Code::unsupported) == MNDW_E_UNSUPPORTED &&
                  static_cast<int32_t>(Code::not_permitted) == MNDW_E_NOT_PERMITTED &&
                  static_cast<int32_t>(Code::not_found) == MNDW_E_NOT_FOUND &&
                  static_cast<int32_t>(Code::permission) == MNDW_E_PERMISSION &&
                  static_cast<int32_t>(Code::limit) == MNDW_E_LIMIT &&
                  static_cast<int32_t>(Code::output_limit) == MNDW_E_OUTPUT_LIMIT &&
                  static_cast<int32_t>(Code::timeout) == MNDW_E_TIMEOUT &&
                  static_cast<int32_t>(Code::canceled) == MNDW_E_CANCELED &&
                  static_cast<int32_t>(Code::closed) == MNDW_E_CLOSED &&
                  static_cast<int32_t>(Code::busy) == MNDW_E_BUSY &&
                  static_cast<int32_t>(Code::target_unreachable) == MNDW_E_TARGET_UNREACHABLE &&
                  static_cast<int32_t>(Code::internal) == MNDW_E_INTERNAL,
              "mndw::Code values must match mndw_core.h");

class Status {
 public:
  explicit Status(mndw_status code = MNDW_OK) : code_(code) {}

  bool ok() const { return code_ == MNDW_OK; }
  mndw_status code() const { return code_; }
  const char *name() const { return mndw_status_name(code_); }

 private:
  mndw_status code_;
};

namespace detail {

template <class Signature>
class Callback;

template <class R, class... Args>
class Callback<R(Args...)> {
  struct Base {
    virtual ~Base() = default;
    virtual R invoke(Args... args) = 0;
  };

  template <class F>
  struct Holder final : Base {
    explicit Holder(F &&fn) : fn_(std::move(fn)) {}
    explicit Holder(const F &fn) : fn_(fn) {}

    R invoke(Args... args) override { return fn_(std::forward<Args>(args)...); }

    F fn_;
  };

 public:
  Callback() = default;
  Callback(const Callback &) = delete;
  Callback &operator=(const Callback &) = delete;
  Callback(Callback &&other) noexcept : target_(other.target_) { other.target_ = nullptr; }
  Callback &operator=(Callback &&other) noexcept {
    if (this != &other) {
      reset();
      target_ = other.target_;
      other.target_ = nullptr;
    }
    return *this;
  }
  ~Callback() { reset(); }

  template <class F>
  bool set(F &&fn) noexcept {
    using Stored = typename std::decay<F>::type;
    reset();
    try {
      target_ = new Holder<Stored>(std::forward<F>(fn));
      return true;
    } catch (...) { return false; }
  }

  explicit operator bool() const { return target_ != nullptr; }
  R operator()(Args... args) { return target_->invoke(std::forward<Args>(args)...); }
  void reset() {
    delete target_;
    target_ = nullptr;
  }

 private:
  Base *target_ = nullptr;
};

inline std::string pointer_child(std::string_view parent, std::string_view key) {
  std::string result(parent);
  result.push_back('/');
  for (const char ch : key) {
    if (ch == '~') {
      result.append("~0");
    } else if (ch == '/') {
      result.append("~1");
    } else {
      result.push_back(ch);
    }
  }
  return result;
}

inline std::string pointer_index(std::string_view parent, size_t index) {
  std::string result(parent);
  result.push_back('/');
  result.append(std::to_string(index));
  return result;
}

inline std::string_view event_string(mndw_core *core, const std::string &pointer) {
  mndw_str value{};
  if (mndw_core_event_str(core, pointer.c_str(), &value) != MNDW_OK || value.ptr == nullptr) { return {}; }
  return {value.ptr, value.len};
}

inline int64_t event_integer(mndw_core *core, const std::string &pointer) {
  int64_t value = 0;
  if (mndw_core_event_int(core, pointer.c_str(), &value) != MNDW_OK) { return 0; }
  return value;
}

inline size_t event_count(mndw_core *core, const char *pointer) {
  size_t count = 0;
  if (mndw_core_event_count(core, pointer, &count) != MNDW_OK) { return 0; }
  return count;
}

inline std::optional<std::string_view> event_optional_string(mndw_core *core, const std::string &pointer) {
  mndw_str value{};
  if (mndw_core_event_str(core, pointer.c_str(), &value) != MNDW_OK || value.ptr == nullptr) { return std::nullopt; }
  return std::string_view(value.ptr, value.len);
}

inline size_t json_space(std::string_view json, size_t at) {
  while (at < json.size() && (json[at] == ' ' || json[at] == '\n' || json[at] == '\r' || json[at] == '\t')) {
    ++at;
  }
  return at;
}

inline size_t json_string_end(std::string_view json, size_t at) {
  if (at >= json.size() || json[at] != '"') { return std::string_view::npos; }
  for (++at; at < json.size(); ++at) {
    if (json[at] == '\\') {
      ++at;
    } else if (json[at] == '"') {
      return at + 1;
    }
  }
  return std::string_view::npos;
}

inline size_t json_value_end(std::string_view json, size_t at) {
  at = json_space(json, at);
  if (at >= json.size()) { return std::string_view::npos; }
  if (json[at] == '"') { return json_string_end(json, at); }
  if (json[at] == '{' || json[at] == '[') {
    size_t depth = 0;
    bool quoted = false;
    bool escaped = false;
    for (size_t index = at; index < json.size(); ++index) {
      const char ch = json[index];
      if (quoted) {
        if (escaped) {
          escaped = false;
        } else if (ch == '\\') {
          escaped = true;
        } else if (ch == '"') {
          quoted = false;
        }
      } else if (ch == '"') {
        quoted = true;
      } else if (ch == '{' || ch == '[') {
        ++depth;
      } else if (ch == '}' || ch == ']') {
        if (--depth == 0) { return index + 1; }
      }
    }
    return std::string_view::npos;
  }
  while (at < json.size() && json[at] != ',' && json[at] != '}' && json[at] != ']' && json[at] != ' ' &&
         json[at] != '\n' && json[at] != '\r' && json[at] != '\t') {
    ++at;
  }
  return at;
}

inline std::optional<std::string_view> json_member(std::string_view json, std::string_view name) {
  size_t at = json_space(json, 0);
  if (at >= json.size() || json[at] != '{') { return std::nullopt; }
  ++at;
  while (at < json.size()) {
    at = json_space(json, at);
    if (at >= json.size() || json[at] == '}') { return std::nullopt; }
    const size_t key_start = at;
    const size_t key_end = json_string_end(json, key_start);
    if (key_end == std::string_view::npos) { return std::nullopt; }
    at = json_space(json, key_end);
    if (at >= json.size() || json[at] != ':') { return std::nullopt; }
    const size_t value_start = json_space(json, at + 1);
    const size_t value_end = json_value_end(json, value_start);
    if (value_end == std::string_view::npos || value_end <= value_start) { return std::nullopt; }
    const std::string_view key = json.substr(key_start + 1, key_end - key_start - 2);
    if (key == name) { return json.substr(value_start, value_end - value_start); }
    at = json_space(json, value_end);
    if (at >= json.size() || json[at] != ',') { return std::nullopt; }
    ++at;
  }
  return std::nullopt;
}

enum class RecordKind { call, timer, socket, process, events };

struct Record {
  explicit Record(RecordKind value) : kind(value) {}
  RecordKind kind;
  ::mndw::Plugin *owner = nullptr;
};

struct HttpState {
  bool answered = false;
  bool deferred = false;
};

struct TimerRecord;
struct TestAccess;

struct ReplyState {
  ::mndw::Plugin *owner = nullptr;
  uint64_t id = 0;
  std::string route;
  bool answered = false;
  bool canceled = false;
  Callback<void()> cancel;
  std::vector<std::weak_ptr<TimerRecord>> timers;
};

struct CallRecord : Record {
  CallRecord() : Record(RecordKind::call) {}
  Callback<void(const mndw_event &)> callback;
  uint64_t call_id = 0;
};

struct TimerRecord : Record {
  TimerRecord() : Record(RecordKind::timer) {}
  Callback<void()> callback;
  uint64_t id = 0;
  bool active = false;
  bool set_pending = false;
  bool repeating = false;
  bool running = false;
  bool clear_after_dispatch = false;
};

struct SocketRecord : Record {
  SocketRecord() : Record(RecordKind::socket) {}
  uint64_t sid = 0;
  bool open = false;
  bool close_called = false;
  bool self_close_pending = false;
  uint32_t self_close_code = 1000;
  Callback<void(const mndw::Message &)> on_message;
  Callback<void(const mndw::Closed &)> on_close;
  std::vector<std::weak_ptr<TimerRecord>> timers;
};

}  // namespace detail

class Hello {
 public:
  Hello(const Hello &) = delete;
  Hello &operator=(const Hello &) = delete;

  size_t arg_count() const { return detail::event_count(core_, "/args"); }

  std::string_view arg(size_t index) const {
    if (index >= arg_count()) { return {}; }
    return detail::event_string(core_, detail::pointer_index("/args", index));
  }

  std::vector<std::string> args() const {
    std::vector<std::string> result;
    try {
      result.reserve(arg_count());
      for (size_t index = 0; index < arg_count(); ++index) {
        result.emplace_back(arg(index));
      }
    } catch (...) { result.clear(); }
    return result;
  }

  std::string_view plugin_id() const { return detail::event_string(core_, "/plugin/id"); }
  std::string_view plugin_dir() const { return detail::event_string(core_, "/plugin/dir"); }
  std::string_view data_dir() const { return detail::event_string(core_, "/plugin/dataDir"); }

  int64_t service(std::string_view name) const {
    try {
      return detail::event_integer(core_, detail::pointer_child("/services", name));
    } catch (...) { return 0; }
  }

  bool capability(std::string_view name) const {
    const size_t count = detail::event_count(core_, "/capabilities");
    for (size_t index = 0; index < count; ++index) {
      try {
        if (detail::event_string(core_, detail::pointer_index("/capabilities", index)) == name) { return true; }
      } catch (...) { return false; }
    }
    return false;
  }

 private:
  friend class Plugin;
  explicit Hello(mndw_core *core) : core_(core) {}
  mndw_core *core_;
};

class Message {
 public:
  Message(const Message &) = delete;
  Message &operator=(const Message &) = delete;
  bool is_text() const { return event_->data_kind == MNDW_DATA_TEXT; }
  std::string_view data() const {
    return {event_->payload.ptr == nullptr ? "" : event_->payload.ptr, event_->payload.len};
  }

 private:
  friend class Plugin;
  explicit Message(const mndw_event *event) : event_(event) {}
  const mndw_event *event_;
};

class Closed {
 public:
  enum class By { host, self, canceled, shutdown, ended };
  By by() const { return by_; }
  uint32_t code() const { return code_; }

 private:
  friend class Plugin;
  Closed(By by, uint32_t code) : by_(by), code_(code) {}
  By by_;
  uint32_t code_;
};

class EventsItem {
 public:
  enum class Kind { event, resync, closed, canceled };
  Kind kind() const { return kind_; }
  std::string_view json() const { return json_; }
  std::string_view id() const { return id_; }
  std::string_view reason() const { return reason_; }

 private:
  friend class Plugin;
  EventsItem(Kind kind, std::string json = {}, std::string reason = {}, std::string id = {})
      : kind_(kind), json_(std::move(json)), reason_(std::move(reason)), id_(std::move(id)) {}
  Kind kind_;
  std::string json_;
  std::string reason_;
  std::string id_;
};

class Request {
 public:
  Request(const Request &) = delete;
  Request &operator=(const Request &) = delete;

  uint64_t id() const { return event_->id; }
  std::string_view route() const { return {event_->route.ptr, event_->route.len}; }
  std::string_view method() const { return {event_->method.ptr, event_->method.len}; }
  std::string_view query() const { return {event_->query.ptr, event_->query.len}; }
  std::string_view body() const { return {event_->payload.ptr, event_->payload.len}; }
  std::optional<std::string_view> header(std::string_view lowercase_name, size_t index = 0) const;

  template <class F>
  void each_header(F &&fn) const {
    const size_t count = detail::event_count(core_, "/headers");
    for (size_t index = 0; index < count; ++index) {
      mndw_str name{};
      if (mndw_core_event_key(core_, "/headers", index, &name) != MNDW_OK || name.ptr == nullptr) { continue; }
      std::string values_path;
      try {
        values_path = detail::pointer_child("/headers", std::string_view(name.ptr, name.len));
      } catch (...) { return; }
      const size_t value_count = detail::event_count(core_, values_path.c_str());
      for (size_t value_index = 0; value_index < value_count; ++value_index) {
        std::optional<std::string_view> value;
        try {
          const std::string value_path = detail::pointer_index(values_path, value_index);
          value = detail::event_optional_string(core_, value_path);
        } catch (...) { return; }
        if (value) { fn(std::string_view(name.ptr, name.len), *value); }
      }
    }
  }

  std::vector<std::pair<std::string, std::string>> headers() const;
  Status respond(uint32_t status, Headers headers = {}, std::string_view body = {});
  Reply defer();

 private:
  friend class Plugin;
  Request(Plugin *plugin, mndw_core *core, const mndw_event *event, detail::HttpState *state)
      : plugin_(plugin), core_(core), event_(event), state_(state) {}
  Plugin *plugin_;
  mndw_core *core_;
  const mndw_event *event_;
  detail::HttpState *state_;
};

class Reply {
 public:
  Reply() = default;
  Reply(const Reply &) = delete;
  Reply &operator=(const Reply &) = delete;
  Reply(Reply &&other) noexcept : state_(std::move(other.state_)) {}
  Reply &operator=(Reply &&other) noexcept;
  ~Reply();

  uint64_t id() const { return state_ == nullptr ? 0 : state_->id; }
  Status respond(uint32_t status, Headers headers = {}, std::string_view body = {});
  template <class F>
  Status start(const ProcessSpec &spec, F &&fn);
  template <class F>
  Status capture(const ProcessSpec &spec, F &&fn);
  bool canceled() const { return state_ != nullptr && state_->canceled; }
  template <class F>
  Timer after(uint64_t delay_ms, F &&fn);
  // The first call comes one period after `every`.
  template <class F>
  Timer every(uint64_t period_ms, F &&fn);
  template <class F>
  void on_cancel(F &&fn);

 private:
  friend class Request;
  explicit Reply(std::shared_ptr<detail::ReplyState> state) : state_(std::move(state)) {}
  void abandon();
  std::shared_ptr<detail::ReplyState> state_;
};

class Result {
 public:
  Result(const Result &) = delete;
  Result &operator=(const Result &) = delete;

  bool ok() const { return event_->code == MNDW_OK; }
  Code code() const { return static_cast<Code>(event_->code); }
  std::string_view message() const {
    return {event_->message.ptr == nullptr ? "" : event_->message.ptr, event_->message.len};
  }
  std::string_view payload() const {
    return {event_->payload.ptr == nullptr ? "" : event_->payload.ptr, event_->payload.len};
  }
  int64_t status() const { return event_->status; }

 protected:
  friend struct detail::TestAccess;
  friend class Plugin;
  explicit Result(const mndw_event *event) : event_(event) {}
  const mndw_event *event_;
};

class Capture : public Result {
 public:
  int64_t exit_code() const { return event_->exit_code; }
  int64_t signal() const { return event_->signal; }
  std::string_view out() const {
    const size_t length = event_->stdout_bytes < 0 ? 0 : static_cast<size_t>(event_->stdout_bytes);
    return payload().substr(0, length);
  }
  std::string_view err() const {
    const size_t length = event_->stdout_bytes < 0 ? 0 : static_cast<size_t>(event_->stdout_bytes);
    return payload().substr(length);
  }

 private:
  friend class Plugin;
  explicit Capture(const mndw_event *event) : Result(event) {}
};

struct ProcessSpec {
  enum class Stdout { lines, bytes, discard };
  std::string path;
  std::vector<std::string> args;
  std::vector<std::string> env;
  Stdout stdout_mode = Stdout::lines;
  uint64_t timeout_ms = 0;
  uint32_t max_line_bytes = 0;
  uint32_t window = 0;
  uint32_t max_stdout_bytes = 0;
  uint32_t max_stderr_bytes = 0;
};

static_assert(static_cast<uint32_t>(ProcessSpec::Stdout::lines) == MNDW_STDOUT_LINES);
static_assert(static_cast<uint32_t>(ProcessSpec::Stdout::bytes) == MNDW_STDOUT_BYTES);
static_assert(static_cast<uint32_t>(ProcessSpec::Stdout::discard) == MNDW_STDOUT_DISCARD);

namespace detail {

struct ProcessDescription {
  std::vector<mndw_str> args;
  std::vector<mndw_str> env;
  mndw_process value{};

  ProcessDescription(const ProcessSpec &spec, uint32_t scope, uint64_t scope_id) {
    args.reserve(spec.args.size());
    env.reserve(spec.env.size());
    for (const std::string &arg : spec.args) {
      args.push_back({arg.data(), arg.size()});
    }
    for (const std::string &entry : spec.env) {
      env.push_back({entry.data(), entry.size()});
    }
    value.path = {spec.path.data(), spec.path.size()};
    value.args = args.data();
    value.arg_count = args.size();
    value.env = env.data();
    value.env_count = env.size();
    value.scope = scope;
    value.scope_id = scope_id;
    value.stdout_mode = static_cast<uint32_t>(spec.stdout_mode);
    value.timeout_ms = spec.timeout_ms;
    value.max_line_bytes = spec.max_line_bytes;
    value.window = spec.window;
    value.max_stdout_bytes = spec.max_stdout_bytes;
    value.max_stderr_bytes = spec.max_stderr_bytes;
  }
};

struct ProcessRecord : Record {
  ProcessRecord() : Record(RecordKind::process) {}
  Callback<void(const mndw_event &)> start_callback;
  Callback<void(std::string_view)> on_output;
  Callback<void(const mndw::Exit &)> on_exit;
  uint64_t sid = 0;
  int64_t pid = 0;
  bool open = false;
};

struct EventsRecord : Record {
  EventsRecord() : Record(RecordKind::events) {}
  Callback<void(const mndw_event &, const EventsSubscription &)> start_callback;
  Callback<void(const EventsItem &)> next_callback;
  std::deque<EventsItem> items;
  std::vector<std::string> topics;
  std::optional<std::vector<std::string>> dropped;
  uint64_t sid = 0;
  std::string terminal_reason;
  bool open = false;
  bool unsubscribe_pending = false;
  bool terminal_canceled = false;
  bool read_queued = false;
};

}  // namespace detail

enum class Signal { term, kill };

class Exit {
 public:
  enum class Reason { exit, timeout, canceled, ended };
  Exit(const Exit &) = delete;
  Exit &operator=(const Exit &) = delete;
  Reason reason() const { return reason_; }
  int64_t exit_code() const { return event_->exit_code; }
  int64_t signal() const { return event_->signal; }
  int64_t dropped() const { return event_->dropped; }
  std::string_view stderr_tail() const {
    return {event_->payload.ptr == nullptr ? "" : event_->payload.ptr, event_->payload.len};
  }

 private:
  friend class Plugin;
  Exit(Reason reason, const mndw_event *event) : reason_(reason), event_(event) {}
  Reason reason_;
  const mndw_event *event_;
};

inline const char *name(Closed::By by) {
  switch (by) {
    case Closed::By::host: return "host";
    case Closed::By::self: return "self";
    case Closed::By::canceled: return "canceled";
    case Closed::By::shutdown: return "shutdown";
    case Closed::By::ended: return "ended";
  }
  return "unknown";
}

inline const char *name(Exit::Reason reason) {
  switch (reason) {
    case Exit::Reason::exit: return "exit";
    case Exit::Reason::timeout: return "timeout";
    case Exit::Reason::canceled: return "canceled";
    case Exit::Reason::ended: return "ended";
  }
  return "unknown";
}

class Process {
 public:
  Process() = default;
  uint64_t sid() const { return record_ == nullptr ? 0 : record_->sid; }
  int64_t pid() const { return record_ == nullptr ? 0 : record_->pid; }
  Status stop(int32_t grace_ms = -1);
  Status signal(Signal signal);
  template <class F>
  void on_output(F &&fn);
  template <class F>
  void on_exit(F &&fn);

 private:
  friend class Plugin;
  explicit Process(std::shared_ptr<detail::ProcessRecord> record) : record_(std::move(record)) {}
  std::shared_ptr<detail::ProcessRecord> record_;
};

struct EventsSpec {
  std::vector<std::string> topics;
  std::optional<std::string> after;
};

enum class NoticeLevel { info, warning, error };

struct NoticeTranslation {
  std::string language;
  std::string text;
};

struct NoticeSpec {
  std::string key;
  NoticeLevel level = NoticeLevel::info;
  std::string text;
  std::vector<NoticeTranslation> texts;
};

namespace detail {

inline std::string_view notice_level_name(NoticeLevel level) {
  switch (level) {
    case NoticeLevel::info: return "info";
    case NoticeLevel::warning: return "warning";
    case NoticeLevel::error: return "error";
  }
  return "unknown";
}

}  // namespace detail

class EventsSubscription {
 public:
  EventsSubscription() = default;
  uint64_t sid() const { return record_ == nullptr ? 0 : record_->sid; }
  bool open() const { return record_ != nullptr && record_->open; }
  const std::vector<std::string> &topics() const;
  const std::optional<std::vector<std::string>> &dropped() const;
  template <class F>
  Status next(F &&fn);
  template <class F>
  Status close(F &&fn);
  Status close();

 private:
  friend class Plugin;
  explicit EventsSubscription(std::shared_ptr<detail::EventsRecord> record) : record_(std::move(record)) {}
  std::shared_ptr<detail::EventsRecord> record_;
};

class Timer {
 public:
  Timer() = default;
  bool active() const { return record_ != nullptr && record_->active; }
  void cancel();

 private:
  friend class Plugin;
  friend struct detail::TestAccess;
  explicit Timer(std::shared_ptr<detail::TimerRecord> record) : record_(std::move(record)) {}
  std::shared_ptr<detail::TimerRecord> record_;
};

class Socket {
 public:
  Socket() = default;
  uint64_t sid() const { return record_ == nullptr ? 0 : record_->sid; }
  bool open() const { return record_ != nullptr && record_->open; }
  bool operator==(const Socket &other) const { return record_ == other.record_; }
  bool operator!=(const Socket &other) const { return record_ != other.record_; }
  Status send_text(std::string_view text);
  Status send_binary(std::string_view bytes);
  Status close(uint32_t code = 1000, std::string_view reason = {});
  template <class F>
  void on_message(F &&fn);
  template <class F>
  void on_close(F &&fn);
  template <class F>
  Status capture(const ProcessSpec &spec, F &&fn);
  template <class F>
  Status start(const ProcessSpec &spec, F &&fn);
  template <class F>
  Timer after(uint64_t delay_ms, F &&fn);
  // The first call comes one period after `every`.
  template <class F>
  Timer every(uint64_t period_ms, F &&fn);

 private:
  friend class Offer;
  friend class Plugin;
  friend struct detail::TestAccess;
  explicit Socket(std::shared_ptr<detail::SocketRecord> record) : record_(std::move(record)) {}
  std::shared_ptr<detail::SocketRecord> record_;
};

class Offer {
 public:
  Offer(const Offer &) = delete;
  Offer &operator=(const Offer &) = delete;

  std::string_view route() const { return {event_->route.ptr == nullptr ? "" : event_->route.ptr, event_->route.len}; }
  std::string_view query() const { return {event_->query.ptr == nullptr ? "" : event_->query.ptr, event_->query.len}; }
  std::string_view protocol() const {
    return {event_->protocol.ptr == nullptr ? "" : event_->protocol.ptr, event_->protocol.len};
  }
  std::optional<std::string_view> header(std::string_view lowercase_name, size_t index = 0) const;
  Socket accept(uint32_t window = 0);
  Status refuse(uint32_t http_status, std::string_view message = {});

 private:
  friend class Plugin;
  Offer(Plugin *plugin, const mndw_event *event) : plugin_(plugin), event_(event) {}
  Plugin *plugin_;
  const mndw_event *event_;
  bool answered_ = false;
};

/*
 * Lifetime rules for plugin callbacks and event data:
 * 1. Views into an event expire when its callback returns; copy data that must outlive the callback.
 * 2. Wrapper functions do not call author callbacks; dispatch runs them synchronously, one at a time.
 * 3. A callback is not destroyed while it runs; callbacks that end during dispatch are released afterward.
 * 4. Each callback capture is destroyed once, after its last run, after a failed start, or with Plugin.
 * 5. Reply is move-only and answers once; an unanswered Reply answers HTTP 500 when destroyed.
 * 6. Socket, Process, and Timer are value handles; ended or closed handles send nothing, and handles return closed
 *    after Plugin is destroyed.
 * 7. Plugin does not move and must outlive its callbacks and handles.
 * 8. The wrapper is single-threaded; do not touch Plugin from another thread.
 *
 * WebSocket and process lifetime notes:
 * - Closed::By::host is the host's close; self is the plugin's close or a callback failure; canceled is a canceled
 *   open; shutdown is SHUTDOWN; ended is END.
 * - Set a Socket's on_message and on_close in its open handler. They do nothing after the socket has closed.
 * - A self-close made outside dispatch runs its on_close at the start of the next dispatch. Destroying Plugin first
 *   skips the callback.
 * - Process::on_exit is not called just for SHUTDOWN; it runs when the host closes the process stream or at END.
 * - A deferred Reply still open at SHUTDOWN is not answered automatically. Do not destroy Plugin from a callback;
 *   dispatch continues using it after that callback returns.
 *
 * An author calling mndw_core functions through core() uses tag 0 for calls and timer ids starting at 2^63.
 */
class Plugin {
  struct HttpRoute {
    std::string route;
    detail::Callback<void(Request &)> handler;
  };

  struct WsRoute {
    std::string route;
    detail::Callback<void(Socket)> accept;
    detail::Callback<void(Offer &)> offer;
    uint32_t window = 0;
  };

 public:
  Plugin() {
    core_status_ = mndw_core_create(MNDW_CORE_ABI, &core_);
    if (core_status_ != MNDW_OK) { failed_ = true; }
  }

  Plugin(const Plugin &) = delete;
  Plugin &operator=(const Plugin &) = delete;

  ~Plugin() {
    for (const auto &reply : replies_) {
      if (reply != nullptr) { reply->owner = nullptr; }
    }
    for (const auto &record : records_) {
      if (record == nullptr) { continue; }
      record->owner = nullptr;
      if (record->kind == detail::RecordKind::timer) {
        std::static_pointer_cast<detail::TimerRecord>(record)->active = false;
      } else if (record->kind == detail::RecordKind::socket) {
        std::static_pointer_cast<detail::SocketRecord>(record)->open = false;
      } else if (record->kind == detail::RecordKind::process) {
        std::static_pointer_cast<detail::ProcessRecord>(record)->open = false;
      } else if (record->kind == detail::RecordKind::events) {
        std::static_pointer_cast<detail::EventsRecord>(record)->open = false;
      }
    }
    for (const auto &reply : replies_) {
      if (reply != nullptr) { reply->cancel.reset(); }
    }
    replies_.clear();
    for (const auto &record : records_) {
      if (record == nullptr) { continue; }
      if (record->kind == detail::RecordKind::call) {
        std::static_pointer_cast<detail::CallRecord>(record)->callback.reset();
      } else if (record->kind == detail::RecordKind::timer) {
        std::static_pointer_cast<detail::TimerRecord>(record)->callback.reset();
      } else if (record->kind == detail::RecordKind::socket) {
        auto socket = std::static_pointer_cast<detail::SocketRecord>(record);
        socket->on_message.reset();
        socket->on_close.reset();
      } else if (record->kind == detail::RecordKind::process) {
        auto process = std::static_pointer_cast<detail::ProcessRecord>(record);
        process->start_callback.reset();
        process->on_output.reset();
        process->on_exit.reset();
      } else if (record->kind == detail::RecordKind::events) {
        auto events = std::static_pointer_cast<detail::EventsRecord>(record);
        events->start_callback.reset();
        events->next_callback.reset();
        events->items.clear();
      }
    }
    for (const auto &record : pending_event_reads_) {
      if (record != nullptr) { record->next_callback.reset(); }
    }
    pending_event_reads_.clear();
    records_.clear();
    mndw_core_destroy(core_);
  }

  template <class F>
  void on_hello(F &&fn) {
    if (!hello_.set(std::forward<F>(fn))) { failed_ = true; }
  }

  template <class F>
  void on_ready(F &&fn) {
    if (!ready_.set(std::forward<F>(fn))) { failed_ = true; }
  }

  template <class F>
  void on_shutdown(F &&fn) {
    using Stored = typename std::decay<F>::type;
    if constexpr (std::is_invocable<Stored &, int64_t, std::string_view>::value) {
      if (!shutdown_.set(std::forward<F>(fn))) { failed_ = true; }
    } else {
      static_assert(std::is_invocable<Stored &, int64_t>::value,
                    "on_shutdown callback must accept (deadline_ms, reason) or deadline_ms");
      auto legacy = [callback = std::forward<F>(fn)](int64_t deadline_ms, std::string_view) mutable {
        callback(deadline_ms);
      };
      if (!shutdown_.set(std::move(legacy))) { failed_ = true; }
    }
  }

  template <class F>
  void http(std::string_view route, F &&fn) {
    try {
      HttpRoute entry;
      entry.route.assign(route);
      if (!entry.handler.set(std::forward<F>(fn))) {
        failed_ = true;
        return;
      }
      for (auto &existing : routes_) {
        if (existing.route == route) {
          existing.handler = std::move(entry.handler);
          return;
        }
      }
      routes_.push_back(std::move(entry));
    } catch (...) { failed_ = true; }
  }
  template <class F>
  void websocket(std::string_view route, F &&fn, uint32_t window = 0) {
    try {
      WsRoute entry;
      entry.route.assign(route);
      entry.window = window;
      if (!entry.accept.set(std::forward<F>(fn))) {
        failed_ = true;
        return;
      }
      for (auto &existing : ws_routes_) {
        if (existing.route == route) {
          existing.accept = std::move(entry.accept);
          existing.offer.reset();
          existing.window = window;
          return;
        }
      }
      ws_routes_.push_back(std::move(entry));
    } catch (...) { failed_ = true; }
  }

  template <class F>
  void websocket_offer(std::string_view route, F &&fn) {
    try {
      WsRoute entry;
      entry.route.assign(route);
      if (!entry.offer.set(std::forward<F>(fn))) {
        failed_ = true;
        return;
      }
      for (auto &existing : ws_routes_) {
        if (existing.route == route) {
          existing.offer = std::move(entry.offer);
          existing.accept.reset();
          existing.window = 0;
          return;
        }
      }
      ws_routes_.push_back(std::move(entry));
    } catch (...) { failed_ = true; }
  }

  template <class F>
  Status storage_get(std::string_view name, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, name](uint64_t tag, uint64_t *call_id) {
          return mndw_core_storage_get(core_, name.data(), name.size(), tag, call_id);
        });
  }

  template <class F>
  Status storage_put(std::string_view name, std::string_view document, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, name, document](uint64_t tag, uint64_t *call_id) {
          return mndw_core_storage_put(core_, name.data(), name.size(), document.data(), document.size(), tag, call_id);
        });
  }

  template <class F>
  Status storage_remove(std::string_view name, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, name](uint64_t tag, uint64_t *call_id) {
          return mndw_core_storage_remove(core_, name.data(), name.size(), tag, call_id);
        });
  }

  template <class F>
  Status storage_list(F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this](uint64_t tag, uint64_t *call_id) { return mndw_core_storage_list(core_, tag, call_id); });
  }

  // These pass JSON or URL-encoded bytes through unchanged. The daemon owns history validation and limits; read answers
  // stay as the borrowed Result payload so callers can consume them without a decoded copy.
  template <class F>
  Status history_write_samples(std::string_view series, std::string_view samples_json, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, series, samples_json](uint64_t tag, uint64_t *call_id) {
          return mndw_core_history_write_samples(core_, series.data(), series.size(), samples_json.data(),
                                                 samples_json.size(), tag, call_id);
        });
  }

  template <class F>
  Status history_write_event(std::string_view series, std::string_view event_json, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, series, event_json](uint64_t tag, uint64_t *call_id) {
          return mndw_core_history_write_event(core_, series.data(), series.size(), event_json.data(),
                                               event_json.size(), tag, call_id);
        });
  }

  template <class F>
  Status history_query(std::string_view series, std::string_view query, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, series, query](uint64_t tag, uint64_t *call_id) {
          return mndw_core_history_query(core_, series.data(), series.size(), query.data(), query.size(), tag, call_id);
        });
  }

  template <class F>
  Status history_events(std::string_view series, std::string_view query, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, series, query](uint64_t tag, uint64_t *call_id) {
          return mndw_core_history_events(core_, series.data(), series.size(), query.data(), query.size(), tag,
                                          call_id);
        });
  }

  template <class F>
  Status history_status(F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this](uint64_t tag, uint64_t *call_id) { return mndw_core_history_status(core_, tag, call_id); });
  }

  template <class F>
  Status events_subscribe(const EventsSpec &spec, F &&fn) {
    return start_events_subscribe(spec, std::forward<F>(fn));
  }

  template <class F>
  Status events_publish(const NoticeSpec &spec, F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, &spec](uint64_t tag, uint64_t *call_id) -> mndw_status {
          try {
            std::vector<mndw_translation> texts;
            texts.reserve(spec.texts.size());
            for (const NoticeTranslation &translation : spec.texts) {
              texts.push_back({{translation.language.data(), translation.language.size()},
                               {translation.text.data(), translation.text.size()}});
            }
            const std::string_view level = detail::notice_level_name(spec.level);
            const mndw_translation *items = texts.empty() ? nullptr : texts.data();
            return mndw_core_events_publish(core_, spec.key.data(), spec.key.size(), level.data(), level.size(),
                                            spec.text.data(), spec.text.size(), items, texts.size(), tag, call_id);
          } catch (...) { return MNDW_E_MEMORY; }
        });
  }

  template <class F>
  Status rci_targets(F &&fn) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this](uint64_t tag, uint64_t *call_id) { return mndw_core_rci_targets(core_, tag, call_id); });
  }

  template <class F>
  Status rci_request(std::string_view target, std::string_view method, std::string_view path,
                     std::string_view body_json, F &&fn, uint32_t timeout_ms = 0) {
    return start_result_call(
        [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          const Result result(&event);
          callback(result);
        },
        [this, target, method, path, body_json, timeout_ms](uint64_t tag, uint64_t *call_id) {
          return mndw_core_rci_request(core_, target.data(), target.size(), method.data(), method.size(), path.data(),
                                       path.size(), timeout_ms, body_json.data(), body_json.size(), tag, call_id);
        });
  }

  template <class F>
  Status capture(const ProcessSpec &spec, F &&fn) {
    return capture_scope(spec, MNDW_SCOPE_PLUGIN, 0, std::forward<F>(fn));
  }

  template <class F>
  Status start(const ProcessSpec &spec, F &&fn) {
    return start_process_scope(spec, MNDW_SCOPE_PLUGIN, 0, std::forward<F>(fn));
  }

  template <class F>
  Timer after(uint64_t delay_ms, F &&fn) {
    return start_timer(delay_ms, 0, std::forward<F>(fn), nullptr);
  }

  // The first call comes one period after `every`.
  template <class F>
  Timer every(uint64_t period_ms, F &&fn) {
    return start_timer(period_ms, period_ms, std::forward<F>(fn), nullptr);
  }

  int run(int fd = 3) {
    if (failed_ || core_ == nullptr || core_status_ != MNDW_OK) { return 1; }
    const mndw_status status = mndw_run(core_, fd, &Plugin::run_event, this);
    return status == MNDW_OK && !failed_ ? 0 : 1;
  }

  void stop() { stopped_ = true; }
  bool stopped() const { return stopped_; }

  void dispatch(const mndw_event &event) {
    if (dispatch_depth_ == 0) {
      flush_self_closes();
      flush_event_reads();
    }
    ++dispatch_depth_;
    try {
      switch (event.kind) {
        case MNDW_EV_HELLO: {
          const Hello hello(core_);
          if (hello_ && !hello_(hello)) {
            failed_ = true;
            stopped_ = true;
            break;
          }
          const mndw_status ready_status = mndw_core_ready(core_);
          log_status(ready_status);
          if (ready_status != MNDW_OK) {
            failed_ = true;
            break;
          }
          if (!ready_called_) {
            ready_called_ = true;
            auto callback = std::move(ready_);
            if (callback) { callback(); }
          }
          break;
        }
        case MNDW_EV_HTTP_REQUEST: handle_http(event); break;
        case MNDW_EV_WS_OPEN: handle_ws_open(event); break;
        case MNDW_EV_CANCELED: handle_canceled(event.id); break;
        case MNDW_EV_CALL_RESULT: handle_call_result(event); break;
        case MNDW_EV_TIMER: handle_timer(event); break;
        case MNDW_EV_STREAM_DATA: handle_stream_data(event); break;
        case MNDW_EV_STREAM_CLOSED: handle_stream_closed(event); break;
        case MNDW_EV_SHUTDOWN: {
          shutdown_seen_ = true;
          auto callback = std::move(shutdown_);
          if (callback) {
            const std::string_view reason(event.shutdown_reason.ptr == nullptr ? "" : event.shutdown_reason.ptr,
                                          event.shutdown_reason.len);
            try {
              callback(event.deadline_ms, reason);
            } catch (const std::bad_alloc &error) {
              failed_ = true;
              stopped_ = true;
              std::fprintf(stderr, "mndw: exception in shutdown callback: %s\n", error.what());
            } catch (const std::exception &error) {
              if (reason == "remove") { failed_ = true; }
              std::fprintf(stderr, "mndw: exception in shutdown callback: %s\n", error.what());
            } catch (...) {
              if (reason == "remove") { failed_ = true; }
              std::fprintf(stderr, "mndw: exception in shutdown callback\n");
            }
          }
          cancel_event_subscriptions();
          break;
        }
        case MNDW_EV_END: cancel_event_subscriptions(); break;
        default: break;
      }
    } catch (const std::exception &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in callback: %s\n", error.what());
    } catch (...) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in callback\n");
    }
    --dispatch_depth_;
    if (shutdown_seen_ && pending_calls_ == 0) { stopped_ = true; }
    if (dispatch_depth_ == 0) {
      flush_self_closes();
      flush_event_reads();
    }
  }

  mndw_core *core() { return core_; }
  const char *error_text() const { return core_ == nullptr ? "core creation failed" : mndw_core_error_text(core_); }

  uint64_t dropped(std::string_view *last = nullptr) const {
    uint64_t count = 0;
    mndw_str message{};
    (void)mndw_core_dropped(core_, &count, &message);
    if (last != nullptr) {
      *last = message.ptr == nullptr ? std::string_view{} : std::string_view(message.ptr, message.len);
    }
    return count;
  }

  size_t queued_bytes() const {
    size_t bytes = 0;
    if (core_ == nullptr || mndw_core_output_queued(core_, &bytes) != MNDW_OK) { return 0; }
    return bytes;
  }

 private:
  friend class Request;
  friend class Reply;
  friend class Timer;
  friend class Socket;
  friend class Process;
  friend class EventsSubscription;
  friend class Offer;

  void mark_failed() { failed_ = true; }

  void log_status(mndw_status status) {
    if (status != MNDW_E_STATE && status != MNDW_E_ARGUMENT && status != MNDW_E_LIMIT) { return; }
    if (mistake_log_count_ < 8) {
      std::fprintf(stderr, "mndw: %s: %s\n", mndw_status_name(status), error_text());
    } else if (mistake_log_count_ == 8) {
      std::fprintf(stderr, "mndw: further state/argument/limit errors suppressed\n");
    }
    ++mistake_log_count_;
  }

  template <class F>
  Timer start_timer(uint64_t after_ms, uint64_t every_ms, F &&fn,
                    std::vector<std::weak_ptr<detail::TimerRecord>> *scope) {
    std::shared_ptr<detail::TimerRecord> record;
    try {
      record = std::make_shared<detail::TimerRecord>();
    } catch (...) { return {}; }
    record->owner = this;
    record->id = next_timer_id_++;
    record->active = true;
    record->set_pending = true;
    record->repeating = every_ms > 0;
    if (!record->callback.set(std::forward<F>(fn))) { return {}; }
    try {
      records_.push_back(record);
      if (scope != nullptr) {
        scope->erase(std::remove_if(scope->begin(), scope->end(), [](const auto &timer) { return timer.expired(); }),
                     scope->end());
        scope->push_back(record);
      }
    } catch (...) {
      record->active = false;
      record->set_pending = false;
      record->callback.reset();
      remove_record(record.get());
      return {};
    }
    const uint64_t tag = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(record.get()));
    uint64_t call_id = 0;
    const mndw_status status = mndw_core_timer_set(core_, record->id, after_ms, every_ms, tag, &call_id);
    log_status(status);
    if (status != MNDW_OK) {
      record->active = false;
      record->set_pending = false;
      record->callback.reset();
      remove_record(record.get());
      return {};
    }
    ++pending_calls_;
    return Timer(record);
  }

  void clear_timer_callback(const std::shared_ptr<detail::TimerRecord> &record) {
    if (record->running) {
      record->clear_after_dispatch = true;
    } else {
      record->callback.reset();
    }
  }

  void cancel_timer(const std::shared_ptr<detail::TimerRecord> &record) {
    if (record == nullptr || !record->active) { return; }
    record->active = false;
    clear_timer_callback(record);
    if (record->owner == this && core_ != nullptr) {
      (void)start_result_call([](const mndw_event &) {},
                              [this, timer_id = record->id](uint64_t tag, uint64_t *call_id) {
                                return mndw_core_timer_cancel(core_, timer_id, tag, call_id);
                              });
    }
    if (!record->set_pending) { remove_record(record.get()); }
  }

  void cancel_timers(std::vector<std::weak_ptr<detail::TimerRecord>> &timers) {
    for (const auto &weak : timers) {
      if (auto timer = weak.lock()) { cancel_timer(timer); }
    }
    timers.clear();
  }

  template <class F, class Start>
  Status start_result_call(F &&callback, Start &&start) {
    std::shared_ptr<detail::CallRecord> record;
    try {
      record = std::make_shared<detail::CallRecord>();
    } catch (...) { return Status(MNDW_E_MEMORY); }
    record->owner = this;
    if (!record->callback.set(std::forward<F>(callback))) { return Status(MNDW_E_MEMORY); }
    try {
      records_.push_back(record);
    } catch (...) { return Status(MNDW_E_MEMORY); }
    const uint64_t tag = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(record.get()));
    uint64_t call_id = 0;
    const mndw_status status = start(tag, &call_id);
    log_status(status);
    if (status != MNDW_OK) {
      remove_record(record.get());
      return Status(status);
    }
    record->call_id = call_id;
    ++pending_calls_;
    return Status(status);
  }

  template <class F>
  Status start_events_subscribe(const EventsSpec &spec, F &&fn) {
    std::shared_ptr<detail::EventsRecord> record;
    try {
      record = std::make_shared<detail::EventsRecord>();
      record->owner = this;
      if (!record->start_callback.set([callback = typename std::decay<F>::type(std::forward<F>(fn))](
                                          const mndw_event &event, const EventsSubscription &subscription) mutable {
            const Result result(&event);
            callback(result, subscription);
          })) {
        return Status(MNDW_E_MEMORY);
      }
      records_.push_back(record);
      std::vector<mndw_str> topics;
      topics.reserve(spec.topics.size());
      for (const std::string &topic : spec.topics) {
        topics.push_back({topic.data(), topic.size()});
      }
      const uint64_t tag = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(record.get()));
      uint64_t call_id = 0;
      const char *after = spec.after.has_value() ? spec.after->data() : nullptr;
      const size_t after_len = spec.after.has_value() ? spec.after->size() : 0;
      const mndw_status status =
          mndw_core_events_subscribe(core_, topics.data(), topics.size(), after, after_len, 1, tag, &call_id);
      log_status(status);
      if (status != MNDW_OK) {
        record->start_callback.reset();
        remove_record(record.get());
        return Status(status);
      }
      ++pending_calls_;
      return Status(status);
    } catch (...) {
      if (record != nullptr) {
        record->start_callback.reset();
        remove_record(record.get());
      }
      return Status(MNDW_E_MEMORY);
    }
  }

  template <class F>
  Status close_events(const std::shared_ptr<detail::EventsRecord> &record, F &&fn) {
    if (record == nullptr || record->owner != this || !record->open) { return Status(MNDW_E_CLOSED); }
    if (record->unsubscribe_pending) { return Status(MNDW_E_STATE); }
    const Status status = start_result_call(
        [record, callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
          record->unsubscribe_pending = false;
          const Result result(&event);
          callback(result);
        },
        [this, record](uint64_t tag, uint64_t *call_id) {
          return mndw_core_events_unsubscribe(core_, record->sid, tag, call_id);
        });
    if (status.ok()) { record->unsubscribe_pending = true; }
    return status;
  }

  Status release_events_subscription(uint64_t sid) {
    return start_result_call([](const mndw_event &) {},
                             [this, sid](uint64_t tag, uint64_t *call_id) {
                               return mndw_core_events_unsubscribe(core_, sid, tag, call_id);
                             });
  }

  template <class F>
  Status next_events(const std::shared_ptr<detail::EventsRecord> &record, F &&fn) {
    if (record == nullptr || record->owner != this) { return Status(MNDW_E_CLOSED); }
    if (record->next_callback) { return Status(MNDW_E_BUSY); }
    detail::Callback<void(const EventsItem &)> callback;
    if (!callback.set(std::forward<F>(fn))) { return Status(MNDW_E_MEMORY); }
    record->next_callback = std::move(callback);
    if (!record->items.empty() || !record->open) { queue_event_read(record); }
    return Status(MNDW_OK);
  }

  void queue_event_read(const std::shared_ptr<detail::EventsRecord> &record) {
    if (record == nullptr || record->read_queued || !record->next_callback) { return; }
    pending_event_reads_.push_back(record);
    record->read_queued = true;
  }

  void deliver_events_item(const std::shared_ptr<detail::EventsRecord> &record, const EventsItem &item,
                           detail::Callback<void(const EventsItem &)> callback, bool consumed) {
    if (consumed) {
      const mndw_status status = mndw_core_stream_consumed(core_, record->sid);
      if (status != MNDW_OK) {
        log_status(status);
        if (status == MNDW_E_PROTOCOL || status == MNDW_E_MEMORY || status == MNDW_E_FAILED) {
          failed_ = true;
          stopped_ = true;
        }
      }
    }
    try {
      if (callback) { callback(item); }
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in events next callback: %s\n", error.what());
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in events next callback: %s\n", error.what());
      if (record->open && !record->unsubscribe_pending) {
        (void)close_events(record, [](const Result &) {});
      }
    } catch (...) {
      std::fprintf(stderr, "mndw: exception in events next callback\n");
      if (record->open && !record->unsubscribe_pending) {
        (void)close_events(record, [](const Result &) {});
      }
    }
  }

  void flush_event_reads() {
    if (dispatch_depth_ != 0 || flushing_event_reads_) { return; }
    flushing_event_reads_ = true;
    while (!pending_event_reads_.empty()) {
      auto record = std::move(pending_event_reads_.front());
      pending_event_reads_.pop_front();
      record->read_queued = false;
      if (!record->next_callback) { continue; }
      if (!record->items.empty()) {
        EventsItem item = std::move(record->items.front());
        record->items.pop_front();
        auto callback = std::move(record->next_callback);
        deliver_events_item(record, item, std::move(callback), true);
      } else if (!record->open) {
        const EventsItem::Kind kind = record->terminal_canceled ? EventsItem::Kind::canceled : EventsItem::Kind::closed;
        const EventsItem terminal(kind, {}, record->terminal_reason);
        auto callback = std::move(record->next_callback);
        deliver_events_item(record, terminal, std::move(callback), false);
      }
    }
    flushing_event_reads_ = false;
  }

  template <class F>
  Status capture_scope(const ProcessSpec &spec, uint32_t scope, uint64_t scope_id, F &&fn) {
    try {
      detail::ProcessDescription process(spec, scope, scope_id);
      return start_result_call(
          [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
            const Capture result(&event);
            callback(result);
          },
          [this, &process](uint64_t tag, uint64_t *call_id) {
            return mndw_core_process_capture(core_, &process.value, tag, call_id);
          });
    } catch (...) { return Status(MNDW_E_MEMORY); }
  }

  template <class F>
  Status start_process_scope(const ProcessSpec &spec, uint32_t scope, uint64_t scope_id, F &&fn) {
    std::shared_ptr<detail::ProcessRecord> record;
    try {
      detail::ProcessDescription process(spec, scope, scope_id);

      record = std::make_shared<detail::ProcessRecord>();
      record->owner = this;
      const std::weak_ptr<detail::ProcessRecord> weak = record;
      if (!record->start_callback.set(
              [callback = typename std::decay<F>::type(std::forward<F>(fn)), weak](const mndw_event &event) mutable {
                const Result result(&event);
                Process handle;
                if (auto process_record = weak.lock(); process_record != nullptr && process_record->open) {
                  handle = Process(std::move(process_record));
                }
                callback(result, std::move(handle));
              })) {
        return Status(MNDW_E_MEMORY);
      }
      records_.push_back(record);
      const uint64_t tag = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(record.get()));
      uint64_t call_id = 0;
      const mndw_status status = mndw_core_process_start(core_, &process.value, tag, &call_id);
      log_status(status);
      if (status != MNDW_OK) {
        record->start_callback.reset();
        remove_record(record.get());
        return Status(status);
      }
      ++pending_calls_;
      return Status(status);
    } catch (...) {
      if (record != nullptr) {
        record->start_callback.reset();
        remove_record(record.get());
      }
      return Status(MNDW_E_MEMORY);
    }
  }

  Socket accept_socket(const mndw_event &event, uint32_t window) {
    std::shared_ptr<detail::SocketRecord> socket;
    try {
      socket = std::make_shared<detail::SocketRecord>();
      socket->owner = this;
      socket->sid = event.sid;
      socket->open = true;
      records_.push_back(socket);
    } catch (...) { return {}; }
    const uint64_t tag = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(socket.get()));
    const mndw_status status = mndw_core_ws_accept(core_, event.id, window, tag);
    log_status(status);
    if (status != MNDW_OK) {
      socket->open = false;
      remove_record(socket.get());
      return {};
    }
    return Socket(socket);
  }

  Status refuse_offer(uint64_t id, uint32_t http_status, std::string_view message) {
    const mndw_status status = mndw_core_ws_refuse(core_, id, http_status, message.data(), message.size());
    log_status(status);
    return Status(status);
  }

  Status send_socket(const std::shared_ptr<detail::SocketRecord> &socket, uint32_t kind, std::string_view bytes) {
    if (socket == nullptr || !socket->open || socket->owner != this) { return Status(MNDW_E_CLOSED); }
    const mndw_status status = mndw_core_ws_send(core_, socket->sid, kind, bytes.data(), bytes.size());
    log_status(status);
    return Status(status);
  }

  Status stop_process(const std::shared_ptr<detail::ProcessRecord> &process, int32_t grace_ms) {
    if (process == nullptr || !process->open || process->owner != this) { return Status(MNDW_E_CLOSED); }
    const uint64_t sid = process->sid;
    return start_result_call([](const mndw_event &) {},
                             [this, sid, grace_ms](uint64_t tag, uint64_t *call_id) {
                               return mndw_core_process_stop(core_, sid, grace_ms, tag, call_id);
                             });
  }

  Status signal_process(const std::shared_ptr<detail::ProcessRecord> &process, Signal signal) {
    if (process == nullptr || !process->open || process->owner != this) { return Status(MNDW_E_CLOSED); }
    const uint64_t sid = process->sid;
    const uint32_t value = signal == Signal::term ? MNDW_SIGNAL_TERM : MNDW_SIGNAL_KILL;
    return start_result_call([](const mndw_event &) {},
                             [this, sid, value](uint64_t tag, uint64_t *call_id) {
                               return mndw_core_process_signal(core_, sid, value, tag, call_id);
                             });
  }

  Status close_socket(const std::shared_ptr<detail::SocketRecord> &socket, uint32_t code, std::string_view reason) {
    if (socket == nullptr || !socket->open || socket->owner != this) { return Status(MNDW_E_CLOSED); }
    const mndw_status status = mndw_core_ws_close(core_, socket->sid, code, reason.data(), reason.size());
    log_status(status);
    if (status == MNDW_OK) {
      socket->open = false;
      socket->on_message.reset();
      cancel_timers(socket->timers);
      socket->self_close_pending = true;
      socket->self_close_code = code;
    }
    return Status(status);
  }

  void invoke_socket_close(const std::shared_ptr<detail::SocketRecord> &socket, Closed::By by, uint32_t code) {
    if (socket == nullptr || socket->close_called) { return; }
    socket->close_called = true;
    auto callback = std::move(socket->on_close);
    if (!callback) { return; }
    const Closed closed(by, code);
    try {
      callback(closed);
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in WebSocket close callback: %s\n", error.what());
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in WebSocket close callback: %s\n", error.what());
    } catch (...) { std::fprintf(stderr, "mndw: exception in WebSocket close callback\n"); }
  }

  void flush_self_closes() {
    if (dispatch_depth_ != 0 || flushing_self_closes_) { return; }
    flushing_self_closes_ = true;
    for (;;) {
      std::shared_ptr<detail::SocketRecord> pending;
      for (const auto &record : records_) {
        if (record != nullptr && record->kind == detail::RecordKind::socket) {
          const auto socket = std::static_pointer_cast<detail::SocketRecord>(record);
          if (socket->self_close_pending) {
            pending = socket;
            break;
          }
        }
      }
      if (pending == nullptr) { break; }
      pending->self_close_pending = false;
      remove_record(pending.get());
      invoke_socket_close(pending, Closed::By::self, pending->self_close_code);
    }
    flushing_self_closes_ = false;
  }

  void cancel_event_subscriptions() {
    size_t index = 0;
    while (index < records_.size()) {
      const auto base = records_[index];
      if (base == nullptr || base->kind != detail::RecordKind::events) {
        ++index;
        continue;
      }
      const auto events = std::static_pointer_cast<detail::EventsRecord>(base);
      if (!events->open) {
        ++index;
        continue;
      }
      events->open = false;
      events->terminal_canceled = true;
      events->terminal_reason = "canceled";
      remove_record(events.get());
      queue_event_read(events);
    }
  }

  void handle_stream_data(const mndw_event &event) {
    if (event.stream_kind == MNDW_STREAM_PROCESS) {
      const auto base = find_record(event.tag);
      if (base == nullptr || base->kind != detail::RecordKind::process) { return; }
      const auto process = std::static_pointer_cast<detail::ProcessRecord>(base);
      if (process->sid != event.sid || !process->open || !process->on_output) { return; }
      auto callback = std::move(process->on_output);
      const std::string_view output(event.payload.ptr == nullptr ? "" : event.payload.ptr, event.payload.len);
      try {
        callback(output);
      } catch (const std::bad_alloc &error) {
        failed_ = true;
        stopped_ = true;
        std::fprintf(stderr, "mndw: exception in process output callback: %s\n", error.what());
        (void)stop_process(process, -1);
        return;
      } catch (const std::exception &error) {
        std::fprintf(stderr, "mndw: exception in process output callback: %s\n", error.what());
        (void)stop_process(process, -1);
        return;
      } catch (...) {
        std::fprintf(stderr, "mndw: exception in process output callback\n");
        (void)stop_process(process, -1);
        return;
      }
      if (process->open && !process->on_output) { process->on_output = std::move(callback); }
      return;
    }
    if (event.stream_kind == MNDW_STREAM_EVENTS) {
      const auto base = find_record(event.tag);
      if (base == nullptr || base->kind != detail::RecordKind::events) {
        (void)mndw_core_stream_consumed(core_, event.sid);
        return;
      }
      const auto events = std::static_pointer_cast<detail::EventsRecord>(base);
      if (events->sid != event.sid || !events->open) {
        (void)mndw_core_stream_consumed(core_, event.sid);
        return;
      }
      EventsItem::Kind kind = EventsItem::Kind::event;
      std::string reason;
      std::string json;
      std::string id;
      if (event.data_kind == MNDW_DATA_RESYNC) {
        kind = EventsItem::Kind::resync;
        reason = event.reason == MNDW_RESYNC_STARTED ? "started" : "cursor_expired";
      } else if (event.data_kind != MNDW_DATA_EVENT) {
        failed_ = true;
        stopped_ = true;
        return;
      } else {
        const std::string_view payload(event.payload.ptr == nullptr ? "" : event.payload.ptr, event.payload.len);
        const auto event_json = detail::json_member(payload, "event");
        if (!event_json.has_value() || event_json->empty() || event_json->front() != '{') {
          failed_ = true;
          stopped_ = true;
          return;
        }
        json.assign(*event_json);
        const auto event_id = detail::json_member(*event_json, "id");
        if (event_id.has_value() && event_id->size() >= 2 && event_id->front() == '"' && event_id->back() == '"') {
          id.assign(event_id->substr(1, event_id->size() - 2));
        }
      }
      events->items.push_back(EventsItem(kind, std::move(json), std::move(reason), std::move(id)));
      queue_event_read(events);
      return;
    }
    if (event.stream_kind != MNDW_STREAM_WEBSOCKET) { return; }
    const auto base = find_record(event.tag);
    if (base == nullptr || base->kind != detail::RecordKind::socket) { return; }
    const auto socket = std::static_pointer_cast<detail::SocketRecord>(base);
    if (socket->sid != event.sid || !socket->open || !socket->on_message) { return; }
    auto callback = std::move(socket->on_message);
    const Message message(&event);
    try {
      callback(message);
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in WebSocket message callback: %s\n", error.what());
      (void)close_socket(socket, 1011, {});
      return;
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in WebSocket message callback: %s\n", error.what());
      (void)close_socket(socket, 1011, {});
      return;
    } catch (...) {
      std::fprintf(stderr, "mndw: exception in WebSocket message callback\n");
      (void)close_socket(socket, 1011, {});
      return;
    }
    if (socket->open && !socket->on_message) { socket->on_message = std::move(callback); }
  }

  std::shared_ptr<detail::Record> find_record(uint64_t tag) const {
    if (tag == 0) { return {}; }
    for (const auto &record : records_) {
      if (static_cast<uint64_t>(reinterpret_cast<uintptr_t>(record.get())) == tag) { return record; }
    }
    return {};
  }

  void remove_record(const detail::Record *record) {
    for (auto at = records_.begin(); at != records_.end(); ++at) {
      if (at->get() == record) {
        records_.erase(at);
        return;
      }
    }
  }

  void handle_call_result(const mndw_event &event) {
    const auto base = find_record(event.tag);
    if (base == nullptr) { return; }
    if (pending_calls_ > 0) { --pending_calls_; }
    if (base->kind == detail::RecordKind::timer) {
      const auto timer = std::static_pointer_cast<detail::TimerRecord>(base);
      timer->set_pending = false;
      if (event.code != MNDW_OK) { timer->active = false; }
      if (!timer->active) {
        clear_timer_callback(timer);
        remove_record(timer.get());
      }
      return;
    }
    if (base->kind == detail::RecordKind::process) {
      handle_process_start_result(std::static_pointer_cast<detail::ProcessRecord>(base), event);
      return;
    }
    if (base->kind == detail::RecordKind::events) {
      handle_events_subscribe_result(std::static_pointer_cast<detail::EventsRecord>(base), event);
      return;
    }
    if (base->kind != detail::RecordKind::call) { return; }
    const auto record = std::static_pointer_cast<detail::CallRecord>(base);
    try {
      if (record->callback) { record->callback(event); }
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in call result callback: %s\n", error.what());
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in call result callback: %s\n", error.what());
    } catch (...) { std::fprintf(stderr, "mndw: exception in call result callback\n"); }
    record->callback.reset();
    remove_record(record.get());
  }

  void handle_process_start_result(const std::shared_ptr<detail::ProcessRecord> &record, const mndw_event &event) {
    const bool started = event.code == MNDW_OK && event.sid > 0;
    if (started) {
      record->sid = event.sid;
      record->pid = event.pid;
      record->open = true;
    }
    auto callback = std::move(record->start_callback);
    bool callback_failed = false;
    try {
      if (callback) { callback(event); }
    } catch (const std::bad_alloc &error) {
      callback_failed = true;
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in process start callback: %s\n", error.what());
    } catch (const std::exception &error) {
      callback_failed = true;
      std::fprintf(stderr, "mndw: exception in process start callback: %s\n", error.what());
    } catch (...) {
      callback_failed = true;
      std::fprintf(stderr, "mndw: exception in process start callback\n");
    }
    if (started && callback_failed) { (void)stop_process(record, -1); }
    if (!started) {
      record->open = false;
      remove_record(record.get());
    }
  }

  void handle_events_subscribe_result(const std::shared_ptr<detail::EventsRecord> &record, const mndw_event &event) {
    const bool started = event.code == MNDW_OK && event.sid > 0;
    if (started) {
      record->sid = event.sid;
      record->open = !shutdown_seen_ && !stopped_;
      if (!record->open) {
        record->terminal_canceled = true;
        record->terminal_reason = "canceled";
      }
      size_t count = 0;
      if (mndw_core_event_count(core_, "/topics", &count) == MNDW_OK) {
        record->topics.reserve(count);
        for (size_t index = 0; index < count; ++index) {
          const std::string path = detail::pointer_index("/topics", index);
          record->topics.emplace_back(detail::event_string(core_, path));
        }
      }
      if (mndw_core_event_count(core_, "/dropped", &count) == MNDW_OK) {
        record->dropped.emplace();
        record->dropped->reserve(count);
        for (size_t index = 0; index < count; ++index) {
          const std::string path = detail::pointer_index("/dropped", index);
          record->dropped->emplace_back(detail::event_string(core_, path));
        }
      }
    }
    auto callback = std::move(record->start_callback);
    bool callback_failed = false;
    try {
      if (callback) {
        const EventsSubscription subscription(record);
        callback(event, subscription);
      }
    } catch (const std::bad_alloc &error) {
      callback_failed = true;
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in events subscribe callback: %s\n", error.what());
    } catch (const std::exception &error) {
      callback_failed = true;
      std::fprintf(stderr, "mndw: exception in events subscribe callback: %s\n", error.what());
    } catch (...) {
      callback_failed = true;
      std::fprintf(stderr, "mndw: exception in events subscribe callback\n");
    }
    if (!started) {
      record->open = false;
      remove_record(record.get());
    } else if (shutdown_seen_ || stopped_) {
      const Status status = release_events_subscription(record->sid);
      if (!status.ok() && status.code() != MNDW_E_CLOSED && status.code() != MNDW_E_STATE) {
        failed_ = true;
        stopped_ = true;
      }
      remove_record(record.get());
      queue_event_read(record);
    } else if (callback_failed) {
      (void)close_events(record, [](const Result &) {});
    }
  }

  void handle_timer(const mndw_event &event) {
    const auto base = find_record(event.tag);
    if (base == nullptr || base->kind != detail::RecordKind::timer) { return; }
    const auto timer = std::static_pointer_cast<detail::TimerRecord>(base);
    if (!timer->active || timer->id != event.id || !timer->callback) { return; }
    if (!timer->repeating) { timer->active = false; }
    timer->running = true;
    try {
      timer->callback();
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in timer callback: %s\n", error.what());
      cancel_timer(timer);
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in timer callback: %s\n", error.what());
      cancel_timer(timer);
    } catch (...) {
      std::fprintf(stderr, "mndw: exception in timer callback\n");
      cancel_timer(timer);
    }
    timer->running = false;
    if (timer->clear_after_dispatch || !timer->active) { timer->callback.reset(); }
    if (!timer->active && !timer->set_pending) { remove_record(timer.get()); }
  }

  void handle_stream_closed(const mndw_event &event) {
    if (event.stream_kind == MNDW_STREAM_PROCESS) {
      const auto base = find_record(event.tag);
      if (base == nullptr || base->kind != detail::RecordKind::process) { return; }
      const auto process = std::static_pointer_cast<detail::ProcessRecord>(base);
      if (process->sid != event.sid || !process->open) { return; }
      process->open = false;
      process->on_output.reset();
      remove_record(process.get());
      Exit::Reason reason = Exit::Reason::ended;
      if (event.code != MNDW_E_CLOSED) {
        if (event.reason == MNDW_CLOSE_EXIT) {
          reason = Exit::Reason::exit;
        } else if (event.reason == MNDW_CLOSE_TIMEOUT) {
          reason = Exit::Reason::timeout;
        } else if (event.reason == MNDW_CLOSE_CANCELED) {
          reason = Exit::Reason::canceled;
        }
      }
      auto callback = std::move(process->on_exit);
      if (!callback) { return; }
      const Exit closed(reason, &event);
      try {
        callback(closed);
      } catch (const std::bad_alloc &error) {
        failed_ = true;
        stopped_ = true;
        std::fprintf(stderr, "mndw: exception in process exit callback: %s\n", error.what());
      } catch (const std::exception &error) {
        std::fprintf(stderr, "mndw: exception in process exit callback: %s\n", error.what());
      } catch (...) { std::fprintf(stderr, "mndw: exception in process exit callback\n"); }
      return;
    }
    if (event.stream_kind == MNDW_STREAM_EVENTS) {
      const auto base = find_record(event.tag);
      if (base == nullptr || base->kind != detail::RecordKind::events) { return; }
      const auto events = std::static_pointer_cast<detail::EventsRecord>(base);
      if (events->sid != event.sid || !events->open) { return; }
      events->open = false;
      // A host close carries MNDW_OK; MNDW_E_CLOSED marks connection end.
      events->terminal_canceled = event.code == MNDW_E_CANCELED || event.code == MNDW_E_CLOSED;
      if (events->terminal_canceled) {
        events->terminal_reason = "canceled";
      } else {
        events->terminal_reason = "closed";
      }
      remove_record(events.get());
      queue_event_read(events);
      return;
    }
    if (event.stream_kind != MNDW_STREAM_WEBSOCKET) { return; }
    const auto base = find_record(event.tag);
    if (base == nullptr || base->kind != detail::RecordKind::socket) { return; }
    const auto socket = std::static_pointer_cast<detail::SocketRecord>(base);
    if (socket->sid != event.sid) { return; }
    socket->open = false;
    socket->on_message.reset();
    cancel_timers(socket->timers);
    remove_record(socket.get());
    Closed::By by = Closed::By::host;
    if (event.code == MNDW_E_CANCELED) {
      by = Closed::By::canceled;
    } else if (event.code == MNDW_E_CLOSED && event.close_code == 1012) {
      by = Closed::By::shutdown;
    } else if (event.code == MNDW_E_CLOSED) {
      by = Closed::By::ended;
    }
    invoke_socket_close(socket, by, event.close_code);
  }

  void restore_http_handler(std::string_view route, detail::Callback<void(Request &)> &handler) {
    if (!handler) { return; }
    for (auto &entry : routes_) {
      if (entry.route == route) {
        if (!entry.handler) { entry.handler = std::move(handler); }
        return;
      }
    }
  }

  void restore_ws_accept(std::string_view route, detail::Callback<void(Socket)> &handler) {
    if (!handler) { return; }
    for (auto &entry : ws_routes_) {
      if (entry.route == route) {
        if (!entry.accept && !entry.offer) { entry.accept = std::move(handler); }
        return;
      }
    }
  }

  void restore_ws_offer(std::string_view route, detail::Callback<void(Offer &)> &handler) {
    if (!handler) { return; }
    for (auto &entry : ws_routes_) {
      if (entry.route == route) {
        if (!entry.offer && !entry.accept) { entry.offer = std::move(handler); }
        return;
      }
    }
  }

  void handle_ws_open(const mndw_event &event) {
    const std::string_view route(event.route.ptr == nullptr ? "" : event.route.ptr, event.route.len);
    WsRoute *found = nullptr;
    for (auto &entry : ws_routes_) {
      if (entry.route == route) {
        found = &entry;
        break;
      }
    }
    Offer offer(this, &event);
    if (found == nullptr) {
      (void)offer.refuse(404);
      return;
    }
    if (found->offer) {
      auto handler = std::move(found->offer);
      try {
        handler(offer);
      } catch (const std::bad_alloc &error) {
        failed_ = true;
        stopped_ = true;
        std::fprintf(stderr, "mndw: exception in WebSocket offer route '%.*s': %s\n", static_cast<int>(route.size()),
                     route.data(), error.what());
      } catch (const std::exception &error) {
        std::fprintf(stderr, "mndw: exception in WebSocket offer route '%.*s': %s\n", static_cast<int>(route.size()),
                     route.data(), error.what());
      } catch (...) {
        std::fprintf(stderr, "mndw: exception in WebSocket offer route '%.*s'\n", static_cast<int>(route.size()),
                     route.data());
      }
      restore_ws_offer(route, handler);
      if (!offer.answered_) { (void)offer.refuse(503); }
      return;
    }
    const uint32_t window = found->window;
    Socket socket = offer.accept(window);
    if (!socket.open()) {
      if (!offer.answered_) { (void)offer.refuse(503); }
      return;
    }
    auto handler = std::move(found->accept);
    const auto accepted = socket.record_;
    try {
      handler(std::move(socket));
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in WebSocket route '%.*s': %s\n", static_cast<int>(route.size()),
                   route.data(), error.what());
      close_socket(accepted, 1011, {});
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in WebSocket route '%.*s': %s\n", static_cast<int>(route.size()),
                   route.data(), error.what());
      close_socket(accepted, 1011, {});
    } catch (...) {
      std::fprintf(stderr, "mndw: exception in WebSocket route '%.*s'\n", static_cast<int>(route.size()), route.data());
      close_socket(accepted, 1011, {});
    }
    restore_ws_accept(route, handler);
  }

  Status respond_http(uint64_t id, uint32_t status, Headers headers, std::string_view body) {
    try {
      std::vector<mndw_header> copied;
      copied.reserve(headers.size());
      for (const Header &header : headers) {
        copied.push_back({{header.name.data(), header.name.size()}, {header.value.data(), header.value.size()}});
      }
      const mndw_status result =
          mndw_core_http_respond(core_, id, status, copied.data(), copied.size(), body.data(), body.size());
      log_status(result);
      return Status(result);
    } catch (...) { return Status(MNDW_E_MEMORY); }
  }

  std::shared_ptr<detail::ReplyState> new_reply(uint64_t id, std::string_view route) {
    try {
      auto reply = std::make_shared<detail::ReplyState>();
      reply->owner = this;
      reply->id = id;
      reply->route.assign(route);
      replies_.push_back(reply);
      return reply;
    } catch (...) {
      failed_ = true;
      return {};
    }
  }

  void remove_reply(const std::shared_ptr<detail::ReplyState> &reply) {
    for (auto at = replies_.begin(); at != replies_.end(); ++at) {
      if (*at == reply) {
        replies_.erase(at);
        return;
      }
    }
  }

  Status reply_respond(const std::shared_ptr<detail::ReplyState> &reply, uint32_t status, Headers headers,
                       std::string_view body) {
    if (reply == nullptr || reply->owner != this) { return Status(MNDW_E_CLOSED); }
    if (reply->canceled) { return Status(MNDW_E_CANCELED); }
    if (reply->answered) { return Status(MNDW_E_STATE); }
    const Status result = respond_http(reply->id, status, headers, body);
    if (result.ok()) {
      reply->answered = true;
      cancel_timers(reply->timers);
      remove_reply(reply);
      reply->cancel.reset();
    }
    return result;
  }

  void abandon_reply(const std::shared_ptr<detail::ReplyState> &reply) {
    if (reply == nullptr || reply->answered || reply->canceled || reply->owner != this) { return; }
    std::fprintf(stderr, "mndw: unanswered HTTP route '%s'; sending 500\n", reply->route.c_str());
    (void)reply_respond(reply, 500, {}, {});
  }

  void handle_canceled(uint64_t id) {
    for (auto at = replies_.begin(); at != replies_.end(); ++at) {
      const auto reply = *at;
      if (reply->id == id) {
        reply->canceled = true;
        cancel_timers(reply->timers);
        replies_.erase(at);
        if (reply->cancel) {
          auto callback = std::move(reply->cancel);
          try {
            callback();
          } catch (const std::exception &error) {
            std::fprintf(stderr, "mndw: exception in HTTP cancellation callback: %s\n", error.what());
          } catch (...) { std::fprintf(stderr, "mndw: exception in HTTP cancellation callback\n"); }
        }
        return;
      }
    }
  }

  void handle_http(const mndw_event &event) {
    const std::string_view route(event.route.ptr == nullptr ? "" : event.route.ptr, event.route.len);
    HttpRoute *found = nullptr;
    for (auto &entry : routes_) {
      if (entry.route == route) {
        found = &entry;
        break;
      }
    }
    detail::HttpState state;
    Request request(this, core_, &event, &state);
    if (found == nullptr) {
      (void)request.respond(404);
      return;
    }
    auto handler = std::move(found->handler);
    try {
      handler(request);
    } catch (const std::bad_alloc &error) {
      failed_ = true;
      stopped_ = true;
      std::fprintf(stderr, "mndw: exception in HTTP route '%.*s': %s\n", static_cast<int>(route.size()), route.data(),
                   error.what());
      restore_http_handler(route, handler);
      return;
    } catch (const std::exception &error) {
      std::fprintf(stderr, "mndw: exception in HTTP route '%.*s': %s\n", static_cast<int>(route.size()), route.data(),
                   error.what());
      std::shared_ptr<detail::ReplyState> deferred;
      for (const auto &reply : replies_) {
        if (reply->id == event.id && !reply->answered && !reply->canceled) {
          deferred = reply;
          break;
        }
      }
      if (deferred != nullptr) {
        (void)reply_respond(deferred, 500, {}, {});
      } else {
        (void)request.respond(500);
      }
      restore_http_handler(route, handler);
      return;
    } catch (...) {
      std::fprintf(stderr, "mndw: exception in HTTP route '%.*s'\n", static_cast<int>(route.size()), route.data());
      std::shared_ptr<detail::ReplyState> deferred;
      for (const auto &reply : replies_) {
        if (reply->id == event.id && !reply->answered && !reply->canceled) {
          deferred = reply;
          break;
        }
      }
      if (deferred != nullptr) {
        (void)reply_respond(deferred, 500, {}, {});
      } else {
        (void)request.respond(500);
      }
      restore_http_handler(route, handler);
      return;
    }
    restore_http_handler(route, handler);
    if (!state.answered && !state.deferred) {
      std::fprintf(stderr, "mndw: unanswered HTTP route '%.*s'; sending 500\n", static_cast<int>(route.size()),
                   route.data());
      (void)request.respond(500);
    }
  }

  static int run_event(mndw_core *, const mndw_event *event, void *user) {
    auto *plugin = static_cast<Plugin *>(user);
    if (event != nullptr) { plugin->dispatch(*event); }
    return plugin->stopped_ ? 1 : 0;
  }

  mndw_core *core_ = nullptr;
  mndw_status core_status_ = MNDW_OK;
  detail::Callback<bool(const Hello &)> hello_;
  detail::Callback<void()> ready_;
  detail::Callback<void(int64_t, std::string_view)> shutdown_;
  std::vector<HttpRoute> routes_;
  std::vector<WsRoute> ws_routes_;
  std::vector<std::shared_ptr<detail::ReplyState>> replies_;
  std::vector<std::shared_ptr<detail::Record>> records_;
  std::deque<std::shared_ptr<detail::EventsRecord>> pending_event_reads_;
  uint64_t next_timer_id_ = 1;
  size_t pending_calls_ = 0;
  unsigned mistake_log_count_ = 0;
  bool ready_called_ = false;
  bool shutdown_seen_ = false;
  unsigned dispatch_depth_ = 0;
  bool flushing_self_closes_ = false;
  bool flushing_event_reads_ = false;
  bool stopped_ = false;
  bool failed_ = false;
};

inline const std::vector<std::string> &EventsSubscription::topics() const {
  static const std::vector<std::string> empty;
  return record_ == nullptr ? empty : record_->topics;
}

inline const std::optional<std::vector<std::string>> &EventsSubscription::dropped() const {
  static const std::optional<std::vector<std::string>> empty;
  return record_ == nullptr ? empty : record_->dropped;
}

template <class F>
inline Status EventsSubscription::next(F &&fn) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->next_events(record_, std::forward<F>(fn));
}

template <class F>
inline Status EventsSubscription::close(F &&fn) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->close_events(record_, std::forward<F>(fn));
}

inline Status EventsSubscription::close() {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->close_events(record_, [](const Result &) {});
}

inline std::optional<std::string_view> Request::header(std::string_view lowercase_name, size_t index) const {
  try {
    const std::string name_path = detail::pointer_child("/headers", lowercase_name);
    return detail::event_optional_string(plugin_->core(), detail::pointer_index(name_path, index));
  } catch (...) { return std::nullopt; }
}

inline std::vector<std::pair<std::string, std::string>> Request::headers() const {
  std::vector<std::pair<std::string, std::string>> result;
  try {
    each_header([&](std::string_view name, std::string_view value) { result.emplace_back(name, value); });
  } catch (...) { result.clear(); }
  return result;
}

inline Status Request::respond(uint32_t status, Headers headers, std::string_view body) {
  if (state_->answered || state_->deferred) { return Status(MNDW_E_STATE); }
  const Status result = plugin_->respond_http(id(), status, headers, body);
  if (result.ok()) { state_->answered = true; }
  return result;
}

inline Reply Request::defer() {
  if (state_->answered || state_->deferred) { return {}; }
  const auto reply = plugin_->new_reply(id(), route());
  if (reply == nullptr) { return {}; }
  state_->deferred = true;
  return Reply(reply);
}

inline Reply &Reply::operator=(Reply &&other) noexcept {
  if (this != &other) {
    abandon();
    state_ = std::move(other.state_);
  }
  return *this;
}

inline Reply::~Reply() { abandon(); }

inline void Reply::abandon() {
  if (state_ != nullptr && state_->owner != nullptr && !state_->answered && !state_->canceled) {
    state_->owner->abandon_reply(state_);
  }
  state_.reset();
}

inline Status Reply::respond(uint32_t status, Headers headers, std::string_view body) {
  if (state_ == nullptr || state_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return state_->owner->reply_respond(state_, status, headers, body);
}

template <class F>
inline Status Reply::start(const ProcessSpec &spec, F &&fn) {
  if (state_ == nullptr || state_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  if (state_->canceled) { return Status(MNDW_E_CANCELED); }
  if (state_->answered) { return Status(MNDW_E_STATE); }
  return state_->owner->start_process_scope(spec, MNDW_SCOPE_CALL, state_->id, std::forward<F>(fn));
}

template <class F>
inline Status Reply::capture(const ProcessSpec &spec, F &&fn) {
  if (state_ == nullptr || state_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  if (state_->canceled) { return Status(MNDW_E_CANCELED); }
  if (state_->answered) { return Status(MNDW_E_STATE); }
  return state_->owner->capture_scope(spec, MNDW_SCOPE_CALL, state_->id, std::forward<F>(fn));
}

template <class F>
inline void Reply::on_cancel(F &&fn) {
  if (state_ != nullptr && !state_->cancel.set(std::forward<F>(fn)) && state_->owner != nullptr) {
    state_->owner->mark_failed();
  }
}

template <class F>
inline Timer Reply::after(uint64_t delay_ms, F &&fn) {
  if (state_ == nullptr || state_->owner == nullptr || state_->answered || state_->canceled) { return {}; }
  return state_->owner->start_timer(delay_ms, 0, std::forward<F>(fn), &state_->timers);
}

template <class F>
inline Timer Reply::every(uint64_t period_ms, F &&fn) {
  if (state_ == nullptr || state_->owner == nullptr || state_->answered || state_->canceled) { return {}; }
  return state_->owner->start_timer(period_ms, period_ms, std::forward<F>(fn), &state_->timers);
}

inline void Timer::cancel() {
  if (record_ != nullptr && record_->owner != nullptr) { record_->owner->cancel_timer(record_); }
}

inline Status Process::stop(int32_t grace_ms) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->stop_process(record_, grace_ms);
}

inline Status Process::signal(Signal signal) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->signal_process(record_, signal);
}

template <class F>
inline void Process::on_output(F &&fn) {
  if (record_ == nullptr || !record_->open || record_->owner == nullptr) { return; }
  if (!record_->on_output.set(std::forward<F>(fn))) { record_->owner->mark_failed(); }
}

template <class F>
inline void Process::on_exit(F &&fn) {
  if (record_ == nullptr || !record_->open || record_->owner == nullptr) { return; }
  if (!record_->on_exit.set(std::forward<F>(fn))) { record_->owner->mark_failed(); }
}

inline std::optional<std::string_view> Offer::header(std::string_view lowercase_name, size_t index) const {
  try {
    const std::string name_path = detail::pointer_child("/headers", lowercase_name);
    return detail::event_optional_string(plugin_->core(), detail::pointer_index(name_path, index));
  } catch (...) { return std::nullopt; }
}

inline Socket Offer::accept(uint32_t window) {
  if (answered_ || plugin_ == nullptr) { return {}; }
  Socket socket = plugin_->accept_socket(*event_, window);
  if (socket.record_ != nullptr) { answered_ = true; }
  return socket;
}

inline Status Offer::refuse(uint32_t http_status, std::string_view message) {
  if (answered_ || plugin_ == nullptr) { return Status(MNDW_E_STATE); }
  const Status result = plugin_->refuse_offer(event_->id, http_status, message);
  if (result.ok()) { answered_ = true; }
  return result;
}

inline Status Socket::send_text(std::string_view text) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->send_socket(record_, MNDW_DATA_TEXT, text);
}

inline Status Socket::send_binary(std::string_view bytes) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->send_socket(record_, MNDW_DATA_BINARY, bytes);
}

inline Status Socket::close(uint32_t code, std::string_view reason) {
  if (record_ == nullptr || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->close_socket(record_, code, reason);
}

template <class F>
inline Status Socket::start(const ProcessSpec &spec, F &&fn) {
  if (record_ == nullptr || !record_->open || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->start_process_scope(spec, MNDW_SCOPE_STREAM, record_->sid, std::forward<F>(fn));
}

template <class F>
inline void Socket::on_message(F &&fn) {
  if (record_ == nullptr || !record_->open || record_->close_called) { return; }
  if (!record_->on_message.set(std::forward<F>(fn)) && record_->owner != nullptr) { record_->owner->mark_failed(); }
}

template <class F>
inline void Socket::on_close(F &&fn) {
  if (record_ == nullptr || !record_->open || record_->close_called) { return; }
  if (!record_->on_close.set(std::forward<F>(fn)) && record_->owner != nullptr) { record_->owner->mark_failed(); }
}

template <class F>
inline Status Socket::capture(const ProcessSpec &spec, F &&fn) {
  if (record_ == nullptr || !record_->open || record_->owner == nullptr) { return Status(MNDW_E_CLOSED); }
  return record_->owner->capture_scope(spec, MNDW_SCOPE_STREAM, record_->sid, std::forward<F>(fn));
}

template <class F>
inline Timer Socket::after(uint64_t delay_ms, F &&fn) {
  if (record_ == nullptr || !record_->open || record_->owner == nullptr) { return {}; }
  return record_->owner->start_timer(delay_ms, 0, std::forward<F>(fn), &record_->timers);
}

template <class F>
inline Timer Socket::every(uint64_t period_ms, F &&fn) {
  if (record_ == nullptr || !record_->open || record_->owner == nullptr) { return {}; }
  return record_->owner->start_timer(period_ms, period_ms, std::forward<F>(fn), &record_->timers);
}

}  // namespace mndw

#endif
