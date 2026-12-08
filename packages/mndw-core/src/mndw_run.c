/* The optional loop: poll on one descriptor, plain C on top of the exported functions. No timer, no signal, no
 * thread. Linux only: MSG_NOSIGNAL keeps a closed peer from raising SIGPIPE without touching its disposition. */
#include <errno.h>
#include <poll.h>
#include <sys/socket.h>

#include "mndw_core.h"

/* STOPPED: on_event returned nonzero. FINISHED: MNDW_EV_END was handed out. */
enum { RUNNING, STOPPED, FINISHED };

static int would_block(int error) { return error == EAGAIN || error == EWOULDBLOCK || error == EINTR; }

static mndw_status drain(mndw_core *core, mndw_event_fn on_event, void *user, int *state) {
  mndw_event event;
  while (*state == RUNNING) {
    const mndw_status status = mndw_core_next_event(core, &event);
    if (status != MNDW_OK) { return status; }
    if (event.kind == MNDW_EV_NONE) { break; }
    if (event.kind == MNDW_EV_END) { *state = FINISHED; }
    if (on_event(core, &event, user) != 0 && *state == RUNNING) { *state = STOPPED; }
  }
  return MNDW_OK;
}

mndw_status mndw_run(mndw_core *core, int fd, mndw_event_fn on_event, void *user) {
  char buffer[65536];
  int state = RUNNING;
  int gone = 0;
  if (core == NULL || on_event == NULL) { return MNDW_E_ARGUMENT; }
  /* What an earlier run left in the queue comes first. */
  mndw_status status = drain(core, on_event, user, &state);
  if (status != MNDW_OK) { return status; }
  for (;;) {
    const void *out = NULL;
    size_t out_len = 0;
    if (state == FINISHED) { return MNDW_OK; }
    status = mndw_core_pending_output(core, &out, &out_len);
    if (status != MNDW_OK) { return status; }
    /* A stop returns once what was queued is written, or cannot be any more. */
    if (state == STOPPED && (out_len == 0 || gone)) { return MNDW_OK; }
    if (gone) {
      /* Any failure of the descriptor is the end of the connection: the plugin handles it as end of file. */
      status = mndw_core_end(core);
      if (status == MNDW_OK) { status = drain(core, on_event, user, &state); }
      return status;
    }
    struct pollfd entry;
    entry.fd = fd;
    entry.events = (short)((state == RUNNING ? POLLIN : 0) | (out_len > 0 ? POLLOUT : 0));
    entry.revents = 0;
    if (poll(&entry, 1, -1) < 0) {
      if (errno != EINTR) { gone = 1; }
      continue;
    }
    if (entry.revents & POLLOUT) {
      /* Never blocks, so a large frame cannot keep the loop from reading while the host waits to be read. */
      const ssize_t count = send(fd, out, out_len, MSG_NOSIGNAL | MSG_DONTWAIT);
      if (count >= 0) {
        status = mndw_core_written(core, (size_t)count);
        if (status != MNDW_OK) { return status; }
      } else if (!would_block(errno)) {
        gone = 1;
      }
    }
    if (state == RUNNING && !gone && (entry.revents & (POLLIN | POLLHUP | POLLERR))) {
      const ssize_t count = recv(fd, buffer, sizeof buffer, MSG_DONTWAIT);
      if (count > 0) {
        status = mndw_core_received(core, buffer, (size_t)count);
        if (status == MNDW_E_CLOSED) {
          /* The caller ended the core itself and has taken END. */
          gone = 1;
          continue;
        }
        if (status == MNDW_OK) { status = drain(core, on_event, user, &state); }
        if (status != MNDW_OK) { return status; }
      } else if (count == 0 || !would_block(errno)) {
        gone = 1;
      }
    } else if (entry.revents & (POLLNVAL | POLLERR | POLLHUP)) {
      /* Not reading (stopped), or not a descriptor. */
      gone = 1;
    }
  }
}
