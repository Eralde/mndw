#include <cstdio>

#include "check.hpp"

void handshake_test();
void http_test();
void calls_test();
void timers_test();
void websocket_test();
void loop_test();
void process_test();
void json_test();
void fixtures_test();
void docs_history_test();
void docs_events_test();
void docs_notice_test();
void events_publish();
void notice_spec_owns_temporary_strings();
void notice_level_names();
void events_test();
void events_queued_items_stay_ordered_before_closed();
void events_close_and_refusal_release_the_subscription();
void events_late_subscribe_is_canceled_on_shutdown();
void events_exception_closes_subscription_and_connection_end_cancels();
void events_plugin_destruction_releases_waiter_callback();

int main() {
  std::puts("suite: handshake");
  handshake_test();
  std::puts("suite: http");
  http_test();
  std::puts("suite: calls");
  calls_test();
  std::puts("suite: timers");
  timers_test();
  std::puts("suite: websocket");
  websocket_test();
  std::puts("suite: process");
  process_test();
  std::puts("suite: json");
  json_test();
  std::puts("suite: fixtures");
  fixtures_test();
  std::puts("suite: loop");
  loop_test();
  std::puts("suite: docs history");
  docs_history_test();
  std::puts("suite: docs events");
  docs_events_test();
  std::puts("suite: docs notice");
  docs_notice_test();
  std::puts("suite: events publish");
  events_publish();
  std::puts("suite: notice owned strings");
  notice_spec_owns_temporary_strings();
  std::puts("suite: notice levels");
  notice_level_names();
  std::puts("suite: events");
  events_test();
  std::puts("suite: events queued items");
  events_queued_items_stay_ordered_before_closed();
  std::puts("suite: events close and refusal");
  events_close_and_refusal_release_the_subscription();
  std::puts("suite: events late subscribe");
  events_late_subscribe_is_canceled_on_shutdown();
  std::puts("suite: events exceptions and connection end");
  events_exception_closes_subscription_and_connection_end_cancels();
  std::puts("suite: events plugin destruction");
  events_plugin_destruction_releases_waiter_callback();
  std::printf("%d checks\n", wrapper_test::checks);
  return 0;
}
