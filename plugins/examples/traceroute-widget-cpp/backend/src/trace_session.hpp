#ifndef TRACEROUTE_TRACE_SESSION_HPP
#define TRACEROUTE_TRACE_SESSION_HPP

#include "mndw.hpp"
#include "trace_logic.hpp"

#include <chrono>
#include <cstdint>
#include <string>
#include <vector>

namespace traceroute {

struct Service {
  using Clock = std::chrono::steady_clock;

  std::string program = "traceroute";
  uint64_t run_timeout_ms = 90'000;
  int active_runs = 0;
  int total_runs = 0;
  std::string last = "null";
  Clock::time_point started = Clock::now();
};

void serve_trace(Service &service, mndw::Socket socket);

}  // namespace traceroute

#endif
