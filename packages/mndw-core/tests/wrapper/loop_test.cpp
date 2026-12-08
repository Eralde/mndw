#include <poll.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#include <cerrno>
#include <cstdint>
#include <string>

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
    const ssize_t count =
        sending ? send(fd, bytes + offset, length - offset, 0) : recv(fd, bytes + offset, length - offset, 0);
    if (count < 0 && errno == EINTR) { continue; }
    if (count <= 0) { return false; }
    offset += static_cast<size_t>(count);
  }
  return true;
}

bool send_frame(int fd, std::string_view header) {
  std::string bytes = wrapper_test::frame(header);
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

pid_t launch(mndw::Plugin &plugin, int sockets[2]) {
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) != 0) { wrapper_test::fail("socketpair", __FILE__, __LINE__); }
  const pid_t child = fork();
  if (child < 0) { wrapper_test::fail("fork", __FILE__, __LINE__); }
  if (child == 0) {
    close(sockets[1]);
    const int result = plugin.run(sockets[0]);
    close(sockets[0]);
    _exit(result);
  }
  close(sockets[0]);
  return child;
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

}  // namespace

void loop_test() {
  wrapper_test::suite = "loop";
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
