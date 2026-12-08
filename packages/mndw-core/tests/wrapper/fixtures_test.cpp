#include "check.hpp"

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
void replay(const char *name, size_t count, F &&configure) {
  mndw::Plugin plugin;
  wrapper_test::begin(name, plugin);
  configure(plugin);
  const FixtureFrame *frames = fixture_frames(name);
  CHECK(frames != nullptr);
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
    CHECK(length == expected.size());
    CHECK(std::memcmp(actual, expected.data(), length) == 0);
    CHECK(mndw_core_written(plugin.core(), length) == MNDW_OK);
  }
  wrapper_test::expect_no_output();
  wrapper_test::end();
}

}  // namespace

void fixtures_test() {
  replay("handshake", 3, [](mndw::Plugin &plugin) { plugin.on_hello([](const mndw::Hello &) { return true; }); });

  replay("http-call", 2, [](mndw::Plugin &plugin) {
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

  replay("cancel-call", 3, [](mndw::Plugin &plugin) {
    wrapper_test::ready();
    auto reply = std::make_shared<mndw::Reply>();
    plugin.http("state", [reply](mndw::Request &request) { *reply = request.defer(); });
  });

  replay("storage-calls", 10, [](mndw::Plugin &plugin) {
    wrapper_test::ready();
    CHECK(plugin.storage_put("state", "document", [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
    CHECK(plugin.storage_get("state", [](const mndw::Result &result) { CHECK(result.payload() == "document"); }).ok());
    CHECK(plugin.storage_list([](const mndw::Result &result) { CHECK(result.payload() == R"(["state"])"); }).ok());
    CHECK(plugin.storage_remove("state", [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
    CHECK(plugin.storage_get("state", [](const mndw::Result &result) { CHECK(!result.ok()); }).ok());
  });

  replay("host-timers", 7, [](mndw::Plugin &plugin) {
    auto timer = std::make_shared<mndw::Timer>();
    plugin.on_ready([&plugin, timer]() { *timer = plugin.every(1000, [timer]() { timer->cancel(); }); });
  });
}
