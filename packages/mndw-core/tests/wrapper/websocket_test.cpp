#include "check.hpp"

#include <algorithm>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

static_assert(!std::is_copy_constructible_v<mndw::Message>);
static_assert(!std::is_copy_assignable_v<mndw::Message>);

void websocket_test() {
  const std::pair<mndw::Closed::By, const char *> close_names[] = {
      {mndw::Closed::By::host, "host"},         {mndw::Closed::By::self, "self"},
      {mndw::Closed::By::canceled, "canceled"}, {mndw::Closed::By::shutdown, "shutdown"},
      {mndw::Closed::By::ended, "ended"},
  };
  for (const auto &[value, expected] : close_names) {
    CHECK(std::string_view(mndw::name(value)) == expected);
  }

  const std::pair<mndw::Exit::Reason, const char *> exit_names[] = {
      {mndw::Exit::Reason::exit, "exit"},
      {mndw::Exit::Reason::timeout, "timeout"},
      {mndw::Exit::Reason::canceled, "canceled"},
      {mndw::Exit::Reason::ended, "ended"},
  };
  for (const auto &[value, expected] : exit_names) {
    CHECK(std::string_view(mndw::name(value)) == expected);
  }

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
  mndw::Closed::By race_close_by = mndw::Closed::By::host;
  uint32_t race_close_code = 0;
  size_t race_close_count = 0;
  canceled.websocket("race", [&](mndw::Socket opened) {
    race = opened;
    opened.on_close([&](const mndw::Closed &closed) {
      race_close_by = closed.by();
      race_close_code = closed.code();
      ++race_close_count;
    });
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"race","sid":31,"t":"call"})");
  wrapper_test::feed(R"({"id":1,"t":"cancel"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"code":"canceled","id":1,"message":"request canceled","t":"err"})");
  wrapper_test::expect_no_output();
  CHECK(race.sid() == 31 && !race.open());
  CHECK(race_close_by == mndw::Closed::By::canceled && race_close_code == 1006 && race_close_count == 1);
  wrapper_test::end();

  mndw::Plugin messages;
  wrapper_test::begin("WebSocket messages", messages);
  wrapper_test::ready();
  mndw::Socket message_socket;
  size_t message_count = 0;
  size_t close_count = 0;
  messages.websocket("messages", [&](mndw::Socket opened) {
    message_socket = opened;
    opened.on_message([&](const mndw::Message &message) {
      CHECK(message.is_text());
      CHECK(message.data() == "hello");
      ++message_count;
    });
    opened.on_close([&](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::host);
      CHECK(closed.code() == 1001);
      ++close_count;
    });
    CHECK(opened.send_text("greeting").ok());
    CHECK(opened.send_binary(std::string_view("\0\xff", 2)).ok());
    CHECK(messages.queued_bytes() > 0);
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"messages","sid":51,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::expect_frame(R"({"kind":"text","sid":51,"t":"data"})", "greeting");
  wrapper_test::expect_frame(R"({"kind":"binary","sid":51,"t":"data"})", std::string_view("\0\xff", 2));
  wrapper_test::feed(R"({"kind":"text","sid":51,"t":"data"})", "hello");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":69,"sid":51,"t":"credit"})");
  wrapper_test::feed(R"({"code":1001,"sid":51,"t":"close"})");
  wrapper_test::pump();
  CHECK(message_count == 1 && close_count == 1 && !message_socket.open());
  wrapper_test::feed(R"({"code":1001,"sid":51,"t":"close"})");
  wrapper_test::pump();
  CHECK(close_count == 1);
  wrapper_test::end();

  mndw::Plugin self_closing;
  wrapper_test::begin("WebSocket self close", self_closing);
  wrapper_test::ready();
  bool in_message_callback = false;
  size_t callback_close_count = 0;
  mndw::Status close_status;
  mndw::Status send_after_close_status;
  self_closing.websocket("self", [&](mndw::Socket opened) {
    opened.on_close([&](const mndw::Closed &closed) {
      CHECK(!in_message_callback);
      CHECK(closed.by() == mndw::Closed::By::self);
      CHECK(closed.code() == 1000);
      ++callback_close_count;
    });
    opened.on_message([&, opened](const mndw::Message &) mutable {
      in_message_callback = true;
      close_status = opened.close(1000, "done");
      send_after_close_status = opened.send_text("late");
      in_message_callback = false;
    });
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"self","sid":52,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::feed(R"({"kind":"text","sid":52,"t":"data"})", "x");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":65,"sid":52,"t":"credit"})");
  wrapper_test::expect_frame(R"({"code":1000,"reason":"done","sid":52,"t":"close"})");
  CHECK(close_status.ok() && send_after_close_status.code() == MNDW_E_CLOSED);
  CHECK(callback_close_count == 1);
  wrapper_test::feed(R"({"code":1000,"sid":52,"t":"close"})");
  wrapper_test::pump();
  CHECK(callback_close_count == 1);
  wrapper_test::end();

  mndw::Plugin own_timer_scope;
  wrapper_test::begin("socket timers at plugin close", own_timer_scope);
  wrapper_test::ready();
  mndw::Socket own_timer_socket;
  mndw::Timer own_timer;
  int own_timer_fired = 0;
  own_timer_scope.websocket("own-timer", [&](mndw::Socket opened) {
    own_timer_socket = opened;
    own_timer = opened.every(100, [&own_timer_fired]() { ++own_timer_fired; });
    opened.on_message([opened](const mndw::Message &) mutable { CHECK(opened.close(1000).ok()); });
    opened.on_close([&own_timer](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::self && !own_timer.active());
    });
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"own-timer","sid":65,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":1,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"kind":"text","sid":65,"t":"data"})", "close");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":69,"sid":65,"t":"credit"})");
  wrapper_test::expect_frame(R"({"id":2,"op":"timer.cancel","t":"call","timerId":1})");
  wrapper_test::expect_frame(R"({"code":1000,"sid":65,"t":"close"})");
  CHECK(!own_timer.active());
  wrapper_test::feed(R"({"cancelled":true,"id":2,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"atMs":100,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(own_timer_fired == 0 && !own_timer_socket.open());
  wrapper_test::end();

  mndw::Plugin outside_shutdown;
  wrapper_test::begin("outside-dispatch close before shutdown", outside_shutdown);
  wrapper_test::ready();
  mndw::Socket shutdown_socket;
  std::vector<std::string> shutdown_order;
  outside_shutdown.websocket("outside", [&](mndw::Socket opened) {
    shutdown_socket = opened;
    opened.on_close([&shutdown_order](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::self);
      shutdown_order.emplace_back("close");
    });
  });
  outside_shutdown.on_shutdown([&shutdown_order](int64_t) { shutdown_order.emplace_back("shutdown"); });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"outside","sid":64,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  CHECK(shutdown_socket.close(1000).ok());
  wrapper_test::expect_frame(R"({"code":1000,"sid":64,"t":"close"})");
  CHECK(shutdown_order.empty());
  wrapper_test::feed(R"({"deadlineMs":5000,"t":"shutdown"})");
  wrapper_test::pump();
  CHECK(shutdown_order == std::vector<std::string>({"close", "shutdown"}));
  wrapper_test::end();

  mndw::Plugin outside_request;
  wrapper_test::begin("outside-dispatch close before request", outside_request);
  wrapper_test::ready();
  mndw::Socket request_socket;
  std::vector<std::string> request_order;
  outside_request.websocket("outside", [&](mndw::Socket opened) {
    request_socket = opened;
    opened.on_close([&request_order](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::self);
      request_order.emplace_back("close");
    });
  });
  outside_request.http("request", [&request_order](mndw::Request &request) {
    request_order.emplace_back("request");
    CHECK(request.respond(200, {}, "ok").ok());
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"outside","sid":65,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  CHECK(request_socket.close(1000).ok());
  wrapper_test::expect_frame(R"({"code":1000,"sid":65,"t":"close"})");
  CHECK(request_order.empty());
  wrapper_test::feed(R"({"id":2,"method":"GET","op":"http.request","query":"","route":"request","t":"call"})");
  wrapper_test::pump();
  CHECK(request_order == std::vector<std::string>({"close", "request"}));
  wrapper_test::expect_frame(R"({"id":2,"status":200,"t":"ok"})", "ok");
  wrapper_test::end();

  mndw::Plugin socket_equality;
  wrapper_test::begin("Socket equality", socket_equality);
  wrapper_test::ready();
  mndw::Socket first_socket;
  mndw::Socket second_socket;
  socket_equality.websocket("first", [&first_socket](mndw::Socket opened) { first_socket = opened; });
  socket_equality.websocket("second", [&second_socket](mndw::Socket opened) { second_socket = opened; });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"first","sid":66,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"op":"ws.open","protocol":"","query":"","route":"second","sid":67,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::expect_frame(R"({"id":2,"t":"ok"})");
  const mndw::Socket first_copy = first_socket;
  CHECK(first_socket == first_copy);
  CHECK(first_socket != second_socket);
  CHECK(second_socket != first_copy);
  std::vector<mndw::Socket> socket_list{first_socket, second_socket};
  CHECK(std::find(socket_list.begin(), socket_list.end(), first_copy) != socket_list.end());
  const mndw::Socket empty_socket;
  const mndw::Socket another_empty_socket;
  CHECK(empty_socket == another_empty_socket);
  CHECK(empty_socket != first_socket);
  wrapper_test::end();

  mndw::Plugin room;
  wrapper_test::begin("room close callbacks are deferred", room);
  wrapper_test::ready();
  std::vector<mndw::Socket> members;
  size_t room_close_count = 0;
  bool room_close_started = false;
  room.websocket("room", [&](mndw::Socket opened) {
    members.push_back(opened);
    opened.on_close([&, sid = opened.sid()](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::self && closed.code() == 1000);
      ++room_close_count;
      members.erase(std::remove_if(members.begin(), members.end(),
                                   [sid](const mndw::Socket &member) { return member.sid() == sid; }),
                    members.end());
      if (sid == 61 && !room_close_started) {
        room_close_started = true;
        std::vector<mndw::Socket> remaining = members;
        for (mndw::Socket member : remaining) {
          const size_t before = room_close_count;
          CHECK(member.close(1000).ok());
          CHECK(room_close_count == before);
        }
      }
    });
    if (opened.sid() == 61) {
      opened.on_message([opened](const mndw::Message &) mutable { CHECK(opened.close(1000).ok()); });
    }
  });
  for (uint64_t index = 0; index < 3; ++index) {
    const uint64_t id = index + 1;
    const uint64_t sid = index + 61;
    wrapper_test::feed(R"({"id":)" + std::to_string(id) +
                       R"(,"op":"ws.open","protocol":"","query":"","route":"room","sid":)" + std::to_string(sid) +
                       R"(,"t":"call"})");
  }
  wrapper_test::pump();
  for (uint64_t id = 1; id <= 3; ++id) {
    wrapper_test::expect_frame(R"({"id":)" + std::to_string(id) + R"(,"t":"ok"})");
  }
  wrapper_test::feed(R"({"kind":"text","sid":61,"t":"data"})", "close-room");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":74,"sid":61,"t":"credit"})");
  wrapper_test::expect_frame(R"({"code":1000,"sid":61,"t":"close"})");
  wrapper_test::expect_frame(R"({"code":1000,"sid":62,"t":"close"})");
  wrapper_test::expect_frame(R"({"code":1000,"sid":63,"t":"close"})");
  CHECK(room_close_count == 3 && members.empty());
  wrapper_test::end();

  mndw::Plugin throwing_message;
  wrapper_test::begin("WebSocket message exception", throwing_message);
  wrapper_test::ready();
  size_t exception_close_count = 0;
  throwing_message.websocket("throws-message", [&](mndw::Socket opened) {
    opened.on_close([&](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::self && closed.code() == 1011);
      ++exception_close_count;
    });
    opened.on_message([](const mndw::Message &) { throw std::runtime_error("message callback failed"); });
  });
  wrapper_test::feed(
      R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"throws-message","sid":53,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::feed(R"({"kind":"text","sid":53,"t":"data"})", "x");
  const std::string message_exception_log = wrapper_test::capture_stderr([]() { wrapper_test::pump(); });
  CHECK(message_exception_log.find("message callback failed") != std::string::npos);
  wrapper_test::expect_frame(R"({"bytes":65,"sid":53,"t":"credit"})");
  wrapper_test::expect_frame(R"({"code":1011,"sid":53,"t":"close"})");
  CHECK(exception_close_count == 1);
  wrapper_test::feed(R"({"code":1000,"sid":53,"t":"close"})");
  wrapper_test::pump();
  CHECK(exception_close_count == 1);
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

  mndw::Plugin ended;
  wrapper_test::begin("WebSocket end", ended);
  wrapper_test::ready();
  size_t ended_close_count = 0;
  ended.websocket("end", [&](mndw::Socket socket) {
    socket.on_close([&ended_close_count](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::ended && closed.code() == 1006);
      ++ended_close_count;
    });
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"end","sid":54,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  CHECK(mndw_core_end(ended.core()) == MNDW_OK);
  wrapper_test::pump();
  CHECK(ended_close_count == 1);
  wrapper_test::end();

  mndw::Plugin host_echo;
  wrapper_test::begin("self-capturing echo host close", host_echo);
  wrapper_test::ready();
  size_t host_echo_close_count = 0;
  host_echo.websocket("echo", [&](mndw::Socket socket) {
    socket.on_message([socket](const mndw::Message &message) mutable { CHECK(socket.send_text(message.data()).ok()); });
    socket.on_close([&host_echo_close_count](const mndw::Closed &) { ++host_echo_close_count; });
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"echo","sid":91,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::feed(R"({"kind":"text","sid":91,"t":"data"})", "hello");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"bytes":69,"sid":91,"t":"credit"})");
  wrapper_test::expect_frame(R"({"kind":"text","sid":91,"t":"data"})", "hello");
  wrapper_test::feed(R"({"code":1000,"sid":91,"t":"close"})");
  wrapper_test::pump();
  CHECK(host_echo_close_count == 1);
  wrapper_test::end();

  mndw::Plugin timer_echo;
  wrapper_test::begin("self-capturing echo timer close", timer_echo);
  wrapper_test::ready();
  size_t timer_echo_close_count = 0;
  timer_echo.websocket("echo", [&](mndw::Socket socket) {
    socket.on_message([socket](const mndw::Message &message) mutable { CHECK(socket.send_text(message.data()).ok()); });
    socket.on_close([&timer_echo_close_count](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::self);
      ++timer_echo_close_count;
    });
    CHECK(socket.after(10, [socket]() mutable { CHECK(socket.close(1000, "timer").ok()); }).active());
  });
  wrapper_test::feed(R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"echo","sid":92,"t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"t":"ok"})");
  wrapper_test::expect_frame(R"({"afterMs":10,"everyMs":0,"id":1,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"atMs":10,"t":"timer","timerId":1})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"code":1000,"reason":"timer","sid":92,"t":"close"})");
  CHECK(timer_echo_close_count == 1);
  wrapper_test::end();
}
