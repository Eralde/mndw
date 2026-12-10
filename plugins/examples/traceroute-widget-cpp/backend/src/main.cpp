#include "mndw.hpp"
#include "mndw_json.hpp"
#include "trace_session.hpp"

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

constexpr uint64_t default_run_timeout_ms = 90'000;
// Keep seconds * 1000 within the host's signed int64 millisecond deadline.
constexpr uint64_t max_run_timeout_seconds = 9'223'372'037;

bool parse_arguments(const std::vector<std::string> &arguments, std::string_view plugin_dir,
                     traceroute::Service &service, std::string &error) {
  service.program = "traceroute";
  service.run_timeout_ms = default_run_timeout_ms;

  for (size_t index = 0; index < arguments.size(); ++index) {
    const std::string &argument = arguments[index];
    const std::string_view argument_view(argument);
    const size_t equals = argument.find('=');
    const std::string_view name = argument_view.substr(0, equals);
    std::string_view value;

    if (equals != std::string::npos) {
      value = argument_view.substr(equals + 1);
    } else if (name == "--traceroute" || name == "--run-timeout") {
      if (++index >= arguments.size()) {
        error = std::string(name) + " requires a value";
        return false;
      }

      value = arguments[index];
    }

    if (name == "--traceroute") {
      if (value.empty()) {
        error = "--traceroute requires a non-empty path";
        return false;
      }

      service.program.assign(value);
      if (value.find('/') != std::string_view::npos && value.front() != '/' && !plugin_dir.empty()) {
        service.program = std::string(plugin_dir) + "/" + service.program;
      }
    } else if (name == "--run-timeout") {
      uint64_t seconds = 0;

      if (!traceroute::is_decimal(value)) {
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

int64_t uptime_seconds(const traceroute::Service &service) {
  return std::chrono::duration_cast<std::chrono::seconds>(traceroute::Service::Clock::now() - service.started).count();
}

}  // namespace

int main() {
  traceroute::Service service;
  mndw::Plugin plugin;

  plugin.on_hello([&service](const mndw::Hello &hello) {
    std::string error;

    if (!parse_arguments(hello.args(), hello.plugin_dir(), service, error)) {
      std::fprintf(stderr, "traceroute-widget-cpp: %s\n", error.c_str());
      return false;
    }

    return true;
  });

  plugin.http("state", [&service](mndw::Request &request) {
    mndw::json::Object body;
    body.set("uptimeSeconds", uptime_seconds(service))
        .set("activeRuns", service.active_runs)
        .set("totalRuns", service.total_runs);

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

    if (!status.ok()) { std::fprintf(stderr, "traceroute-widget-cpp: GET /state: %s\n", status.name()); }
  });

  plugin.websocket("trace", [&service](mndw::Socket socket) { traceroute::serve_trace(service, std::move(socket)); });

  return plugin.run();
}
