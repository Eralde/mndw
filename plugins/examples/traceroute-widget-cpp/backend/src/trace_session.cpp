#include "trace_session.hpp"

#include "mndw_json.hpp"

#include <cstdio>
#include <memory>
#include <string>
#include <string_view>
#include <utility>

namespace traceroute {
namespace {

struct Session {
  mndw::Socket socket;
  bool running = false;
  bool stopping = false;
  std::string host;
  std::vector<Hop> hops;
  Service::Clock::time_point started{};
  mndw::Process process;
  mndw::Timer ticker;
};

int64_t elapsed_ms(Service::Clock::time_point since) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(Service::Clock::now() - since).count();
}

void report_status(const char *action, mndw::Status status) {
  const mndw::Code code = static_cast<mndw::Code>(status.code());

  if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
    std::fprintf(stderr, "traceroute-widget-cpp: %s: %s\n", action, status.name());
  }
}

void send_json(mndw::Socket &socket, mndw::json::Object value) {
  const std::string text = value.text();

  if (text.empty()) {
    std::fprintf(stderr, "traceroute-widget-cpp: could not encode a WebSocket message\n");
    return;
  }

  report_status("send WebSocket message", socket.send_text(text));
}

void send_error(mndw::Socket &socket, std::string_view code, std::string_view message) {
  mndw::json::Object value;
  value.set("type", "error").set("code", code).set("message", message);
  send_json(socket, std::move(value));
}

void release_slot(Service &service) { --service.active_runs; }

void finish_run(Service &service, const std::shared_ptr<Session> &session, const mndw::Exit &exit) {
  const bool was_stopping = session->stopping;
  session->ticker.cancel();
  release_slot(service);
  session->running = false;
  session->stopping = false;

  std::string_view status = "stopped";
  int64_t duration = elapsed_ms(session->started);
  std::string message;

  // A stop that races a natural exit or the deadline still reports stopped.
  if (!was_stopping && exit.reason() == mndw::Exit::Reason::timeout) {
    status = "timeout";
    // The test host's clock does not advance the guest's monotonic clock; report the process deadline.
    duration = static_cast<int64_t>(service.run_timeout_ms);
  } else if (!was_stopping && exit.reason() == mndw::Exit::Reason::exit) {
    if (exit.exit_code() == 0) {
      status = "completed";
    } else {
      status = "failed";
      message = failure_message(exit.stderr_tail(), exit.signal(), exit.exit_code());
    }
  }

  mndw::json::Object state;
  state.set("host", session->host)
      .set("status", status)
      .set("durationMs", duration)
      .set("hops", hops_json(session->hops));
  if (!message.empty()) { state.set("message", message); }
  const std::string state_json = state.text();

  if (state_json.empty()) {
    std::fprintf(stderr, "traceroute-widget-cpp: could not encode last run state\n");
  } else {
    service.last = state_json;
  }

  mndw::json::Object done;
  done.set("type", "done").set("status", status).set("hops", session->hops.size()).set("durationMs", duration);
  if (!message.empty()) { done.set("message", message); }
  send_json(session->socket, std::move(done));
  session->process = {};
}

void send_start_failure(Session &session, mndw::Code code) {
  if (code == mndw::Code::canceled || code == mndw::Code::closed) { return; }

  if (code == mndw::Code::busy || code == mndw::Code::limit) {
    send_error(session.socket, "BUSY", "Two traceroute runs are already active");
  } else {
    send_error(session.socket, "MISSING_TOOL", "The traceroute program cannot be started");
  }
}

void begin_run(Service &service, const std::shared_ptr<Session> &session, const TraceRequest &request) {
  session->host = request.host;
  session->hops.clear();
  session->running = true;
  session->stopping = false;
  ++service.active_runs;

  mndw::ProcessSpec spec;
  spec.path = service.program;
  spec.args = {"-n", "-q", "2", "-w", "1", "-m", std::to_string(request.max_hops), request.host};
  spec.stdout_mode = mndw::ProcessSpec::Stdout::lines;
  spec.timeout_ms = service.run_timeout_ms;
  spec.max_line_bytes = 64 * 1024;
  spec.max_stderr_bytes = 4096;
  const int max_hops = request.max_hops;

  const mndw::Status status =
      session->socket.start(spec, [&service, session, max_hops](const mndw::Result &result, mndw::Process process) {
        if (!result.ok()) {
          session->running = false;
          session->stopping = false;
          release_slot(service);
          send_start_failure(*session, result.code());
          return;
        }

        session->process = process;
        session->started = Service::Clock::now();
        ++service.total_runs;
        session->process.on_output([session](std::string_view line) {
          if (session->stopping) { return; }

          const auto hop = parse_line(line);
          if (!hop.has_value()) { return; }

          session->hops.push_back(*hop);
          send_json(session->socket, hop_event_json(*hop));
        });
        session->process.on_exit([&service, session](const mndw::Exit &exit) { finish_run(service, session, exit); });

        mndw::json::Object started;
        started.set("type", "started").set("host", session->host).set("maxHops", max_hops);
        send_json(session->socket, std::move(started));

        session->ticker = session->socket.every(1000, [session]() {
          mndw::json::Object tick;
          tick.set("type", "tick").set("elapsedMs", elapsed_ms(session->started));
          send_json(session->socket, std::move(tick));
        });

        if (session->stopping) { report_status("stop process", session->process.stop(0)); }
      });

  if (!status.ok()) {
    session->running = false;
    session->stopping = false;
    release_slot(service);
    send_start_failure(*session, static_cast<mndw::Code>(status.code()));
  }
}

}  // namespace

void serve_trace(Service &service, mndw::Socket socket) {
  auto session = std::make_shared<Session>();
  session->socket = std::move(socket);

  session->socket.on_message([&service, session](const mndw::Message &message) {
    const TraceRequest request = read_request(message.is_text(), message.data());

    if (request.kind == TraceRequest::Kind::invalid) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }

    if (request.kind == TraceRequest::Kind::stop) {
      if (session->running) {
        session->stopping = true;
        report_status("stop process", session->process.stop(0));
      }
      return;
    }

    if (session->running) {
      send_error(session->socket, "BUSY", "This connection already has a running trace");
      return;
    }

    if (service.active_runs >= 2) {
      send_error(session->socket, "BUSY", "Two traceroute runs are already active");
      return;
    }

    begin_run(service, session, request);
  });
}

}  // namespace traceroute
