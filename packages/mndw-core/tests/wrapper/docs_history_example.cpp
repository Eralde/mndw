#include "mndw.hpp"
#include "mndw_json.hpp"

#include <cstdint>
#include <cstdio>
#include <optional>
#include <string_view>
#include <utility>

namespace monitor {

void log_failure(const mndw::Result &result) {
  if (!result.ok()) {
    const std::string_view message = result.message();

    std::fprintf(stderr, "history: %.*s\n", static_cast<int>(message.size()), message.data());
  }
}

// Writes one sample of "wan". With no answer from the host, up is 0 and rtt is null: no value, not zero.
mndw::Status write_sample(mndw::Plugin &plugin, std::optional<double> rtt_ms) {
  mndw::json::Object values;
  mndw::json::Object sample;
  mndw::json::Array samples;

  values.set("up", rtt_ms.has_value() ? 1 : 0);

  if (rtt_ms.has_value()) {
    values.set("rtt", *rtt_ms, 1);
  } else {
    values.set("rtt", nullptr);
  }

  sample.set("values", std::move(values));
  samples.add(std::move(sample));

  return plugin.history_write_samples("wan", samples.text(), log_failure);
}

// Writes "down" or "up" to "outages" when the state changes.
mndw::Status write_event(mndw::Plugin &plugin, bool up) {
  mndw::json::Object event;

  event.set("type", up ? "up" : "down");

  return plugin.history_write_event("outages", event.text(), log_failure);
}

// Counts the minutes of the last hour in which at least one probe failed. `down` must stay alive until the callback
// has run: the call answers later.
mndw::Status count_minutes_down(mndw::Plugin &plugin, int64_t now_ms, int &down) {
  char query[128];

  std::snprintf(query, sizeof query, "from=%lld&to=%lld&step=1m&fields=up", static_cast<long long>(now_ms - 3600000),
                static_cast<long long>(now_ms));

  return plugin.history_query("wan", query, [&down](const mndw::Result &result) {
    if (!result.ok()) {
      log_failure(result);
      return;
    }

    const mndw::json::Doc answer = mndw::json::Doc::parse(result.payload());

    down = 0;

    // A bucket with no samples has null here; it is not a number, so it is not counted.
    answer.root()["keys"][""]["up"]["avg"].each([&down](mndw::json::Value avg) {
      if (avg.is_number() && *avg.number() < 1.0) { down += 1; }
    });
  });
}

}  // namespace monitor
