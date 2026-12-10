#include "trace_logic.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <string>
#include <system_error>
#include <utility>

namespace traceroute {

bool is_decimal(std::string_view value) {
  if (value.empty()) { return false; }

  for (const char character : value) {
    if (character < '0' || character > '9') { return false; }
  }

  return true;
}

namespace {

bool is_number(std::string_view value) {
  const size_t point = value.find('.');

  if (point == std::string_view::npos) { return is_decimal(value); }
  if (point == 0 || point + 1 == value.size() || value.find('.', point + 1) != std::string_view::npos) { return false; }

  return is_decimal(value.substr(0, point)) && is_decimal(value.substr(point + 1));
}

bool is_address(std::string_view value) {
  size_t groups = 0;
  size_t start = 0;

  while (start <= value.size()) {
    const size_t end = value.find('.', start);
    const std::string_view group = value.substr(start, end == std::string_view::npos ? end : end - start);

    if (group.empty() || group.size() > 3 || !is_decimal(group)) { return false; }

    ++groups;
    if (end == std::string_view::npos) { break; }
    start = end + 1;
  }

  return groups == 4;
}

std::optional<double> parse_number(std::string_view value) {
  if (!is_number(value)) { return std::nullopt; }

  const std::string copy(value);
  char *end = nullptr;
  const double number = std::strtod(copy.c_str(), &end);

  if (end != copy.c_str() + copy.size() || !std::isfinite(number)) { return std::nullopt; }

  return number;
}

bool valid_host(std::string_view host) {
  if (host.empty() || host.size() > 253) { return false; }

  std::string_view name = host;
  if (name.back() == '.') { name.remove_suffix(1); }
  if (name.empty()) { return false; }

  size_t start = 0;

  while (start <= name.size()) {
    const size_t end = name.find('.', start);
    const std::string_view label = name.substr(start, end == std::string_view::npos ? end : end - start);

    if (label.empty() || label.size() > 63 || label.front() == '-' || label.back() == '-') { return false; }

    for (const char character : label) {
      if (character != '-' && (character < '0' || character > '9') && (character < 'A' || character > 'Z') &&
          (character < 'a' || character > 'z')) {
        return false;
      }
    }

    if (end == std::string_view::npos) { break; }
    start = end + 1;
  }

  return true;
}

size_t valid_utf8_sequence(std::string_view value, size_t offset) {
  const auto byte = [&](size_t index) { return static_cast<unsigned char>(value[index]); };
  const unsigned char first = byte(offset);
  const size_t remaining = value.size() - offset;

  if (first <= 0x7f) { return 1; }
  if (first >= 0xc2 && first <= 0xdf && remaining >= 2 && (byte(offset + 1) & 0xc0) == 0x80) { return 2; }
  if (first >= 0xe0 && first <= 0xef && remaining >= 3 && (byte(offset + 1) & 0xc0) == 0x80 &&
      (byte(offset + 2) & 0xc0) == 0x80 && (first != 0xe0 || byte(offset + 1) >= 0xa0) &&
      (first != 0xed || byte(offset + 1) < 0xa0)) {
    return 3;
  }
  if (first >= 0xf0 && first <= 0xf4 && remaining >= 4 && (byte(offset + 1) & 0xc0) == 0x80 &&
      (byte(offset + 2) & 0xc0) == 0x80 && (byte(offset + 3) & 0xc0) == 0x80 &&
      (first != 0xf0 || byte(offset + 1) >= 0x90) && (first != 0xf4 || byte(offset + 1) <= 0x8f)) {
    return 4;
  }

  return 0;
}

std::string valid_utf8_prefix(std::string_view value, size_t max_bytes) {
  constexpr std::string_view replacement = "\xef\xbf\xbd";
  std::string result;
  result.reserve(std::min(value.size(), max_bytes));

  for (size_t offset = 0; offset < value.size();) {
    const size_t length = valid_utf8_sequence(value, offset);

    if (length == 0) {
      do {
        ++offset;
      } while (offset < value.size() && valid_utf8_sequence(value, offset) == 0);

      if (result.size() + replacement.size() > max_bytes) { break; }
      result.append(replacement);
      continue;
    }

    if (result.size() + length > max_bytes) { break; }
    result.append(value.substr(offset, length));
    offset += length;
  }

  return result;
}

void set_hop_fields(mndw::json::Object &value, const Hop &hop) {
  mndw::json::Array probes;

  for (const Probe &probe : hop.probes) {
    mndw::json::Object item;

    if (probe.timeout) {
      item.set("timeout", true);
    } else if (probe.rtt_ms.has_value()) {
      item.set("address", probe.address).set("rttMs", *probe.rtt_ms, 3);
    }

    probes.add(std::move(item));
  }

  value.set("ttl", hop.ttl).set("probes", std::move(probes));
}

}  // namespace

std::optional<Hop> parse_line(std::string_view line) {
  std::vector<std::string_view> fields;
  size_t offset = 0;

  while (offset < line.size()) {
    while (offset < line.size() && std::isspace(static_cast<unsigned char>(line[offset])) != 0) {
      ++offset;
    }
    const size_t start = offset;
    while (offset < line.size() && std::isspace(static_cast<unsigned char>(line[offset])) == 0) {
      ++offset;
    }
    if (offset > start) { fields.push_back(line.substr(start, offset - start)); }
  }

  if (fields.empty() || !is_decimal(fields[0])) { return std::nullopt; }

  Hop hop;
  const auto [end, error] = std::from_chars(fields[0].data(), fields[0].data() + fields[0].size(), hop.ttl);

  if (error != std::errc{} || end != fields[0].data() + fields[0].size()) { return std::nullopt; }

  std::string address;

  for (size_t index = 1; index < fields.size(); ++index) {
    const std::string_view token = fields[index];

    if (token == "*") {
      Probe probe;
      probe.timeout = true;
      hop.probes.push_back(std::move(probe));
    } else if (is_address(token)) {
      address = token;
    } else if (index + 1 < fields.size() && fields[index + 1] == "ms") {
      const auto rtt = parse_number(token);
      ++index;

      if (!address.empty() && rtt.has_value()) { hop.probes.push_back({.address = address, .rtt_ms = rtt}); }
    }
  }

  if (hop.probes.empty()) { return std::nullopt; }

  return hop;
}

mndw::json::Object hop_json(const Hop &hop) {
  mndw::json::Object value;
  set_hop_fields(value, hop);

  return value;
}

mndw::json::Object hop_event_json(const Hop &hop) {
  mndw::json::Object value;
  value.set("type", "hop");
  set_hop_fields(value, hop);

  return value;
}

mndw::json::Array hops_json(const std::vector<Hop> &hops) {
  mndw::json::Array values;

  for (const Hop &hop : hops) {
    values.add(hop_json(hop));
  }

  return values;
}

std::string failure_message(std::string_view stderr_tail, int64_t signal, int64_t exit_code) {
  std::string_view last_line;
  size_t start = 0;

  while (start <= stderr_tail.size()) {
    const size_t end = stderr_tail.find('\n', start);
    std::string_view line = stderr_tail.substr(start, end == std::string_view::npos ? end : end - start);

    while (!line.empty() && std::isspace(static_cast<unsigned char>(line.front())) != 0) {
      line.remove_prefix(1);
    }
    while (!line.empty() && std::isspace(static_cast<unsigned char>(line.back())) != 0) {
      line.remove_suffix(1);
    }
    if (!line.empty()) { last_line = line; }

    if (end == std::string_view::npos) { break; }
    start = end + 1;
  }

  if (!last_line.empty()) {
    std::string message = valid_utf8_prefix(last_line, 200);
    if (!message.empty()) { return message; }
  }
  if (signal > 0) { return "exit code " + std::to_string(128 + signal); }

  return "exit code " + std::to_string(exit_code);
}

TraceRequest read_request(bool is_text, std::string_view data) {
  if (!is_text) { return {}; }

  const mndw::json::Doc document = mndw::json::Doc::parse(data);
  if (!document.ok()) { return {}; }

  const mndw::json::Value root = document.root();
  if (!root.is_object()) { return {}; }

  const auto type = root["type"].string();
  if (!type.has_value()) { return {}; }
  if (*type == "stop") {
    TraceRequest request;
    request.kind = TraceRequest::Kind::stop;

    return request;
  }
  if (*type != "start") { return {}; }

  const auto host = root["host"].string();
  if (!host.has_value() || !valid_host(*host)) { return {}; }

  int max_hops = 30;
  const mndw::json::Value max_hops_value = root["maxHops"];

  if (max_hops_value.exists() && !max_hops_value.is_null()) {
    const auto whole = max_hops_value.whole();

    if (!whole.has_value() || *whole < 1 || *whole > 30) { return {}; }
    max_hops = static_cast<int>(*whole);
  }

  return {.kind = TraceRequest::Kind::start, .host = std::string(*host), .max_hops = max_hops};
}

}  // namespace traceroute
