#include "mndw.hpp"
#include "mndw_json.hpp"

#include <chrono>
#include <cstdio>
#include <string>
#include <string_view>

namespace events_guide {

class Reader {
 public:
  void install(mndw::Plugin &plugin) {
    plugin_ = &plugin;
    plugin.on_ready([this]() { load_cursor(); });
    plugin.on_shutdown([this](int64_t, std::string_view) {
      stopping_ = true;
      save_cursor(true);
    });
  }

 private:
  void report(std::string_view action, const mndw::Status &status) const {
    std::fprintf(stderr, "events %.*s: %s\n", static_cast<int>(action.size()), action.data(), status.name());
  }

  void start_save_timer() {
    save_timer_ = plugin_->every(60'000, [this]() { save_cursor(false); });
    if (!save_timer_.active()) { std::fprintf(stderr, "events save timer: could not be set\n"); }
  }

  void load_cursor() {
    const mndw::Status status = plugin_->storage_get("last-event-id.json", [this](const mndw::Result &result) {
      if (result.ok()) {
        const mndw::json::Doc document = mndw::json::Doc::parse(result.payload());
        const auto id = document.root()["id"].string();
        if (id.has_value()) {
          last_event_id_.assign(*id);
          saved_event_id_ = last_event_id_;
        }
        last_saved_at_ = std::chrono::steady_clock::now();
        subscribe();
        start_save_timer();
      } else if (result.code() == mndw::Code::not_found) {
        last_saved_at_ = std::chrono::steady_clock::now();
        subscribe();
        start_save_timer();
      } else {
        std::fprintf(stderr, "events storage_get: %.*s\n", static_cast<int>(result.message().size()),
                     result.message().data());
        retry(true);
      }
    });
    if (!status.ok()) {
      report("storage_get", status);
      retry(true);
    }
  }

  void subscribe() {
    if (stopping_) { return; }
    mndw::EventsSpec spec;
    spec.topics = {"wan"};
    if (!last_event_id_.empty()) { spec.after = last_event_id_; }
    const mndw::Status status = plugin_->events_subscribe(
        spec, [this](const mndw::Result &result, const mndw::EventsSubscription &subscription) {
          if (!result.ok()) {
            std::fprintf(stderr, "events subscribe: %.*s\n", static_cast<int>(result.message().size()),
                         result.message().data());
            retry(false);
            return;
          }
          read_next(subscription);
        });
    if (!status.ok()) {
      report("subscribe", status);
      retry(false);
    }
  }

  void read_next(mndw::EventsSubscription subscription) {
    const mndw::Status status = subscription.next([this, subscription](const mndw::EventsItem &item) mutable {
      if (item.kind() == mndw::EventsItem::Kind::event) {
        std::fprintf(stderr, "event: %.*s\n", static_cast<int>(item.json().size()), item.json().data());
        if (!item.id().empty()) {
          last_event_id_.assign(item.id());
          save_cursor(false);
        }
        read_next(subscription);
      } else if (item.kind() == mndw::EventsItem::Kind::resync) {
        if (item.reason() == "cursor_expired") {
          std::fprintf(stderr, "events cursor expired; read current WAN state\n");
        }
        read_next(subscription);
      } else if (item.kind() == mndw::EventsItem::Kind::closed) {
        retry(false);
      } else {
        stopping_ = true;
      }
    });
    if (!status.ok()) {
      report("next", status);
      retry(false);
    }
  }

  void retry(bool load_first) {
    if (stopping_) { return; }
    retry_timer_ = plugin_->after(60'000, [this, load_first]() {
      if (load_first) {
        load_cursor();
      } else {
        subscribe();
      }
    });
  }

  void save_cursor(bool force) {
    if (last_event_id_.empty() || last_event_id_ == saved_event_id_) { return; }
    const auto now = std::chrono::steady_clock::now();
    if (!force && now - last_saved_at_ < std::chrono::minutes(1)) { return; }
    if (save_in_flight_) {
      save_again_ = true;
      return;
    }

    const std::string snapshot = last_event_id_;
    mndw::json::Object document;
    document.set("id", snapshot);
    const std::string text = document.text();
    save_in_flight_ = true;
    save_again_ = false;
    const mndw::Status status =
        plugin_->storage_put("last-event-id.json", text, [this, snapshot](const mndw::Result &result) {
          save_in_flight_ = false;
          if (result.ok()) {
            saved_event_id_ = snapshot;
            last_saved_at_ = std::chrono::steady_clock::now();
          } else {
            std::fprintf(stderr, "events storage_put: %.*s\n", static_cast<int>(result.message().size()),
                         result.message().data());
          }
          if (result.ok() && (save_again_ || (stopping_ && last_event_id_ != saved_event_id_))) { save_cursor(true); }
        });
    if (!status.ok()) {
      save_in_flight_ = false;
      report("storage_put", status);
    }
  }

  mndw::Plugin *plugin_ = nullptr;
  mndw::Timer retry_timer_;
  mndw::Timer save_timer_;
  std::string last_event_id_;
  std::string saved_event_id_;
  std::chrono::steady_clock::time_point last_saved_at_{};
  bool save_in_flight_ = false;
  bool save_again_ = false;
  bool stopping_ = false;
};

}  // namespace events_guide

#ifndef MNDW_DOCS_EVENTS_TEST
int main() {
  events_guide::Reader reader;
  mndw::Plugin plugin;
  reader.install(plugin);
  return plugin.run();
}
#endif
