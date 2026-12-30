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
  std::printf("%d checks\n", wrapper_test::checks);
  return 0;
}
