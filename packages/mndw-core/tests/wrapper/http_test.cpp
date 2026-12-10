#include <stdexcept>
#include <utility>
#include <vector>

#include "check.hpp"

void http_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("http", plugin);
  wrapper_test::ready();

  size_t handled = 0;
  mndw::Reply deferred;
  mndw::Reply exception_reply;
  mndw::Reply cancel_reply;
  mndw::Reply released_reply;
  mndw::Reply first_open_reply;
  mndw::Reply second_open_reply;
  mndw::Status deferred_respond_status;
  bool canceled = false;
  bool first_open_canceled = false;
  bool cancel_capture_released = false;
  struct DropFlag {
    bool *flag;
    ~DropFlag() { *flag = true; }
  };
  std::unique_ptr<DropFlag> cancel_capture(new DropFlag{&cancel_capture_released});
  plugin.http("state", [&](mndw::Request &request) {
    ++handled;
    CHECK(request.id() == 1);
    CHECK(request.route() == "state");
    CHECK(request.method() == "POST");
    CHECK(request.query() == "limit=5&debug=1");
    CHECK(request.body() == R"({"limit":5})");
    CHECK(request.header("x-trace-id", 0) == "a");
    CHECK(request.header("x-trace-id", 1) == "b");
    CHECK(!request.header("x-trace-id", 2));
    std::vector<std::string> ordered;
    request.each_header([&](std::string_view name, std::string_view value) {
      ordered.emplace_back(std::string(name) + ":" + std::string(value));
    });
    CHECK(ordered == std::vector<std::string>(
                         {"content-length:11", "content-type:application/json", "x-trace-id:a", "x-trace-id:b"}));
    auto copied = request.headers();
    CHECK(copied.size() == 4);
    CHECK(copied[2].first == "x-trace-id");
    CHECK(copied[2].second == "a");
    CHECK(copied[3].second == "b");
    CHECK(request
              .respond(200, {{"x-reply", "1"}, {"content-type", "application/json"}, {"x-reply", "2"}},
                       R"({"activeRuns":0})")
              .ok());
    CHECK(copied[3].second == "b");
  });

  plugin.http("next", [](mndw::Request &request) { (void)request.respond(202, {}, "next"); });
  plugin.http("deferred", [&](mndw::Request &request) {
    deferred = request.defer();
    deferred_respond_status = request.respond(202, {}, "wrong path");
  });
  plugin.http("cancel", [&](mndw::Request &request) {
    // Keep a move-only Reply after the callback returns.
    cancel_reply = request.defer();
    cancel_reply.on_cancel([&]() { canceled = true; });
  });
  plugin.http("throw", [](mndw::Request &) { throw std::runtime_error("handler failed"); });
  plugin.http("again", [&](mndw::Request &request) {
    ++handled;
    (void)request.respond(204);
  });
  plugin.http("unanswered", [](mndw::Request &request) { (void)request.defer(); });
  plugin.http("unanswered-immediate", [](mndw::Request &) {});
  plugin.http("throw-after-defer", [&](mndw::Request &request) {
    exception_reply = request.defer();
    throw std::runtime_error("deferred handler failed");
  });
  plugin.http("replace", [&, value = std::string("first")](mndw::Request &request) {
    plugin.http("replace", [](mndw::Request &next) { (void)next.respond(202, {}, "second"); });
    CHECK(value == "first");
    (void)request.respond(201, {}, value);
  });
  plugin.http("simultaneous", [&](mndw::Request &request) {
    if (request.id() == 14) {
      first_open_reply = request.defer();
      first_open_reply.on_cancel([&]() { first_open_canceled = true; });
    } else {
      second_open_reply = request.defer();
    }
  });
  plugin.http("release-cancel", [&](mndw::Request &request) {
    released_reply = request.defer();
    released_reply.on_cancel([state = std::move(cancel_capture)]() { CHECK(state != nullptr); });
  });

  wrapper_test::feed(
      R"({"headers":{"content-length":["11"],"content-type":["application/json"],"x-trace-id":["a","b"]},"id":1,"method":"POST","op":"http.request","query":"limit=5\u0026debug=1","route":"state","t":"call"})",
      R"({"limit":5})");
  wrapper_test::pump();
  wrapper_test::expect_frame(
      R"({"headers":{"content-type":["application/json"],"x-reply":["1","2"]},"id":1,"status":200,"t":"ok"})",
      R"({"activeRuns":0})");

  wrapper_test::feed(R"({"id":2,"method":"GET","op":"http.request","query":"","route":"missing","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":2,"status":404,"t":"ok"})");
  wrapper_test::feed(R"({"id":3,"method":"GET","op":"http.request","query":"","route":"deferred","t":"call"})");
  wrapper_test::pump();
  CHECK(deferred_respond_status.code() == MNDW_E_STATE);
  wrapper_test::expect_no_output();
  mndw::Reply moved = std::move(deferred);
  mndw::Reply moved_twice = std::move(moved);
  CHECK(moved_twice.respond(201, {}, "later").ok());
  wrapper_test::expect_frame(R"({"id":3,"status":201,"t":"ok"})", "later");
  wrapper_test::feed(R"({"id":4,"method":"GET","op":"http.request","query":"","route":"next","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":4,"status":202,"t":"ok"})", "next");
  wrapper_test::feed(R"({"id":5,"method":"GET","op":"http.request","query":"","route":"throw","t":"call"})");
  const std::string exception_log = wrapper_test::capture_stderr([]() { wrapper_test::pump(); });
  CHECK(exception_log.find("handler failed") != std::string::npos);
  wrapper_test::expect_frame(R"({"id":5,"status":500,"t":"ok"})");
  wrapper_test::feed(R"({"id":6,"method":"GET","op":"http.request","query":"","route":"again","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":6,"status":204,"t":"ok"})");
  CHECK(handled == 2);
  wrapper_test::feed(R"({"id":7,"method":"GET","op":"http.request","query":"","route":"unanswered","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":7,"status":500,"t":"ok"})");
  wrapper_test::feed(
      R"({"id":10,"method":"GET","op":"http.request","query":"","route":"unanswered-immediate","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":10,"status":500,"t":"ok"})");
  wrapper_test::feed(
      R"({"id":11,"method":"GET","op":"http.request","query":"","route":"throw-after-defer","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":11,"status":500,"t":"ok"})");
  CHECK(exception_reply.respond(201).code() == MNDW_E_STATE);
  wrapper_test::feed(R"({"id":12,"method":"GET","op":"http.request","query":"","route":"replace","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":12,"status":201,"t":"ok"})", "first");
  wrapper_test::feed(R"({"id":13,"method":"GET","op":"http.request","query":"","route":"replace","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":13,"status":202,"t":"ok"})", "second");
  wrapper_test::feed(R"({"id":8,"method":"GET","op":"http.request","query":"","route":"cancel","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_no_output();
  wrapper_test::feed(R"({"id":8,"t":"cancel"})");
  wrapper_test::pump();
  CHECK(canceled && cancel_reply.canceled());
  wrapper_test::expect_frame(R"({"code":"canceled","id":8,"message":"request canceled","t":"err"})");
  CHECK(cancel_reply.respond(200).code() == MNDW_E_CANCELED);
  wrapper_test::expect_no_output();
  wrapper_test::feed(R"({"id":9,"method":"GET","op":"http.request","query":"","route":"release-cancel","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_no_output();
  CHECK(released_reply.respond(200).ok());
  wrapper_test::expect_frame(R"({"id":9,"status":200,"t":"ok"})");
  CHECK(cancel_capture_released);
  wrapper_test::feed(R"({"id":14,"method":"GET","op":"http.request","query":"","route":"simultaneous","t":"call"})");
  wrapper_test::feed(R"({"id":15,"method":"GET","op":"http.request","query":"","route":"simultaneous","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_no_output();
  wrapper_test::feed(R"({"id":15,"t":"cancel"})");
  wrapper_test::pump();
  CHECK(!first_open_canceled && second_open_reply.canceled());
  wrapper_test::expect_frame(R"({"code":"canceled","id":15,"message":"request canceled","t":"err"})");
  CHECK(first_open_reply.respond(202, {}, "still open").ok());
  wrapper_test::expect_frame(R"({"id":14,"status":202,"t":"ok"})", "still open");
  wrapper_test::end();
}
