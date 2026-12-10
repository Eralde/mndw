#include <memory>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <vector>

#include "check.hpp"

static_assert(!std::is_copy_constructible_v<mndw::Exit>);
static_assert(!std::is_copy_assignable_v<mndw::Exit>);
static_assert(static_cast<uint32_t>(mndw::ProcessSpec::Stdout::lines) == MNDW_STDOUT_LINES);
static_assert(static_cast<uint32_t>(mndw::ProcessSpec::Stdout::bytes) == MNDW_STDOUT_BYTES);
static_assert(static_cast<uint32_t>(mndw::ProcessSpec::Stdout::discard) == MNDW_STDOUT_DISCARD);

void process_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("process", plugin);
  wrapper_test::ready();

  mndw::ProcessSpec spec;
  spec.path = "echo";
  spec.stdout_mode = mndw::ProcessSpec::Stdout::bytes;
  spec.max_line_bytes = 512;
  spec.window = 65536;
  mndw::Process process;
  size_t exit_count = 0;
  CHECK(plugin
            .start(spec,
                   [&process, &exit_count](const mndw::Result &result, mndw::Process started) {
                     CHECK(result.ok());
                     process = started;
                     process.on_output([](std::string_view chunk) { CHECK(chunk == "abc" || chunk == "d"); });
                     process.on_exit([&exit_count](const mndw::Exit &closed) {
                       CHECK(closed.reason() == mndw::Exit::Reason::timeout);
                       CHECK(closed.exit_code() == -1 && closed.signal() == 15 && closed.dropped() == 3);
                       CHECK(closed.stderr_tail() == "last err");
                       ++exit_count;
                     });
                   })
            .ok());
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"maxLineBytes":512,"op":"process.start","path":"echo","scope":"plugin","stdout":"bytes","t":"call","window":65536})");
  wrapper_test::feed(R"({"id":1,"pid":25,"sid":70,"t":"ok"})");
  wrapper_test::pump();
  CHECK(process.sid() == 70 && process.pid() == 25);

  CHECK(process.stop(0).ok());
  CHECK(process.signal(mndw::Signal::kill).ok());
  CHECK(process.stop().ok());
  CHECK(process.signal(mndw::Signal::term).ok());
  wrapper_test::expect_frame(R"({"graceMs":0,"id":2,"op":"process.stop","sid":70,"t":"call"})");
  wrapper_test::expect_frame(R"({"id":3,"name":"KILL","op":"process.signal","sid":70,"t":"call"})");
  wrapper_test::expect_frame(R"({"id":4,"op":"process.stop","sid":70,"t":"call"})");
  wrapper_test::expect_frame(R"({"id":5,"name":"TERM","op":"process.signal","sid":70,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::feed(R"({"id":3,"t":"ok"})");
  wrapper_test::feed(R"({"id":4,"t":"ok"})");
  wrapper_test::feed(R"({"id":5,"t":"ok"})");
  wrapper_test::pump();

  wrapper_test::feed(R"({"sid":70,"t":"data"})", "abc");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":67,"sid":70,"t":"credit"})");
  wrapper_test::feed(R"({"sid":70,"t":"data"})", "d");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":65,"sid":70,"t":"credit"})");
  wrapper_test::feed(R"({"dropped":3,"reason":"timeout","sid":70,"signal":15,"t":"close"})", "last err");
  wrapper_test::pump();
  CHECK(exit_count == 1);
  CHECK(process.stop().code() == MNDW_E_CLOSED);
  CHECK(process.signal(mndw::Signal::term).code() == MNDW_E_CLOSED);
  wrapper_test::expect_no_output();
  wrapper_test::feed(R"({"dropped":3,"reason":"timeout","sid":70,"signal":15,"t":"close"})", "last err");
  wrapper_test::pump();
  CHECK(exit_count == 1);
  wrapper_test::end();

  mndw::Plugin failed_start;
  wrapper_test::begin("failed process start", failed_start);
  wrapper_test::ready();
  mndw::ProcessSpec denied_spec;
  denied_spec.path = "denied";
  size_t failed_callback_count = 0;
  mndw::Process failed_process;
  CHECK(failed_start
            .start(denied_spec,
                   [&failed_callback_count, &failed_process](const mndw::Result &result, mndw::Process started) {
                     CHECK(!result.ok() && result.code() == mndw::Code::permission);
                     CHECK(result.message() == "execution denied");
                     failed_process = started;
                     ++failed_callback_count;
                   })
            .ok());
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.start","path":"denied","scope":"plugin","stdout":"lines","t":"call"})");
  wrapper_test::feed(R"({"code":"permission","id":1,"message":"execution denied","t":"err"})");
  wrapper_test::pump();
  CHECK(failed_callback_count == 1 && failed_process.sid() == 0);
  CHECK(failed_process.pid() == 0);
  CHECK(failed_process.stop().code() == MNDW_E_CLOSED);
  CHECK(failed_process.signal(mndw::Signal::term).code() == MNDW_E_CLOSED);
  wrapper_test::expect_no_output();
  wrapper_test::end();

  mndw::Plugin socket_scope;
  wrapper_test::begin("socket process scope", socket_scope);
  wrapper_test::ready();
  mndw::ProcessSpec child_spec;
  child_spec.path = "child";
  mndw::Process child;
  size_t canceled_exit_count = 0;
  socket_scope.websocket("scope", [&](mndw::Socket socket) {
    CHECK(socket
              .start(child_spec,
                     [&child, &canceled_exit_count](const mndw::Result &result, mndw::Process started) {
                       CHECK(result.ok());
                       child = started;
                       child.on_exit([&canceled_exit_count](const mndw::Exit &closed) {
                         CHECK(closed.reason() == mndw::Exit::Reason::canceled);
                         ++canceled_exit_count;
                       });
                     })
              .ok());
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"scope","sid":81,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.start","path":"child","scope":{"sid":81},"stdout":"lines","t":"call"})");
  wrapper_test::feed(R"({"id":1,"pid":9,"sid":82,"t":"ok"})");
  wrapper_test::pump();
  CHECK(child.sid() == 82);
  wrapper_test::feed(R"({"code":1000,"sid":81,"t":"close"})");
  wrapper_test::feed(R"({"reason":"canceled","sid":82,"t":"close"})");
  wrapper_test::pump();
  CHECK(canceled_exit_count == 1);
  wrapper_test::end();

  mndw::Plugin reply_scope;
  wrapper_test::begin("reply process scope", reply_scope);
  wrapper_test::ready();
  mndw::Reply reply;
  mndw::Process request_process;
  reply_scope.http("process", [&](mndw::Request &request) {
    reply = request.defer();
    CHECK(reply
              .start(child_spec,
                     [&request_process](const mndw::Result &result, mndw::Process started) {
                       CHECK(result.ok());
                       request_process = started;
                     })
              .ok());
  });
  wrapper_test::feed(R"({"id":14,"method":"GET","op":"http.request","query":"","route":"process","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.start","path":"child","scope":{"call":14},"stdout":"lines","t":"call"})");
  wrapper_test::feed(R"({"id":1,"pid":10,"sid":83,"t":"ok"})");
  wrapper_test::pump();
  CHECK(request_process.sid() == 83);
  CHECK(reply.respond(200).ok());
  wrapper_test::expect_frame(R"({"id":14,"status":200,"t":"ok"})");
  wrapper_test::end();

  mndw::Plugin ended;
  wrapper_test::begin("ended process", ended);
  wrapper_test::ready();
  mndw::ProcessSpec end_spec;
  end_spec.path = "end";
  mndw::Process ended_process;
  size_t ended_exit_count = 0;
  CHECK(ended
            .start(end_spec,
                   [&ended_process, &ended_exit_count](const mndw::Result &result, mndw::Process started) {
                     CHECK(result.ok());
                     ended_process = started;
                     ended_process.on_exit([&ended_exit_count](const mndw::Exit &closed) {
                       CHECK(closed.reason() == mndw::Exit::Reason::ended);
                       CHECK(closed.exit_code() == -1 && closed.stderr_tail().empty());
                       ++ended_exit_count;
                     });
                   })
            .ok());
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.start","path":"end","scope":"plugin","stdout":"lines","t":"call"})");
  wrapper_test::feed(R"({"id":1,"pid":11,"sid":84,"t":"ok"})");
  wrapper_test::pump();
  CHECK(mndw_core_end(ended.core()) == MNDW_OK);
  wrapper_test::pump();
  CHECK(ended_exit_count == 1);
  wrapper_test::end();

  mndw::Plugin throwing_output;
  wrapper_test::begin("process output exception", throwing_output);
  wrapper_test::ready();
  mndw::Process output_process;
  size_t output_exit_count = 0;
  mndw::ProcessSpec output_spec;
  output_spec.path = "output";
  CHECK(throwing_output
            .start(output_spec,
                   [&output_process, &output_exit_count](const mndw::Result &result, mndw::Process started) {
                     CHECK(result.ok());
                     output_process = started;
                     output_process.on_output([](std::string_view) { throw std::runtime_error("output failed"); });
                     output_process.on_exit([&output_exit_count](const mndw::Exit &closed) {
                       CHECK(closed.reason() == mndw::Exit::Reason::exit);
                       ++output_exit_count;
                     });
                   })
            .ok());
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.start","path":"output","scope":"plugin","stdout":"lines","t":"call"})");
  wrapper_test::feed(R"({"id":1,"pid":31,"sid":85,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"sid":85,"t":"data"})", "x");
  const std::string output_exception_log = wrapper_test::capture_stderr([]() { wrapper_test::pump(); });
  CHECK(output_exception_log.find("output failed") != std::string::npos);
  wrapper_test::expect_frame(R"({"bytes":65,"sid":85,"t":"credit"})");
  wrapper_test::expect_frame(R"({"id":2,"op":"process.stop","sid":85,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::feed(R"({"exitCode":0,"reason":"exit","sid":85,"t":"close"})");
  wrapper_test::pump();
  CHECK(output_exit_count == 1);
  wrapper_test::feed(R"({"exitCode":0,"reason":"exit","sid":85,"t":"close"})");
  wrapper_test::pump();
  CHECK(output_exit_count == 1);
  wrapper_test::end();

  auto test_process_callback_lifetime = [](bool ended_by_plugin) {
    mndw::Plugin scoped;
    wrapper_test::begin(ended_by_plugin ? "process callback capture at END" : "process callback capture at close",
                        scoped);
    wrapper_test::ready();
    auto captured = std::make_shared<mndw::Process>();
    std::weak_ptr<mndw::Process> lifetime = captured;
    size_t callback_exit_count = 0;
    mndw::ProcessSpec lifetime_spec;
    lifetime_spec.path = "lifetime";
    CHECK(scoped
              .start(lifetime_spec,
                     [captured, &callback_exit_count](const mndw::Result &result, mndw::Process started) {
                       CHECK(result.ok());
                       *captured = started;
                       captured->on_output([captured](std::string_view) { CHECK(captured->sid() == 86); });
                       captured->on_exit([captured, &callback_exit_count](const mndw::Exit &) {
                         CHECK(captured->sid() == 86);
                         ++callback_exit_count;
                       });
                     })
              .ok());
    wrapper_test::expect_frame(
        R"({"args":[],"id":1,"op":"process.start","path":"lifetime","scope":"plugin","stdout":"lines","t":"call"})");
    wrapper_test::feed(R"({"id":1,"pid":32,"sid":86,"t":"ok"})");
    wrapper_test::pump();
    captured.reset();
    CHECK(!lifetime.expired());
    wrapper_test::feed(R"({"sid":86,"t":"data"})", "x");
    wrapper_test::pump();
    wrapper_test::expect_frame(R"({"bytes":65,"sid":86,"t":"credit"})");
    if (ended_by_plugin) {
      CHECK(mndw_core_end(scoped.core()) == MNDW_OK);
    } else {
      wrapper_test::feed(R"({"exitCode":0,"reason":"exit","sid":86,"t":"close"})");
    }
    wrapper_test::pump();
    CHECK(callback_exit_count == 1 && lifetime.expired());
    wrapper_test::end();
  };
  test_process_callback_lifetime(false);
  test_process_callback_lifetime(true);

  mndw::Plugin throwing_start;
  wrapper_test::begin("process start callback exception", throwing_start);
  wrapper_test::ready();
  size_t throwing_start_exit_count = 0;
  mndw::ProcessSpec throwing_start_spec;
  throwing_start_spec.path = "throw-start";
  CHECK(throwing_start
            .start(throwing_start_spec,
                   [&throwing_start_exit_count](const mndw::Result &result, mndw::Process started) {
                     CHECK(result.ok() && started.sid() == 87);
                     started.on_exit([&throwing_start_exit_count](const mndw::Exit &) { ++throwing_start_exit_count; });
                     throw std::runtime_error("start callback failed");
                   })
            .ok());
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.start","path":"throw-start","scope":"plugin","stdout":"lines","t":"call"})");
  wrapper_test::feed(R"({"id":1,"pid":33,"sid":87,"t":"ok"})");
  const std::string start_exception_log = wrapper_test::capture_stderr([]() { wrapper_test::pump(); });
  CHECK(start_exception_log.find("start callback failed") != std::string::npos);
  wrapper_test::expect_frame(R"({"id":2,"op":"process.stop","sid":87,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::feed(R"({"exitCode":0,"reason":"exit","sid":87,"t":"close"})");
  wrapper_test::pump();
  CHECK(throwing_start_exit_count == 1);
  wrapper_test::end();
}
