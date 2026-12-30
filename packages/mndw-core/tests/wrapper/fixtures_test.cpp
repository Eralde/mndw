#include "check.hpp"

#include <cstdlib>
#include <fstream>
#include <functional>
#include <iterator>
#include <memory>

#include <yyjson.h>

struct FixtureFrame {
  int from_host;
  const unsigned char *bytes;
  size_t len;
  unsigned char repeat_byte;
  size_t repeat_count;
};

extern "C" const FixtureFrame *fixture_frames(const char *name);

namespace {

template <class F>
void replay(const char *name, F &&configure) {
  mndw::Plugin plugin;
  wrapper_test::begin(name, plugin);
  configure(plugin);
  const FixtureFrame *frames = fixture_frames(name);
  CHECK(frames != nullptr);
  const char *directory = std::getenv("MNDW_FIXTURE_DIR");
  CHECK(directory != nullptr);
  std::ifstream file(std::string(directory) + "/" + name + ".json", std::ios::binary);
  CHECK(file.good());
  const std::string text((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
  yyjson_doc *document = yyjson_read(text.data(), text.size(), YYJSON_READ_NOFLAG);
  CHECK(document != nullptr);
  yyjson_val *items = yyjson_obj_get(yyjson_doc_get_root(document), "frames");
  CHECK(yyjson_is_arr(items));
  const size_t count = yyjson_arr_size(items);
  yyjson_doc_free(document);
  for (size_t index = 0; index < count; ++index) {
    const FixtureFrame &entry = frames[index];
    if (entry.from_host != 0) {
      std::string bytes(reinterpret_cast<const char *>(entry.bytes), entry.len);
      bytes.append(entry.repeat_count, static_cast<char>(entry.repeat_byte));
      CHECK(mndw_core_received(plugin.core(), bytes.data(), bytes.size()) == MNDW_OK);
      wrapper_test::pump();
      continue;
    }

    std::string expected(reinterpret_cast<const char *>(entry.bytes), entry.len);
    expected.append(entry.repeat_count, static_cast<char>(entry.repeat_byte));
    const void *actual = nullptr;
    size_t length = 0;
    CHECK(mndw_core_pending_output(plugin.core(), &actual, &length) == MNDW_OK);
    if (length != expected.size() || std::memcmp(actual, expected.data(), std::min(length, expected.size())) != 0) {
      std::fprintf(stderr, "fixture %s frame %zu: expected %zu bytes, got %zu\n", name, index, expected.size(), length);
      std::fprintf(stderr, "expected: %.*s\n", static_cast<int>(expected.size() - 4), expected.data() + 4);
      if (length >= 4) {
        std::fprintf(stderr, "actual:   %.*s\n", static_cast<int>(length - 4), static_cast<const char *>(actual) + 4);
      }
    }
    CHECK(length == expected.size());
    CHECK(std::memcmp(actual, expected.data(), length) == 0);
    CHECK(mndw_core_written(plugin.core(), length) == MNDW_OK);
  }
  wrapper_test::expect_no_output();
  wrapper_test::end();
}

}  // namespace

void fixtures_test() {
  replay("handshake", [](mndw::Plugin &plugin) { plugin.on_hello([](const mndw::Hello &) { return true; }); });

  replay("http-call", [](mndw::Plugin &plugin) {
    wrapper_test::ready();
    plugin.http("state", [](mndw::Request &request) {
      CHECK(request.method() == "POST");
      CHECK(request.query() == "limit=5&debug=1");
      CHECK(request.body() == R"({"limit":5})");
      CHECK(request
                .respond(200, {{"content-type", "application/json"}, {"x-reply", "1"}, {"x-reply", "2"}},
                         R"({"activeRuns":0})")
                .ok());
    });
  });

  replay("cancel-call", [](mndw::Plugin &plugin) {
    wrapper_test::ready();
    auto reply = std::make_shared<mndw::Reply>();
    plugin.http("state", [reply](mndw::Request &request) { *reply = request.defer(); });
  });

  replay("storage-calls", [](mndw::Plugin &plugin) {
    wrapper_test::ready();
    CHECK(plugin.storage_put("state", "document", [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
    CHECK(plugin.storage_get("state", [](const mndw::Result &result) { CHECK(result.payload() == "document"); }).ok());
    CHECK(plugin.storage_list([](const mndw::Result &result) { CHECK(result.payload() == R"(["state"])"); }).ok());
    CHECK(plugin.storage_remove("state", [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
    CHECK(plugin.storage_get("state", [](const mndw::Result &result) { CHECK(!result.ok()); }).ok());
  });

  size_t event_count = 0;
  replay("events-stream", [&event_count](mndw::Plugin &plugin) {
    wrapper_test::ready();
    mndw::EventsSpec spec;
    spec.topics = {"wan"};
    spec.after = "missing";
    const auto subscription = std::make_shared<mndw::EventsSubscription>();
    const auto on_item = std::make_shared<std::function<void(const mndw::EventsItem &)>>();
    const std::weak_ptr<std::function<void(const mndw::EventsItem &)>> next_item = on_item;
    *on_item = [&plugin, subscription, next_item, &event_count](const mndw::EventsItem &item) {
      const auto again = next_item.lock();
      CHECK(again != nullptr);
      if (item.kind() == mndw::EventsItem::Kind::resync) {
        CHECK(item.reason() == "cursor_expired");
        CHECK(item.json().empty());
        CHECK(subscription->next([again](const mndw::EventsItem &next) { (*again)(next); }).ok());
      } else {
        CHECK(item.kind() == mndw::EventsItem::Kind::event);
        CHECK(item.json().find("wan.connected") != std::string_view::npos);
        ++event_count;
        if (event_count == 1) {
          CHECK(subscription->next([again](const mndw::EventsItem &next) { (*again)(next); }).ok());
        } else {
          const mndw::EventsSpec denied{{"wifi"}, std::nullopt};
          CHECK(plugin
                    .events_subscribe(
                        denied,
                        [subscription](const mndw::Result &result, const mndw::EventsSubscription &) {
                          CHECK(!result.ok() && result.code() == mndw::Code::not_permitted);
                          CHECK(subscription->close([](const mndw::Result &closed) { CHECK(closed.ok()); }).ok());
                        })
                    .ok());
        }
      }
    };
    CHECK(plugin
              .events_subscribe(
                  spec,
                  [subscription, on_item](const mndw::Result &result, const mndw::EventsSubscription &started) {
                    CHECK(result.ok() && started.sid() == 1);
                    CHECK(started.topics() == std::vector<std::string>{"wan"});
                    CHECK(!started.dropped().has_value());
                    *subscription = started;
                    CHECK(subscription->next([on_item](const mndw::EventsItem &item) { (*on_item)(item); }).ok());
                  })
              .ok());
  });
  CHECK(event_count == 2);

  replay("host-timers", [](mndw::Plugin &plugin) {
    auto timer = std::make_shared<mndw::Timer>();
    plugin.on_ready([&plugin, timer]() { *timer = plugin.every(1000, [timer]() { timer->cancel(); }); });
  });

  size_t websocket_messages = 0;
  replay("websocket-credits", [&websocket_messages](mndw::Plugin &plugin) {
    wrapper_test::ready();
    plugin.websocket(
        "trace",
        [&websocket_messages](mndw::Socket socket) {
          socket.on_message([&websocket_messages, socket](const mndw::Message &message) mutable {
            if (websocket_messages == 0) {
              CHECK(!message.is_text());
              CHECK(message.data() == std::string_view("\0\xff"
                                                       "A",
                                                       3));
            } else if (websocket_messages == 1) {
              CHECK(message.is_text());
              CHECK(message.data() == "hi");
            } else {
              CHECK(message.is_text());
              CHECK(message.data().empty());
              CHECK(socket.send_text("ok").ok());
              CHECK(socket.close(1000, "done").ok());
            }
            ++websocket_messages;
          });
          socket.on_close([](const mndw::Closed &closed) {
            CHECK(closed.by() == mndw::Closed::By::self);
            CHECK(closed.code() == 1000);
          });
        },
        100);
  });

  replay("credit-per-message", [](mndw::Plugin &plugin) {
    wrapper_test::ready();
    plugin.websocket("trace", [](mndw::Socket) {}, 100);
  });

  replay("websocket-route-direction", [](mndw::Plugin &plugin) {
    plugin.websocket(
        "trace", [](mndw::Socket socket) { CHECK(socket.send_text(std::string(204800, 'x')).ok()); }, 65536);
  });

  replay("route-limits", [](mndw::Plugin &plugin) {
    plugin.websocket(
        "trace",
        [](mndw::Socket socket) {
          socket.on_close([](const mndw::Closed &closed) {
            CHECK(closed.by() == mndw::Closed::By::host);
            CHECK(closed.code() == 1009);
          });
        },
        65536);
  });

  std::vector<std::string> process_lines;
  size_t process_exit_count = 0;
  replay("process-stream", [&process_lines, &process_exit_count](mndw::Plugin &plugin) {
    wrapper_test::ready();
    mndw::ProcessSpec spec;
    spec.path = "traceroute";
    spec.args = {"-n", "example.org"};
    spec.stdout_mode = mndw::ProcessSpec::Stdout::lines;
    CHECK(plugin
              .start(spec,
                     [&process_lines, &process_exit_count](const mndw::Result &result, mndw::Process process) {
                       CHECK(result.ok());
                       CHECK(process.pid() == 1 && process.sid() == 1);
                       process.on_output([&process_lines](std::string_view line) { process_lines.emplace_back(line); });
                       process.on_exit([&process_exit_count](const mndw::Exit &closed) {
                         CHECK(closed.reason() == mndw::Exit::Reason::exit);
                         CHECK(closed.exit_code() == 0 && closed.signal() == 0 && closed.dropped() == 2);
                         CHECK(closed.stderr_tail() == "stderr tail");
                         ++process_exit_count;
                       });
                     })
              .ok());
  });
  CHECK(process_lines == std::vector<std::string>({"hop 1", "hop 2", ""}));
  CHECK(process_exit_count == 1);
}
