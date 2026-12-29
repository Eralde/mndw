#include <poll.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#include <cerrno>
#include <cstdint>
#include <new>
#include <stdexcept>
#include <string>
#include <vector>

#include "check.hpp"

namespace {

bool transfer(int fd, void *buffer, size_t length, bool sending) {
  auto *bytes = static_cast<unsigned char *>(buffer);
  size_t offset = 0;
  while (offset < length) {
    if (!sending) {
      pollfd entry{fd, POLLIN, 0};
      if (poll(&entry, 1, 1500) <= 0) { return false; }
    }
    const ssize_t count = sending ? send(fd, bytes + offset, length - offset, MSG_NOSIGNAL)
                                  : recv(fd, bytes + offset, length - offset, 0);
    if (count < 0 && errno == EINTR) { continue; }
    if (count <= 0) { return false; }
    offset += static_cast<size_t>(count);
  }
  return true;
}

bool send_frame(int fd, std::string_view header, std::string_view payload = {}) {
  std::string bytes = wrapper_test::frame(header, payload);
  return transfer(fd, bytes.data(), bytes.size(), true);
}

bool read_frame(int fd, std::string *out) {
  unsigned char prefix[4]{};
  if (!transfer(fd, prefix, sizeof prefix, false)) { return false; }
  const size_t body = (size_t(prefix[0]) << 24) | (size_t(prefix[1]) << 16) | (size_t(prefix[2]) << 8) | prefix[3];
  out->assign(reinterpret_cast<char *>(prefix), sizeof prefix);
  out->resize(sizeof prefix + body);
  return transfer(fd, out->data() + sizeof prefix, body, false);
}

template <class Report>
pid_t launch(mndw::Plugin &plugin, int sockets[2], Report report) {
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) != 0) { wrapper_test::fail("socketpair", __FILE__, __LINE__); }
  const pid_t child = fork();
  if (child < 0) { wrapper_test::fail("fork", __FILE__, __LINE__); }
  if (child == 0) {
    close(sockets[1]);
    const int result = plugin.run(sockets[0]);
    close(sockets[0]);
    _exit(report(result));
  }
  close(sockets[0]);
  return child;
}

pid_t launch(mndw::Plugin &plugin, int sockets[2]) {
  return launch(plugin, sockets, [](int result) { return result; });
}

int finish(pid_t child) {
  int status = 0;
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status)) {
    wrapper_test::fail("child exited", __FILE__, __LINE__);
  }
  return WEXITSTATUS(status);
}

void send_hello(int fd) {
  CHECK(send_frame(fd, R"({"proto":1,"t":"hello"})"));
  std::string ready;
  CHECK(read_frame(fd, &ready));
  CHECK(ready == wrapper_test::frame(R"({"proto":1,"t":"ready"})"));
}

void custom_loop_feed(mndw::Plugin &plugin, std::string_view header, std::string_view payload = {}) {
  const std::string bytes = wrapper_test::frame(header, payload);
  CHECK(mndw_core_received(plugin.core(), bytes.data(), bytes.size()) == MNDW_OK);
}

void custom_loop_dispatch(mndw::Plugin &plugin) {
  while (!plugin.stopped()) {
    mndw_event event{};
    CHECK(mndw_core_next_event(plugin.core(), &event) == MNDW_OK);
    if (event.kind == MNDW_EV_NONE) { return; }
    plugin.dispatch(event);
  }
}

}  // namespace

void loop_test() {
  wrapper_test::suite = "loop";

  mndw::Plugin shutdown_signal;
  bool shutdown_called = false;
  shutdown_signal.on_shutdown([&](int64_t deadline_ms, std::string_view reason) {
    CHECK(deadline_ms == 5000);
    CHECK(reason == "remove");
    CHECK(!shutdown_signal.stopped());
    shutdown_called = true;
  });
  CHECK(!shutdown_signal.stopped());
  custom_loop_feed(shutdown_signal, R"({"proto":1,"t":"hello"})");
  custom_loop_dispatch(shutdown_signal);
  CHECK(!shutdown_signal.stopped());
  custom_loop_feed(shutdown_signal, R"({"deadlineMs":5000,"reason":"remove","t":"shutdown"})");
  custom_loop_dispatch(shutdown_signal);
  CHECK(shutdown_called);
  CHECK(shutdown_signal.stopped());

  mndw::Plugin pending_shutdown;
  wrapper_test::begin("loop", pending_shutdown);
  bool pending_shutdown_called = false;
  bool pending_result_seen = false;
  pending_shutdown.on_ready([&]() {
    CHECK(pending_shutdown
              .storage_get("state",
                           [&](const mndw::Result &result) {
                             CHECK(result.ok());
                             CHECK(result.payload() == "document");
                             pending_result_seen = true;
                           })
              .ok());
  });
  pending_shutdown.on_shutdown([&](int64_t deadline_ms) {
    CHECK(deadline_ms == 5000);
    pending_shutdown_called = true;
  });
  custom_loop_feed(pending_shutdown, R"({"proto":1,"t":"hello"})");
  custom_loop_dispatch(pending_shutdown);
  wrapper_test::expect_frame(R"({"proto":1,"t":"ready"})");
  wrapper_test::expect_frame(R"({"id":1,"name":"state","op":"storage.get","t":"call"})");
  CHECK(!pending_shutdown.stopped());
  custom_loop_feed(pending_shutdown, R"({"deadlineMs":5000,"t":"shutdown"})");
  custom_loop_dispatch(pending_shutdown);
  CHECK(pending_shutdown_called);
  CHECK(!pending_shutdown.stopped());
  CHECK(!pending_result_seen);
  custom_loop_feed(pending_shutdown, R"({"id":1,"t":"ok"})", "document");
  custom_loop_dispatch(pending_shutdown);
  CHECK(pending_result_seen);
  CHECK(pending_shutdown.stopped());
  wrapper_test::end();

  mndw::Plugin rejected_hello;
  rejected_hello.on_hello([](const mndw::Hello &) { return false; });
  custom_loop_feed(rejected_hello, R"({"proto":1,"t":"hello"})");
  custom_loop_dispatch(rejected_hello);
  CHECK(rejected_hello.stopped());

  mndw::Plugin bad_alloc_callback;
  bad_alloc_callback.on_ready([]() { throw std::bad_alloc(); });
  custom_loop_feed(bad_alloc_callback, R"({"proto":1,"t":"hello"})");
  custom_loop_dispatch(bad_alloc_callback);
  CHECK(bad_alloc_callback.stopped());

  mndw::Plugin plugin;
  plugin.http("state", [](mndw::Request &request) { (void)request.respond(200, {}, "ok"); });
  int sockets[2]{};
  pid_t child = launch(plugin, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"id":1,"method":"GET","op":"http.request","query":"","route":"state","t":"call"})"));
  std::string answer;
  CHECK(read_frame(sockets[1], &answer));
  CHECK(answer == wrapper_test::frame(R"({"id":1,"status":200,"t":"ok"})", "ok"));
  CHECK(shutdown(sockets[1], SHUT_WR) == 0);
  CHECK(finish(child) == 0);
  close(sockets[1]);

  mndw::Plugin stopping;
  stopping.http("stop", [&](mndw::Request &request) {
    (void)request.respond(200, {}, "drained");
    stopping.stop();
  });
  child = launch(stopping, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"id":1,"method":"GET","op":"http.request","query":"","route":"stop","t":"call"})"));
  CHECK(read_frame(sockets[1], &answer));
  CHECK(answer == wrapper_test::frame(R"({"id":1,"status":200,"t":"ok"})", "drained"));
  CHECK(finish(child) == 0);
  close(sockets[1]);

  mndw::Plugin unknown;
  child = launch(unknown, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"t":"trace.debug"})"));
  CHECK(finish(child) == 1);
  close(sockets[1]);

  mndw::Plugin rejected;
  rejected.on_hello([](const mndw::Hello &) { return false; });
  child = launch(rejected, sockets);
  CHECK(send_frame(sockets[1], R"({"proto":1,"t":"hello"})"));
  CHECK(finish(child) == 1);
  pollfd entry{sockets[1], POLLIN | POLLHUP, 0};
  CHECK(poll(&entry, 1, 100) > 0);
  char byte = 0;
  CHECK(recv(sockets[1], &byte, 1, 0) == 0);
  close(sockets[1]);

  mndw::Plugin shutdown_plugin;
  child = launch(shutdown_plugin, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"deadlineMs":5000,"t":"shutdown"})"));
  CHECK(finish(child) == 0);
  close(sockets[1]);

  std::vector<std::string> shutdown_order;
  bool shutdown_results_seen = false;
  mndw::Plugin draining;
  draining.websocket("shutdown", [&](mndw::Socket socket) {
    socket.on_close([&shutdown_order](const mndw::Closed &closed) {
      CHECK(closed.by() == mndw::Closed::By::shutdown && closed.code() == 1012);
      shutdown_order.emplace_back("close");
    });
  });
  draining.on_shutdown([&](int64_t deadline_ms) {
    CHECK(deadline_ms == 5000);
    shutdown_order.emplace_back("shutdown");
    CHECK(shutdown_order == std::vector<std::string>({"close", "shutdown"}));
    CHECK(draining
              .storage_put("state", "saved",
                           [&](const mndw::Result &result) {
                             CHECK(result.ok());
                             shutdown_order.emplace_back("put result");
                             CHECK(shutdown_order == std::vector<std::string>({"close", "shutdown", "put result"}));
                             CHECK(draining
                                       .storage_get("state",
                                                    [&](const mndw::Result &get_result) {
                                                      CHECK(get_result.ok() && get_result.payload() == "saved");
                                                      shutdown_order.emplace_back("get result");
                                                      shutdown_results_seen = true;
                                                    })
                                       .ok());
                           })
              .ok());
  });
  child = launch(draining, sockets,
                 [&shutdown_results_seen](int result) { return result == 0 && shutdown_results_seen ? 0 : 1; });
  send_hello(sockets[1]);
  CHECK(send_frame(
      sockets[1],
      R"({"headers":{},"id":1,"op":"ws.open","protocol":"","query":"","route":"shutdown","sid":61,"t":"call"})"));
  CHECK(read_frame(sockets[1], &answer));
  CHECK(answer == wrapper_test::frame(R"({"id":1,"t":"ok"})"));
  CHECK(send_frame(sockets[1], R"({"deadlineMs":5000,"t":"shutdown"})"));
  bool shutdown_exchange_ok = read_frame(sockets[1], &answer);
  if (shutdown_exchange_ok) {
    shutdown_exchange_ok =
        answer == wrapper_test::frame(R"({"id":1,"name":"state","op":"storage.put","t":"call"})", "saved");
  }
  if (shutdown_exchange_ok) { shutdown_exchange_ok = send_frame(sockets[1], R"({"id":1,"t":"ok"})"); }
  if (shutdown_exchange_ok) { shutdown_exchange_ok = read_frame(sockets[1], &answer); }
  if (shutdown_exchange_ok) {
    shutdown_exchange_ok = answer == wrapper_test::frame(R"({"id":2,"name":"state","op":"storage.get","t":"call"})");
  }
  if (shutdown_exchange_ok) { shutdown_exchange_ok = send_frame(sockets[1], R"({"id":2,"t":"ok"})", "saved"); }
  if (!shutdown_exchange_ok) { (void)shutdown(sockets[1], SHUT_WR); }
  const int shutdown_child_status = finish(child);
  CHECK(shutdown_exchange_ok && shutdown_child_status == 0);
  close(sockets[1]);

  bool shutdown_throw_result_seen = false;
  mndw::Plugin throwing_shutdown;
  throwing_shutdown.on_shutdown([&](int64_t) {
    CHECK(throwing_shutdown
              .storage_put("state", "saved",
                           [&shutdown_throw_result_seen](const mndw::Result &result) {
                             CHECK(result.ok());
                             shutdown_throw_result_seen = true;
                           })
              .ok());
    throw std::runtime_error("shutdown callback failed");
  });
  child = launch(throwing_shutdown, sockets, [&shutdown_throw_result_seen](int result) {
    return result == 1 && shutdown_throw_result_seen ? 0 : 1;
  });
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"deadlineMs":5000,"reason":"remove","t":"shutdown"})"));
  pollfd shutdown_output{sockets[1], POLLIN | POLLHUP, 0};
  CHECK(poll(&shutdown_output, 1, 1500) > 0);
  if ((shutdown_output.revents & POLLIN) != 0 && (shutdown_output.revents & POLLHUP) == 0) {
    CHECK(read_frame(sockets[1], &answer));
    CHECK(answer == wrapper_test::frame(R"({"id":1,"name":"state","op":"storage.put","t":"call"})", "saved"));
    CHECK(send_frame(sockets[1], R"({"id":1,"t":"ok"})"));
  }
  CHECK(finish(child) == 0);
  close(sockets[1]);

  mndw::Plugin ordinary_throwing_shutdown;
  ordinary_throwing_shutdown.on_shutdown(
      [](int64_t) { throw std::runtime_error("ordinary shutdown callback failed"); });
  child = launch(ordinary_throwing_shutdown, sockets, [](int result) { return result == 0 ? 0 : 1; });
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"deadlineMs":5000,"reason":"disable","t":"shutdown"})"));
  CHECK(finish(child) == 0);
  close(sockets[1]);

  mndw::Plugin shutdown_timer;
  mndw::Timer pending_shutdown_timer;
  shutdown_timer.on_shutdown([&](int64_t) {
    pending_shutdown_timer = shutdown_timer.after(100, []() {});
    CHECK(pending_shutdown_timer.active());
  });
  child = launch(shutdown_timer, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"deadlineMs":5000,"t":"shutdown"})"));
  CHECK(read_frame(sockets[1], &answer));
  CHECK(answer == wrapper_test::frame(R"({"afterMs":100,"everyMs":0,"id":1,"op":"timer.set","t":"call","timerId":1})"));
  CHECK(send_frame(sockets[1], R"({"id":1,"t":"ok"})"));
  CHECK(finish(child) == 0);
  close(sockets[1]);

  mndw::Plugin bad_alloc_message;
  bad_alloc_message.websocket("bad-alloc", [](mndw::Socket socket) {
    socket.on_message([](const mndw::Message &) { throw std::bad_alloc(); });
  });
  child = launch(bad_alloc_message, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1],
                   R"({"id":1,"op":"ws.open","protocol":"","query":"","route":"bad-alloc","sid":91,"t":"call"})"));
  CHECK(read_frame(sockets[1], &answer));
  CHECK(answer == wrapper_test::frame(R"({"id":1,"t":"ok"})"));
  CHECK(send_frame(sockets[1], R"({"kind":"text","sid":91,"t":"data"})", "x"));
  CHECK(shutdown(sockets[1], SHUT_WR) == 0);
  CHECK(finish(child) == 1);
  close(sockets[1]);

  mndw::Plugin bad_alloc_output;
  bad_alloc_output.on_ready([&]() {
    mndw::ProcessSpec spec;
    spec.path = "bad-alloc-output";
    CHECK(bad_alloc_output
              .start(spec,
                     [](const mndw::Result &result, mndw::Process process) {
                       CHECK(result.ok());
                       process.on_output([](std::string_view) { throw std::bad_alloc(); });
                     })
              .ok());
  });
  child = launch(bad_alloc_output, sockets);
  send_hello(sockets[1]);
  CHECK(read_frame(sockets[1], &answer));
  CHECK(
      answer ==
      wrapper_test::frame(
          R"({"args":[],"id":1,"op":"process.start","path":"bad-alloc-output","scope":"plugin","stdout":"lines","t":"call"})"));
  CHECK(send_frame(sockets[1], R"({"id":1,"pid":34,"sid":92,"t":"ok"})"));
  CHECK(send_frame(sockets[1], R"({"sid":92,"t":"data"})", "x"));
  CHECK(shutdown(sockets[1], SHUT_WR) == 0);
  CHECK(finish(child) == 1);
  close(sockets[1]);

  mndw::Plugin bad_alloc_shutdown;
  bad_alloc_shutdown.on_shutdown([&bad_alloc_shutdown](int64_t) {
    CHECK(bad_alloc_shutdown.storage_put("state", "pending", [](const mndw::Result &) {}).ok());
    throw std::bad_alloc();
  });
  child = launch(bad_alloc_shutdown, sockets);
  send_hello(sockets[1]);
  CHECK(send_frame(sockets[1], R"({"deadlineMs":5000,"t":"shutdown"})"));
  bool stopped_before_reply = false;
  if (read_frame(sockets[1], &answer)) {
    CHECK(answer == wrapper_test::frame(R"({"id":1,"name":"state","op":"storage.put","t":"call"})", "pending"));
    pollfd stopped{sockets[1], POLLIN | POLLHUP, 0};
    stopped_before_reply = poll(&stopped, 1, 100) > 0 && (stopped.revents & POLLHUP) != 0;
  }
  (void)shutdown(sockets[1], SHUT_RDWR);
  const int bad_alloc_shutdown_status = finish(child);
  CHECK(stopped_before_reply && bad_alloc_shutdown_status == 1);
  close(sockets[1]);

  struct FailsOnCopy {
    FailsOnCopy() = default;
    FailsOnCopy(const FailsOnCopy &) { throw 1; }
    void operator()(mndw::Request &) const {}
  } callback;
  mndw::Plugin failed_registration;
  failed_registration.http("bad", callback);
  child = launch(failed_registration, sockets);
  pollfd immediate{sockets[1], POLLIN | POLLHUP, 0};
  CHECK(poll(&immediate, 1, 500) > 0);
  CHECK(recv(sockets[1], &byte, 1, 0) == 0);
  CHECK(finish(child) == 1);
  close(sockets[1]);
}
