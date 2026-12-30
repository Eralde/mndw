#include <chrono>
#include <cstdio>
#include <string>
#include <string_view>

#include "mndw.hpp"
#include "mndw_json.hpp"

#define private public
#define MNDW_DOCS_EVENTS_TEST
#include "docs_events_example.cpp"
#undef MNDW_DOCS_EVENTS_TEST
#undef private

#include "check.hpp"

void docs_events_test() {
  events_guide::Reader reader;
  mndw::Plugin plugin;
  wrapper_test::begin("docs events", plugin);
  reader.install(plugin);
  wrapper_test::ready();

  wrapper_test::expect_frame(R"({"id":1,"name":"last-event-id.json","op":"storage.get","t":"call"})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})", R"({"id":"old-4"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(
      R"({"after":"old-4","id":2,"op":"events.subscribe","t":"call","topics":["wan"],"window":1})");
  wrapper_test::feed(R"({"id":2,"sid":20,"t":"ok","topics":["wan"]})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"afterMs":60000,"everyMs":60000,"id":3,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":3,"t":"ok"})");
  wrapper_test::pump();

  const std::string payload =
      R"({"type":"event","event":{"id":"new-5","ts":10,"topic":"wan.connected","source":"hook","payload":{"up":true}}})";
  wrapper_test::feed(R"({"sid":20,"t":"data"})", payload);
  wrapper_test::pump();
  wrapper_test::expect_frame("{\"bytes\":" + std::to_string(payload.size() + 64) + ",\"sid\":20,\"t\":\"credit\"}");

  const std::string saved_event_id = reader.last_event_id_;
  reader.last_event_id_.assign(1024 * 1024, 'x');
  const std::string refused_save_log = wrapper_test::capture_stderr([&]() { reader.save_cursor(true); });
  reader.last_event_id_ = saved_event_id;
  CHECK(refused_save_log.find("events storage_put") != std::string::npos);
  wrapper_test::expect_no_output();

  mndw_event shutdown{};
  shutdown.kind = MNDW_EV_SHUTDOWN;
  plugin.dispatch(shutdown);
  wrapper_test::expect_frame(R"({"id":4,"name":"last-event-id.json","op":"storage.put","t":"call"})",
                             R"({"id":"new-5"})");
  wrapper_test::feed(R"({"id":4,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::end();
}
