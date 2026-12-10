#ifndef TRACEROUTE_TRACE_LOGIC_HPP
#define TRACEROUTE_TRACE_LOGIC_HPP

#include "mndw_json.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace traceroute {

struct Probe {
  std::string address;
  std::optional<double> rtt_ms;
  bool timeout = false;
};

struct Hop {
  int ttl = 0;
  std::vector<Probe> probes;
};

struct TraceRequest {
  enum class Kind { invalid, stop, start };

  Kind kind = Kind::invalid;
  std::string host;
  int max_hops = 30;
};

bool is_decimal(std::string_view value);
std::optional<Hop> parse_line(std::string_view line);
TraceRequest read_request(bool is_text, std::string_view data);
mndw::json::Object hop_json(const Hop &hop);
mndw::json::Object hop_event_json(const Hop &hop);
mndw::json::Array hops_json(const std::vector<Hop> &hops);
std::string failure_message(std::string_view stderr_tail, int64_t signal, int64_t exit_code);

}  // namespace traceroute

#endif
