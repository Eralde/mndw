#ifndef MNDW_HPP
#define MNDW_HPP

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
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

enum class RecordKind { call, timer, socket };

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
  Status capture(const ProcessSpec &spec, F &&fn);
  bool canceled() const { return state_ != nullptr && state_->canceled; }
  template <class F>
  Timer after(uint64_t delay_ms, F &&fn);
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
  std::string path;
  std::vector<std::string> args;
  std::vector<std::string> env;
  uint64_t timeout_ms = 0;
  uint32_t max_stdout_bytes = 0;
  uint32_t max_stderr_bytes = 0;
};

class Timer {
 public:
  Timer() = default;
  bool active() const { return record_ != nullptr && record_->active; }
  void cancel();

 private:
  friend class Plugin;
  explicit Timer(std::shared_ptr<detail::TimerRecord> record) : record_(std::move(record)) {}
  std::shared_ptr<detail::TimerRecord> record_;
};

class Socket {
 public:
  Socket() = default;
  uint64_t sid() const { return record_ == nullptr ? 0 : record_->sid; }
  bool open() const { return record_ != nullptr && record_->open; }
  template <class F>
  Status capture(const ProcessSpec &spec, F &&fn);
  template <class F>
  Timer after(uint64_t delay_ms, F &&fn);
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
      }
    }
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
  Timer after(uint64_t delay_ms, F &&fn) {
    return start_timer(delay_ms, 0, std::forward<F>(fn), nullptr);
  }

  template <class F>
  Timer every(uint64_t period_ms, F &&fn) {
    return start_timer(0, period_ms, std::forward<F>(fn), nullptr);
  }

  int run(int fd = 3) {
    if (failed_ || core_ == nullptr || core_status_ != MNDW_OK) { return 1; }
    const mndw_status status = mndw_run(core_, fd, &Plugin::run_event, this);
    return status == MNDW_OK && !failed_ ? 0 : 1;
  }

  void stop() { stopped_ = true; }

  void dispatch(const mndw_event &event) {
    try {
      switch (event.kind) {
        case MNDW_EV_HELLO: {
          const Hello hello(core_);
          if (hello_ && !hello_(hello)) {
            failed_ = true;
            stopped_ = true;
            return;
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
        case MNDW_EV_STREAM_CLOSED: handle_stream_closed(event); break;
        case MNDW_EV_SHUTDOWN: stopped_ = true; break;
        case MNDW_EV_END: break;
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

 private:
  friend class Request;
  friend class Reply;
  friend class Timer;
  friend class Socket;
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
      uint64_t call_id = 0;
      const mndw_status status = mndw_core_timer_cancel(core_, record->id, 0, &call_id);
      log_status(status);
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
    return Status(status);
  }

  template <class F>
  Status capture_scope(const ProcessSpec &spec, uint32_t scope, uint64_t scope_id, F &&fn) {
    try {
      std::vector<mndw_str> args;
      std::vector<mndw_str> env;
      args.reserve(spec.args.size());
      env.reserve(spec.env.size());
      for (const std::string &arg : spec.args) {
        args.push_back({arg.data(), arg.size()});
      }
      for (const std::string &entry : spec.env) {
        env.push_back({entry.data(), entry.size()});
      }
      mndw_process process{};
      process.path = {spec.path.data(), spec.path.size()};
      process.args = args.data();
      process.arg_count = args.size();
      process.env = env.data();
      process.env_count = env.size();
      process.scope = scope;
      process.scope_id = scope_id;
      process.timeout_ms = spec.timeout_ms;
      process.max_stdout_bytes = spec.max_stdout_bytes;
      process.max_stderr_bytes = spec.max_stderr_bytes;
      return start_result_call(
          [callback = typename std::decay<F>::type(std::forward<F>(fn))](const mndw_event &event) mutable {
            const Capture result(&event);
            callback(result);
          },
          [this, &process](uint64_t tag, uint64_t *call_id) {
            return mndw_core_process_capture(core_, &process, tag, call_id);
          });
    } catch (...) { return Status(MNDW_E_MEMORY); }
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

  void close_socket(const std::shared_ptr<detail::SocketRecord> &socket, uint32_t code, std::string_view reason) {
    if (socket == nullptr || !socket->open || socket->owner != this) { return; }
    const mndw_status status = mndw_core_ws_close(core_, socket->sid, code, reason.data(), reason.size());
    log_status(status);
    if (status == MNDW_OK) {
      socket->open = false;
      cancel_timers(socket->timers);
      remove_record(socket.get());
    }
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
    if (event.stream_kind != MNDW_STREAM_WEBSOCKET) { return; }
    const auto base = find_record(event.tag);
    if (base == nullptr || base->kind != detail::RecordKind::socket) { return; }
    const auto socket = std::static_pointer_cast<detail::SocketRecord>(base);
    if (socket->sid != event.sid) { return; }
    socket->open = false;
    cancel_timers(socket->timers);
    remove_record(socket.get());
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
  std::vector<HttpRoute> routes_;
  std::vector<WsRoute> ws_routes_;
  std::vector<std::shared_ptr<detail::ReplyState>> replies_;
  std::vector<std::shared_ptr<detail::Record>> records_;
  uint64_t next_timer_id_ = 1;
  unsigned mistake_log_count_ = 0;
  bool ready_called_ = false;
  bool stopped_ = false;
  bool failed_ = false;
};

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
  return state_->owner->start_timer(0, period_ms, std::forward<F>(fn), &state_->timers);
}

inline void Timer::cancel() {
  if (record_ != nullptr && record_->owner != nullptr) { record_->owner->cancel_timer(record_); }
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
  return record_->owner->start_timer(0, period_ms, std::forward<F>(fn), &record_->timers);
}

}  // namespace mndw

#endif
