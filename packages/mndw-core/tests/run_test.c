/* mndw_run over a socketpair, with a forked host on the other end: an answer written in parts, a stop that writes
 * what is queued and reads nothing, a second run that starts with the queue, END at end of file and on a bad
 * descriptor, a failed send or recv, no SIGPIPE from a closed peer, and the descriptor's flags left alone. */
/* glibc's fortified headers make recv an inline wrapper, which this file replaces. */
#undef _FORTIFY_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#include "check.h"

int checks;
size_t chunk;
const char *test_name = "run";
mndw_core *test_core;

#define BODY 300000

/* mndw_run's send and recv come through here: the flags are checked, and short writes and broken pipes counted.
 * The host reads no answer before the first short write (a byte on `first_short` tells it), so there is always one:
 * 300 kB do not fit the socket buffer. */
static int sends, short_sends, broken_pipes, recvs, bad_flags, first_short = -1;
/* While set, every recv fails with ECONNRESET and reads nothing. */
static int reset_recvs;

ssize_t send(int fd, const void *bytes, size_t len, int flags) {
  const ssize_t count = sendto(fd, bytes, len, flags, NULL, 0);
  const int error = errno;
  sends++;
  if ((flags & (MSG_DONTWAIT | MSG_NOSIGNAL)) != (MSG_DONTWAIT | MSG_NOSIGNAL)) { bad_flags++; }
  if (count < 0 && error == EPIPE) { broken_pipes++; }
  if ((count < 0 && error == EAGAIN) || (count >= 0 && (size_t)count < len)) {
    if (short_sends++ == 0 && first_short >= 0 && write(first_short, "s", 1) != 1) { bad_flags++; }
  }
  errno = error;
  return count;
}

ssize_t recv(int fd, void *bytes, size_t len, int flags) {
  recvs++;
  if (!(flags & MSG_DONTWAIT)) { bad_flags++; }
  if (reset_recvs) {
    errno = ECONNRESET;
    return -1;
  }
  return recvfrom(fd, bytes, len, flags, NULL, NULL);
}

/* The host side prints the failed condition and exits 1; the guest side checks its exit status. */
#define HOST_CHECK(condition)                                               \
  do {                                                                      \
    if (!(condition)) {                                                     \
      fprintf(stderr, "FAIL run host line %d: %s\n", __LINE__, #condition); \
      _exit(1);                                                             \
    }                                                                       \
  } while (0)

static void read_all(int fd, unsigned char *to, size_t len) {
  for (size_t got = 0; got < len;) {
    const ssize_t count = read(fd, to + got, len - got < 4096 ? len - got : 4096);
    HOST_CHECK(count > 0);
    got += (size_t)count;
  }
}

/* The next guest frame has exactly `header` and `payload_len` bytes of `fill`. */
static void expect_frame(int fd, const char *header, size_t payload_len, char fill) {
  static unsigned char body[BODY + 1024];
  unsigned char length[4];
  const size_t header_len = strlen(header);
  read_all(fd, length, 4);
  const size_t body_len =
      ((size_t)length[0] << 24) | ((size_t)length[1] << 16) | ((size_t)length[2] << 8) | (size_t)length[3];
  HOST_CHECK(body_len == header_len + 1 + payload_len && body_len <= sizeof body);
  read_all(fd, body, body_len);
  HOST_CHECK(memcmp(body, header, header_len) == 0 && body[header_len] == '\n');
  for (size_t at = header_len + 1; at < body_len; at++) {
    HOST_CHECK(body[at] == (unsigned char)fill);
  }
}

static void host(int fd, int wait_fd) {
  unsigned char out[1024], byte;
  size_t len = frame_of("{\"proto\":1,\"t\":\"hello\"}", out);
  len += frame_of(
      "{\"headers\":{},\"id\":1,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"a\",\"t\":"
      "\"call\"}",
      out + len);
  len += frame_of(
      "{\"headers\":{},\"id\":2,\"method\":\"GET\",\"op\":\"http.request\",\"query\":\"\",\"route\":\"b\",\"t\":"
      "\"call\"}",
      out + len);
  /* One write: the guest reads all three at once and stops at the first request. */
  HOST_CHECK(write(fd, out, len) == (ssize_t)len);
  expect_frame(fd, "{\"proto\":1,\"t\":\"ready\"}", 0, 0);
  /* Waits in the guest's socket while it writes the first answer after its stop: it is read in the second run. */
  len = frame_of("{\"id\":3,\"op\":\"ping\",\"t\":\"call\"}", out);
  HOST_CHECK(write(fd, out, len) == (ssize_t)len);
  HOST_CHECK(read(wait_fd, &byte, 1) == 1);
  expect_frame(fd, "{\"id\":1,\"status\":200,\"t\":\"ok\"}", BODY, 'a');
  expect_frame(fd, "{\"id\":2,\"status\":200,\"t\":\"ok\"}", BODY, 'b');
  expect_frame(fd, "{\"id\":3,\"t\":\"ok\"}", 0, 0);
  close(fd);
  _exit(0);
}

struct seen {
  int events, requests, ends, after_end, recvs_at_stop;
  uint64_t last_request;
};

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  static char body[BODY];
  struct seen *seen = user;
  seen->events++;
  if (seen->ends > 0) { seen->after_end++; }
  if (event->kind == MNDW_EV_HELLO) { CHECK(mndw_core_ready(core) == MNDW_OK); }
  if (event->kind == MNDW_EV_END) { seen->ends++; }
  if (event->kind == MNDW_EV_HTTP_REQUEST) {
    seen->requests++;
    seen->last_request = event->id;
    memset(body, event->id == 1 ? 'a' : 'b', sizeof body);
    CHECK(mndw_core_http_respond(core, event->id, 200, NULL, 0, body, sizeof body) == MNDW_OK);
    /* Stop after the first request, with its answer queued and the second request still in the core's queue. */
    if (event->id == 1) {
      seen->recvs_at_stop = recvs;
      return 1;
    }
  }
  return 0;
}

/* A loop that misses the end of the connection hangs: the alarm names the case instead. */
static void hung(int signal_number) {
  static const char text[] = "FAIL run: hung in ";
  ssize_t written = write(2, text, sizeof text - 1);
  written += write(2, test_name, strlen(test_name));
  written += write(2, "\n", 1);
  (void)written;
  (void)signal_number;
  _exit(1);
}

static void start_case(const char *name) {
  test_name = name;
  alarm(20);
}

/* A core past HELLO and ready, with the `ready` frame still queued. */
static void ready_core(void) {
  unsigned char hello[64];
  mndw_event event;
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_core_received(test_core, hello, frame_of("{\"proto\":1,\"t\":\"hello\"}", hello)) == MNDW_OK);
  CHECK(mndw_core_next_event(test_core, &event) == MNDW_OK && event.kind == MNDW_EV_HELLO);
  CHECK(mndw_core_ready(test_core) == MNDW_OK);
}

/* A request answered in parts, a stop, a second run, and END at the host's end of file. */
static void socketpair_run(void) {
  int pair[2], signal_pipe[2], small = 4096, status;
  size_t queued = 1;
  struct seen seen = {0};
  start_case("socketpair run");
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  CHECK(setsockopt(pair[0], SOL_SOCKET, SO_SNDBUF, &small, sizeof small) == 0);
  CHECK(pipe(signal_pipe) == 0);
  const pid_t child = fork();
  CHECK(child >= 0);
  if (child == 0) {
    close(pair[0]);
    close(signal_pipe[1]);
    host(pair[1], signal_pipe[0]);
  }
  close(pair[1]);
  close(signal_pipe[0]);
  first_short = signal_pipe[1];
  const int flags = fcntl(pair[0], F_GETFL);
  CHECK(flags >= 0);
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_run(NULL, pair[0], on_event, &seen) == MNDW_E_ARGUMENT);
  CHECK(mndw_run(test_core, pair[0], NULL, &seen) == MNDW_E_ARGUMENT);

  /* The stop returns once the 300 kB answer is written, which took more than one send, and reads nothing meanwhile:
   * the ping that came during it waits. */
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(seen.events == 2 && seen.requests == 1 && seen.last_request == 1 && seen.ends == 0);
  CHECK(mndw_core_output_queued(test_core, &queued) == MNDW_OK && queued == 0);
  CHECK(short_sends > 0);
  CHECK(recvs == seen.recvs_at_stop);
  CHECK(fcntl(pair[0], F_GETFL) == flags);

  /* The second run starts with the request left in the queue, answers the ping, and ends at the host's close. */
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(seen.events == 4 && seen.requests == 2 && seen.last_request == 2 && seen.ends == 1 && seen.after_end == 0);
  CHECK(waitpid(child, &status, 0) == child);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

  /* After END a run hands out nothing and returns. */
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(seen.events == 4);
  CHECK(fcntl(pair[0], F_GETFL) == flags);
  CHECK(bad_flags == 0 && sends > 0);
  mndw_core_destroy(test_core);
  test_core = NULL;
  close(pair[0]);
  close(signal_pipe[1]);
  first_short = -1;
}

/* A descriptor that is not one is the end of the connection: END, then MNDW_OK. */
static void bad_descriptor(void) {
  int pair[2];
  struct seen seen = {0};
  start_case("bad descriptor");
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  close(pair[0]);
  close(pair[1]);
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(seen.events == 1 && seen.ends == 1);
  mndw_core_destroy(test_core);
  test_core = NULL;
}

/* A write to a closed peer, with SIGPIPE at its default, ends the connection and does not kill the process. */
static void closed_peer(void) {
  int pair[2];
  struct seen seen = {0};
  start_case("closed peer");
  CHECK(signal(SIGPIPE, SIG_DFL) != SIG_ERR);
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  close(pair[1]);
  ready_core();
  const int before = broken_pipes;
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(broken_pipes > before);
  CHECK(seen.events == 1 && seen.ends == 1);
  mndw_core_destroy(test_core);
  test_core = NULL;
  close(pair[0]);
}

/* A failed send alone ends the connection: the peer reads no more but stays open, so no end of file comes. */
static void peer_stops_reading(void) {
  int pair[2];
  struct seen seen = {0};
  start_case("peer stops reading");
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  CHECK(shutdown(pair[1], SHUT_RD) == 0);
  ready_core();
  const int before = broken_pipes;
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(broken_pipes > before);
  CHECK(seen.events == 1 && seen.ends == 1);
  mndw_core_destroy(test_core);
  test_core = NULL;
  close(pair[0]);
  close(pair[1]);
}

/* A recv that fails with anything but EAGAIN ends the connection, with the host's bytes still unread. */
static void reset_connection(void) {
  int pair[2];
  unsigned char hello[64];
  struct seen seen = {0};
  start_case("reset connection");
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  const size_t len = frame_of("{\"proto\":1,\"t\":\"hello\"}", hello);
  CHECK(write(pair[1], hello, len) == (ssize_t)len);
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  reset_recvs = 1;
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  reset_recvs = 0;
  CHECK(seen.events == 1 && seen.ends == 1);
  mndw_core_destroy(test_core);
  test_core = NULL;
  close(pair[0]);
  close(pair[1]);
}

/* END taken before the run, the peer still open and quiet: the run hands it out and returns without waiting. */
static void ended_before_run(void) {
  int pair[2];
  struct seen seen = {0};
  start_case("ended before run");
  CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
  CHECK(mndw_core_create(MNDW_CORE_ABI, &test_core) == MNDW_OK);
  CHECK(mndw_core_end(test_core) == MNDW_OK);
  CHECK(mndw_run(test_core, pair[0], on_event, &seen) == MNDW_OK);
  CHECK(seen.events == 1 && seen.ends == 1);
  mndw_core_destroy(test_core);
  test_core = NULL;
  close(pair[0]);
  close(pair[1]);
}

int main(void) {
  CHECK(signal(SIGALRM, hung) != SIG_ERR);
  socketpair_run();
  bad_descriptor();
  closed_peer();
  peer_stops_reading();
  reset_connection();
  ended_before_run();
  alarm(0);
  printf("run_test: %d checks passed (%d sends, %d short)\n", checks, sends, short_sends);
  return 0;
}
