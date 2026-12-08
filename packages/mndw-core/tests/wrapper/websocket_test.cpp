#include "check.hpp"

#include <stdexcept>

void websocket_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("websocket", plugin);
  wrapper_test::ready();

  mndw::Socket accepted;
  plugin.websocket("echo", [&](mndw::Socket socket) { accepted = socket; });
  plugin.websocket("window", [&](mndw::Socket socket) { accepted = socket; }, 65536);
  plugin.websocket_offer("manual", [](mndw::Offer &offer) {
    CHECK(offer.route() == "manual");
    CHECK(offer.query() == "mode=fast");
    CHECK(offer.protocol() == "chat, json");
    CHECK(offer.header("x-auth", 0) == "token");
    CHECK(offer.refuse(403, "no access").ok());
  });
  plugin.websocket_offer("abandoned", [](mndw::Offer &) {});
  int replaced = 0;
  plugin.websocket("replace", [&](mndw::Socket socket) {
    ++replaced;
    accepted = socket;
    plugin.websocket("replace", [&](mndw::Socket next) {
      ++replaced;
      accepted = next;
    });
  });
  plugin.websocket("throws", [](mndw::Socket) { throw std::runtime_error("socket callback failed"); });
  plugin.websocket("capture", [&](mndw::Socket socket) {
    accepted = socket;
    mndw::ProcessSpec spec;
    spec.path = "echo";
    CHECK(socket.capture(spec, [](const mndw::Capture &result) { CHECK(result.ok()); }).ok());
  });

  wrapper_test::feed(
      R"({"headers":{"x-auth":["token"]},"id":1,"op":"ws.open","protocol":"chat, json","query":"mode=fast","route":"manual","sid":11,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"code":"not_permitted","id":1,"message":"no access","status":403,"t":"err"})");

  wrapper_test::feed(R"({"id":2,"op":"ws.open","protocol":"","query":"","route":"echo","sid":12,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":2,"t":"ok"})");
  CHECK(accepted.sid() == 12 && accepted.open());

  wrapper_test::feed(R"({"id":3,"op":"ws.open","protocol":"","query":"","route":"window","sid":13,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":3,"t":"ok","window":65536})");
  CHECK(accepted.sid() == 13 && accepted.open());

  wrapper_test::feed(R"({"id":4,"op":"ws.open","protocol":"","query":"","route":"missing","sid":14,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"code":"not_permitted","id":4,"message":"","status":404,"t":"err"})");
  wrapper_test::feed(R"({"id":5,"op":"ws.open","protocol":"","query":"","route":"abandoned","sid":15,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"code":"not_permitted","id":5,"message":"","status":503,"t":"err"})");
  wrapper_test::feed(R"({"id":6,"op":"ws.open","protocol":"","query":"","route":"replace","sid":16,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":6,"t":"ok"})");
  wrapper_test::feed(R"({"id":7,"op":"ws.open","protocol":"","query":"","route":"replace","sid":17,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":7,"t":"ok"})");
  CHECK(replaced == 2);
  wrapper_test::feed(R"({"id":8,"op":"ws.open","protocol":"","query":"","route":"throws","sid":18,"t":"call"})");
  const std::string ws_exception_log = wrapper_test::capture_stderr([]() { wrapper_test::pump(); });
  CHECK(ws_exception_log.find("socket callback failed") != std::string::npos);
  wrapper_test::expect_frame(R"({"id":8,"t":"ok"})");
  wrapper_test::expect_frame(R"({"code":1011,"sid":18,"t":"close"})");
  wrapper_test::end();

  mndw::Plugin capture_plugin;
  wrapper_test::begin("socket capture", capture_plugin);
  wrapper_test::ready();
  mndw::Socket socket;
  capture_plugin.websocket("capture", [&](mndw::Socket opened) { socket = opened; });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"capture","sid":21,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  CHECK(socket.sid() == 21 && socket.open());
  mndw::ProcessSpec spec;
  spec.path = "echo";
  CHECK(socket.capture(spec, [](const mndw::Capture &result) { CHECK(result.ok()); }).ok());
  wrapper_test::expect_frame(
      R"({"args":[],"id":1,"op":"process.capture","path":"echo","scope":{"sid":21},"t":"call"})");
  wrapper_test::feed(R"({"id":1,"sid":22,"t":"ok"})");
  wrapper_test::pump();
  int socket_timer_fired = 0;
  mndw::Timer socket_timer = socket.after(10, [&]() { ++socket_timer_fired; });
  CHECK(socket_timer.active());
  wrapper_test::expect_frame(R"({"afterMs":10,"everyMs":0,"id":2,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"code":1000,"sid":21,"t":"close"})");
  wrapper_test::pump();
  CHECK(!socket.open() && !socket_timer.active());
  wrapper_test::expect_frame(R"({"id":3,"op":"timer.cancel","t":"call","timerId":1})");
  wrapper_test::feed(R"({"atMs":6,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(socket_timer_fired == 0);
  wrapper_test::feed(R"({"cancelled":true,"id":3,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::end();

  mndw::Plugin canceled;
  wrapper_test::begin("canceled offer", canceled);
  wrapper_test::ready();
  mndw::Socket race;
  canceled.websocket("race", [&](mndw::Socket opened) { race = opened; });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"race","sid":31,"t":"call"})");
  wrapper_test::feed(R"({"id":1,"t":"cancel"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"code":"canceled","id":1,"message":"request canceled","t":"err"})");
  wrapper_test::expect_no_output();
  CHECK(race.sid() == 31 && !race.open());
  wrapper_test::end();

  mndw::Plugin timer_scope;
  wrapper_test::begin("socket timer scope", timer_scope);
  wrapper_test::ready();
  mndw::Socket timer_socket;
  timer_scope.websocket("timer-scope", [&](mndw::Socket opened) { timer_socket = opened; });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"timer-scope","sid":41,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  for (uint64_t index = 0; index < 3; ++index) {
    mndw::Timer timer = timer_socket.after(1, []() {});
    CHECK(mndw::detail::TestAccess::scoped_timer_count(timer_socket) == 1);
    const uint64_t call_id = index + 1;
    const uint64_t timer_id = index + 1;
    const std::string set_header = R"({"afterMs":1,"everyMs":0,"id":)" + std::to_string(call_id) +
                                   R"(,"op":"timer.set","t":"call","timerId":)" + std::to_string(timer_id) + "}";
    wrapper_test::expect_frame(set_header);
    wrapper_test::feed(R"({"id":)" + std::to_string(call_id) + R"(,"t":"ok"})");
    wrapper_test::pump();
    wrapper_test::feed(R"({"atMs":1,"t":"timer","timerId":)" + std::to_string(timer_id) + "}");
    wrapper_test::pump();
  }
  wrapper_test::end();
}
