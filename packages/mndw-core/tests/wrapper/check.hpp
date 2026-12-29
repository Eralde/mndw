#ifndef MNDW_WRAPPER_CHECK_HPP
#define MNDW_WRAPPER_CHECK_HPP

#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <string_view>

#include "mndw.hpp"

namespace mndw::detail {

struct TestAccess {
  static const char *result_payload_data(const Result &result) { return result.event_->payload.ptr; }

  static size_t scoped_timer_count(const Socket &socket) {
    return socket.record_ == nullptr ? 0 : socket.record_->timers.size();
  }

  static void set_timer_active(Timer &timer, bool active) {
    if (timer.record_ != nullptr) { timer.record_->active = active; }
  }
};

}  // namespace mndw::detail

namespace wrapper_test {

inline int checks = 0;
inline const char *suite = "";
inline mndw::Plugin *plugin = nullptr;

[[noreturn]] inline void fail(const char *expression, const char *file, int line);

template <class F>
inline std::string capture_stderr(F &&fn) {
  std::fflush(stderr);
  FILE *output = std::tmpfile();
  if (output == nullptr) { fail("temporary stderr file", __FILE__, __LINE__); }
  const int saved = dup(STDERR_FILENO);
  if (saved < 0 || dup2(fileno(output), STDERR_FILENO) < 0) { fail("stderr redirected", __FILE__, __LINE__); }
  fn();
  std::fflush(stderr);
  if (dup2(saved, STDERR_FILENO) < 0) { fail("stderr restored", __FILE__, __LINE__); }
  close(saved);
  if (std::fseek(output, 0, SEEK_END) != 0) { fail("stderr seeked", __FILE__, __LINE__); }
  const long length = std::ftell(output);
  if (length < 0 || std::fseek(output, 0, SEEK_SET) != 0) { fail("stderr sized", __FILE__, __LINE__); }
  std::string result(static_cast<size_t>(length), '\0');
  if (!result.empty() && std::fread(result.data(), 1, result.size(), output) != result.size()) {
    fail("stderr read", __FILE__, __LINE__);
  }
  std::fclose(output);
  return result;
}

inline size_t occurrences(std::string_view text, std::string_view needle) {
  size_t count = 0;
  size_t at = 0;
  while ((at = text.find(needle, at)) != std::string_view::npos) {
    ++count;
    at += needle.size();
  }
  return count;
}

[[noreturn]] inline void fail(const char *expression, const char *file, int line) {
  std::fprintf(stderr, "%s:%d: %s: %s\n", file, line, suite, expression);
  std::exit(1);
}

inline std::string frame(std::string_view header, std::string_view payload = {}) {
  std::string bytes;
  const uint32_t length = static_cast<uint32_t>(header.size() + 1 + payload.size());
  bytes.reserve(4 + header.size() + 1 + payload.size());
  bytes.push_back(static_cast<char>(length >> 24));
  bytes.push_back(static_cast<char>(length >> 16));
  bytes.push_back(static_cast<char>(length >> 8));
  bytes.push_back(static_cast<char>(length));
  bytes.append(header);
  bytes.push_back('\n');
  bytes.append(payload);
  return bytes;
}

inline void feed(std::string_view header, std::string_view payload = {}) {
  const std::string bytes = frame(header, payload);
  if (plugin == nullptr || mndw_core_received(plugin->core(), bytes.data(), bytes.size()) != MNDW_OK) {
    fail("host frame accepted", __FILE__, __LINE__);
  }
}

inline void feed_raw(std::string_view bytes) {
  if (plugin == nullptr || mndw_core_received(plugin->core(), bytes.data(), bytes.size()) != MNDW_OK) {
    fail("raw host frame accepted", __FILE__, __LINE__);
  }
}

inline void pump() {
  mndw_event event{};
  while (plugin != nullptr) {
    if (mndw_core_next_event(plugin->core(), &event) != MNDW_OK) { fail("event pulled", __FILE__, __LINE__); }
    if (event.kind == MNDW_EV_NONE) { return; }
    plugin->dispatch(event);
  }
}

inline void expect_frame(std::string_view header, std::string_view payload = {}) {
  const std::string expected = frame(header, payload);
  const void *actual = nullptr;
  size_t length = 0;
  if (plugin == nullptr || mndw_core_pending_output(plugin->core(), &actual, &length) != MNDW_OK) {
    fail("output pulled", __FILE__, __LINE__);
  }
  if (length != expected.size() || std::memcmp(actual, expected.data(), length) != 0) {
    std::fprintf(stderr, "expected: %.*s\n", static_cast<int>(expected.size() - 4), expected.data() + 4);
    if (length >= 4) {
      std::fprintf(stderr, "actual:   %.*s\n", static_cast<int>(length - 4), static_cast<const char *>(actual) + 4);
    }
    fail("output frame matches byte for byte", __FILE__, __LINE__);
  }
  if (mndw_core_written(plugin->core(), length) != MNDW_OK) { fail("output consumed", __FILE__, __LINE__); }
}

inline void expect_no_output() {
  const void *actual = nullptr;
  size_t length = 1;
  if (plugin == nullptr || mndw_core_pending_output(plugin->core(), &actual, &length) != MNDW_OK || length != 0) {
    fail("no output queued", __FILE__, __LINE__);
  }
}

inline void begin(const char *name, mndw::Plugin &value) {
  suite = name;
  plugin = &value;
}

inline void end() { plugin = nullptr; }

inline void ready() {
  feed(
      R"({"args":[],"capabilities":[],"plugin":{"id":"test","dir":"/plugins/test","dataDir":"/data/test"},"proto":1,"services":{},"t":"hello"})");
  pump();
  expect_frame(R"({"proto":1,"t":"ready"})");
}

}  // namespace wrapper_test

#define CHECK(expression)                                                       \
  do {                                                                          \
    ++wrapper_test::checks;                                                     \
    if (!(expression)) { wrapper_test::fail(#expression, __FILE__, __LINE__); } \
  } while (false)

#endif
