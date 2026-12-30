#include "mndw.hpp"
#include "mndw_json.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;
constexpr uint64_t default_run_timeout_ms = 90'000;
constexpr uint64_t max_run_timeout_seconds = 9'223'372'037;
constexpr size_t max_mode_bytes = 32;

struct Service {
  std::string program = "./lines.sh";
  uint64_t run_timeout_ms = default_run_timeout_ms;
  int active_runs = 0;
  int total_runs = 0;
  size_t event_count = 0;
  size_t event_resyncs = 0;
  bool events_closed = false;
  bool notice_started = false;
  bool notice_sent = false;
  std::string events_error;
  std::string last = "null";
  Clock::time_point started = Clock::now();
};

struct Session {
  mndw::Socket socket;
  bool running = false;
  bool stopping = false;
  std::string mode;
  std::vector<std::string> lines;
  Clock::time_point started{};
  mndw::Process process;
  mndw::Timer ticker;
};

int64_t elapsed_ms(Clock::time_point since) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - since).count();
}

bool valid_mode(std::string_view mode) {
  if (mode.empty() || mode.size() > max_mode_bytes || mode.front() == '-') { return false; }
  for (const unsigned char character : mode) {
    if ((character >= 'a' && character <= 'z') || (character >= '0' && character <= '9') || character == '-') {
      continue;
    }
    return false;
  }
  return true;
}

bool parse_arguments(const std::vector<std::string> &arguments, std::string_view plugin_dir, Service &service,
                     std::string &error) {
  for (size_t index = 0; index < arguments.size(); ++index) {
    const std::string &argument = arguments[index];
    const std::string_view view(argument);
    const size_t equals = argument.find('=');
    const std::string_view name = view.substr(0, equals);
    std::string_view value;

    if (equals != std::string::npos) {
      value = view.substr(equals + 1);
    } else if (name == "--program" || name == "--run-timeout") {
      if (++index >= arguments.size()) {
        error = std::string(name) + " requires a value";
        return false;
      }
      value = arguments[index];
    }

    if (name == "--program") {
      if (value.empty()) {
        error = "--program requires a non-empty path";
        return false;
      }
      service.program.assign(value);
      if (value.find('/') != std::string_view::npos && value.front() != '/' && !plugin_dir.empty()) {
        service.program = std::string(plugin_dir) + "/" + service.program;
      }
    } else if (name == "--run-timeout") {
      uint64_t seconds = 0;
      if (value.empty() ||
          !std::all_of(value.begin(), value.end(), [](unsigned char ch) { return ch >= '0' && ch <= '9'; })) {
        error = "--run-timeout requires whole seconds above zero";
        return false;
      }
      const auto [end, parse_error] = std::from_chars(value.data(), value.data() + value.size(), seconds);
      if (parse_error != std::errc{} || end != value.data() + value.size() || seconds == 0 ||
          seconds >= max_run_timeout_seconds) {
        error = "--run-timeout requires whole seconds above zero";
        return false;
      }
      service.run_timeout_ms = seconds * 1000;
    } else {
      error = "unknown argument: " + argument;
      return false;
    }
  }
  return true;
}

std::optional<int64_t> rss_kb() {
  FILE *status = std::fopen("/proc/self/status", "r");
  if (status == nullptr) { return std::nullopt; }

  char line[256];
  std::optional<int64_t> result;
  while (std::fgets(line, sizeof(line), status) != nullptr) {
    if (std::strncmp(line, "VmRSS:", 6) != 0) { continue; }
    long long value = 0;
    if (std::sscanf(line + 6, "%lld", &value) == 1 && value >= 0) { result = static_cast<int64_t>(value); }
    break;
  }
  std::fclose(status);
  return result;
}

size_t utf8_width(std::string_view text, size_t offset) {
  const auto byte = [&](size_t index) { return static_cast<unsigned char>(text[index]); };
  const unsigned char first = byte(offset);
  const size_t remaining = text.size() - offset;
  if (first < 0x80) { return 1; }
  if (first >= 0xc2 && first <= 0xdf && remaining >= 2 && (byte(offset + 1) & 0xc0) == 0x80) { return 2; }
  if (first >= 0xe0 && first <= 0xef && remaining >= 3 && (byte(offset + 1) & 0xc0) == 0x80 &&
      (byte(offset + 2) & 0xc0) == 0x80 && (first != 0xe0 || byte(offset + 1) >= 0xa0) &&
      (first != 0xed || byte(offset + 1) < 0xa0)) {
    return 3;
  }
  if (first >= 0xf0 && first <= 0xf4 && remaining >= 4 && (byte(offset + 1) & 0xc0) == 0x80 &&
      (byte(offset + 2) & 0xc0) == 0x80 && (byte(offset + 3) & 0xc0) == 0x80 &&
      (first != 0xf0 || byte(offset + 1) >= 0x90) && (first != 0xf4 || byte(offset + 1) <= 0x8f)) {
    return 4;
  }
  return 0;
}

std::string failure_message(std::string_view stderr_tail, int64_t signal, int64_t exit_code) {
  std::string_view last_line;
  size_t start = 0;
  while (start <= stderr_tail.size()) {
    const size_t end = stderr_tail.find('\n', start);
    std::string_view line = stderr_tail.substr(start, end == std::string_view::npos ? end : end - start);
    while (!line.empty() && std::isspace(static_cast<unsigned char>(line.front())) != 0) {
      line.remove_prefix(1);
    }
    while (!line.empty() && std::isspace(static_cast<unsigned char>(line.back())) != 0) {
      line.remove_suffix(1);
    }
    if (!line.empty()) { last_line = line; }
    if (end == std::string_view::npos) { break; }
    start = end + 1;
  }
  if (!last_line.empty()) {
    std::string message;
    for (size_t offset = 0; offset < last_line.size();) {
      const size_t width = utf8_width(last_line, offset);
      const std::string_view replacement = "\xef\xbf\xbd";
      const size_t count = width == 0 ? replacement.size() : width;
      if (message.size() + count > 200) { break; }
      if (width == 0) {
        message.append(replacement);
        ++offset;
      } else {
        message.append(last_line.substr(offset, width));
        offset += width;
      }
    }
    if (!message.empty()) { return message; }
  }
  if (signal > 0) { return "exit code " + std::to_string(128 + signal); }
  return "exit code " + std::to_string(exit_code);
}

void send_json(mndw::Socket &socket, mndw::json::Object value) {
  const std::string text = value.text();
  if (text.empty()) {
    std::fprintf(stderr, "could not encode a WebSocket message\n");
    return;
  }
  const mndw::Status status = socket.send_text(text);
  const mndw::Code code = static_cast<mndw::Code>(status.code());
  if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
    std::fprintf(stderr, "send WebSocket message: %s\n", status.name());
  }
}

void send_error(mndw::Socket &socket, std::string_view code, std::string_view message) {
  mndw::json::Object value;
  value.set("type", "error").set("code", code).set("message", message);
  send_json(socket, std::move(value));
}

void release_slot(Service &service, Session &session) {
  if (session.running) {
    session.running = false;
    session.stopping = false;
    --service.active_runs;
  }
}

mndw::json::Array line_values(const Session &session) {
  mndw::json::Array values;
  for (size_t index = 0; index < session.lines.size(); ++index) {
    mndw::json::Object line;
    line.set("n", index + 1).set("text", session.lines[index]);
    values.add(std::move(line));
  }
  return values;
}

void finish_run(Service &service, const std::shared_ptr<Session> &session, const mndw::Exit &exit) {
  const bool was_stopping = session->stopping;
  session->ticker.cancel();
  const int64_t duration = !was_stopping && exit.reason() == mndw::Exit::Reason::timeout
                               ? static_cast<int64_t>(service.run_timeout_ms)
                               : elapsed_ms(session->started);
  std::string_view status = "stopped";
  std::string message;
  if (!was_stopping && exit.reason() == mndw::Exit::Reason::timeout) {
    status = "timeout";
  } else if (!was_stopping && exit.reason() == mndw::Exit::Reason::exit) {
    if (exit.exit_code() == 0) {
      status = "completed";
    } else {
      status = "failed";
      message = failure_message(exit.stderr_tail(), exit.signal(), exit.exit_code());
    }
  }

  mndw::json::Object state;
  state.set("mode", session->mode)
      .set("status", status)
      .set("durationMs", duration)
      .set("lines", line_values(*session));
  if (!message.empty()) { state.set("message", message); }
  service.last = state.text();

  mndw::json::Object done;
  done.set("type", "done").set("status", status).set("lines", session->lines.size()).set("durationMs", duration);
  if (!message.empty()) { done.set("message", message); }
  release_slot(service, *session);
  send_json(session->socket, std::move(done));
  session->process = {};
}

void send_start_failure(Session &session, mndw::Code code) {
  if (code == mndw::Code::canceled || code == mndw::Code::closed) { return; }
  if (code == mndw::Code::busy || code == mndw::Code::limit) {
    send_error(session.socket, "BUSY", "A run is already active");
  } else {
    send_error(session.socket, "MISSING_TOOL", "The line program was not found");
  }
}

mndw::json::Doc read_message(const mndw::Message &message) {
  return message.is_text() ? mndw::json::Doc::parse(message.data()) : mndw::json::Doc{};
}

void read_events(Service &service, mndw::EventsSubscription subscription) {
  const mndw::Status status = subscription.next([&service, subscription](const mndw::EventsItem &item) mutable {
    switch (item.kind()) {
      case mndw::EventsItem::Kind::event: ++service.event_count; break;
      case mndw::EventsItem::Kind::resync: ++service.event_resyncs; break;
      case mndw::EventsItem::Kind::closed:
      case mndw::EventsItem::Kind::canceled:
        service.events_closed = true;
        return;
    }

    read_events(service, subscription);
  });
  if (!status.ok()) {
    service.events_error = status.name();
    std::fprintf(stderr, "events next failed: %s\n", status.name());
  }
}

void subscribe_events(mndw::Plugin &plugin, Service &service) {
  mndw::EventsSpec spec;
  spec.topics = {"wan"};
  spec.after = std::string("smoke-before");
  const mndw::Status status = plugin.events_subscribe(
      spec, [&plugin, &service](const mndw::Result &result, const mndw::EventsSubscription &subscription) {
        if (!result.ok()) {
          service.events_error = result.message();
          std::fprintf(stderr, "events subscribe failed: %.*s\n", static_cast<int>(result.message().size()),
                       result.message().data());
          return;
        }
        if (!service.notice_started) {
          service.notice_started = true;
          const mndw::NoticeSpec notice{
              .key = "smoke.cpp",
              .level = mndw::NoticeLevel::warning,
              .text = "Test notice from the plugin",
              .texts = {{"ru", "Проверочное сообщение от плагина"}},
          };
          const mndw::Status publish_status = plugin.events_publish(notice, [&service](const mndw::Result &published) {
            if (published.ok()) {
              service.notice_sent = true;
            } else {
              service.events_error = std::string(published.message());
            }
          });
          if (!publish_status.ok()) { service.events_error = publish_status.name(); }
        }
        read_events(service, subscription);
      });
  if (!status.ok()) {
    service.events_error = status.name();
    std::fprintf(stderr, "events subscribe failed: %s\n", status.name());
  }
}

void serve_stream(Service &service, mndw::Socket socket) {
  auto session = std::make_shared<Session>();
  session->socket = std::move(socket);
  session->socket.on_close([&service, session](const mndw::Closed &) {
    if (session->running) {
      session->stopping = true;
      const mndw::Status status = session->process.stop(0);
      const mndw::Code code = static_cast<mndw::Code>(status.code());
      if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
        std::fprintf(stderr, "stop process after WebSocket close: %s\n", status.name());
      }
    }
  });
  session->socket.on_message([&service, session](const mndw::Message &message) {
    const mndw::json::Doc document = read_message(message);
    if (!document.ok() || !document.root().is_object()) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }
    const mndw::json::Value root = document.root();
    const std::optional<std::string_view> type = root["type"].string();
    if (!type.has_value()) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }
    if (*type == "stop") {
      if (session->running) {
        session->stopping = true;
        const mndw::Status status = session->process.stop(0);
        const mndw::Code code = static_cast<mndw::Code>(status.code());
        if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
          std::fprintf(stderr, "stop process: %s\n", status.name());
        }
      }
      return;
    }
    const std::optional<std::string_view> mode = root["mode"].string();
    if (*type != "start" || !mode.has_value() || !valid_mode(*mode)) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }
    if (session->running || service.active_runs >= 2) {
      send_error(session->socket, "BUSY", "A run is already active");
      return;
    }

    session->mode.assign(*mode);
    session->lines.clear();
    session->running = true;
    session->stopping = false;
    ++service.active_runs;
    mndw::ProcessSpec spec;
    spec.path = service.program;
    spec.args = {session->mode};
    spec.stdout_mode = mndw::ProcessSpec::Stdout::lines;
    spec.timeout_ms = service.run_timeout_ms;
    spec.max_line_bytes = 4096;
    spec.window = 4096;
    spec.max_stderr_bytes = 4096;
    const mndw::Status status =
        session->socket.start(spec, [&service, session](const mndw::Result &result, mndw::Process process) {
          if (!result.ok()) {
            release_slot(service, *session);
            send_start_failure(*session, result.code());
            return;
          }
          session->process = process;
          session->started = Clock::now();
          ++service.total_runs;
          session->process.on_output([session](std::string_view line) {
            if (session->stopping) { return; }
            session->lines.emplace_back(line);
            mndw::json::Object value;
            value.set("type", "line").set("n", session->lines.size()).set("text", line);
            send_json(session->socket, std::move(value));
          });
          session->process.on_exit([&service, session](const mndw::Exit &exit) { finish_run(service, session, exit); });
          mndw::json::Object started;
          started.set("type", "started").set("mode", session->mode);
          send_json(session->socket, std::move(started));
          session->ticker = session->socket.every(1000, [session]() {
            mndw::json::Object tick;
            tick.set("type", "tick").set("elapsedMs", elapsed_ms(session->started));
            send_json(session->socket, std::move(tick));
          });
          if (session->stopping) { (void)session->process.stop(0); }
        });
    if (!status.ok()) {
      release_slot(service, *session);
      send_start_failure(*session, static_cast<mndw::Code>(status.code()));
    }
  });
}

}  // namespace

int main() {
  Service service;
  mndw::Plugin plugin;
  plugin.on_ready([&plugin, &service]() { subscribe_events(plugin, service); });
  plugin.on_hello([&service](const mndw::Hello &hello) {
    std::string error;
    if (!parse_arguments(hello.args(), hello.plugin_dir(), service, error)) {
      std::fprintf(stderr, "%s\n", error.c_str());
      return false;
    }
    return true;
  });
  plugin.http("state", [&service](mndw::Request &request) {
    mndw::json::Object body;
    body.set("uptimeSeconds", std::chrono::duration_cast<std::chrono::seconds>(Clock::now() - service.started).count())
        .set("activeRuns", service.active_runs)
        .set("totalRuns", service.total_runs)
        .set("eventCount", service.event_count)
        .set("eventResyncs", service.event_resyncs)
        .set("eventClosed", service.events_closed)
        .set("noticeSent", service.notice_sent)
        .set("eventsError", service.events_error);
    const auto rss = rss_kb();
    if (rss.has_value()) {
      body.set("rssKb", *rss);
    } else {
      body.set("rssKb", nullptr);
    }
    body.set_raw("last", service.last);
    const std::string text = body.text();
    const mndw::Status status =
        request.respond(200, {{"cache-control", "no-store"}, {"content-type", "application/json"}}, text);
    if (!status.ok()) { std::fprintf(stderr, "GET /state: %s\n", status.name()); }
  });
  plugin.websocket("stream", [&service](mndw::Socket socket) { serve_stream(service, std::move(socket)); });
  return plugin.run();
}
