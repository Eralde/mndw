#include "check.hpp"

#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

void events_publish() {
  mndw::Plugin plugin;
  wrapper_test::begin("events publish", plugin);
  wrapper_test::ready();

  const mndw::NoticeSpec notice{
      .key = "backup.failed",
      .level = mndw::NoticeLevel::error,
      .text = "Backup failed: disk not found",
      .texts = {{"pt-br", "Falha no backup: disco nao encontrado"}, {"en", "Backup failed: disk not found"}},
  };
  size_t succeeded = 0;
  CHECK(plugin
            .events_publish(notice,
                            [&succeeded](const mndw::Result &result) {
                              CHECK(result.ok());
                              ++succeeded;
                            })
            .ok());
  wrapper_test::expect_frame(
      R"({"id":1,"key":"backup.failed","level":"error","op":"events.publish","t":"call","text":"Backup failed: disk not found","texts":{"en":"Backup failed: disk not found","pt-br":"Falha no backup: disco nao encontrado"}})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  CHECK(succeeded == 1);

  mndw::NoticeSpec invalid = notice;
  invalid.key = "Backup Failed";
  size_t refused = 0;
  CHECK(plugin
            .events_publish(invalid,
                            [&refused](const mndw::Result &result) {
                              CHECK(result.code() == mndw::Code::bad_request);
                              CHECK(result.message() == "bad_request: key: must be lowercase");
                              ++refused;
                            })
            .ok());
  wrapper_test::expect_frame(
      R"({"id":2,"key":"Backup Failed","level":"error","op":"events.publish","t":"call","text":"Backup failed: disk not found","texts":{"en":"Backup failed: disk not found","pt-br":"Falha no backup: disco nao encontrado"}})");
  wrapper_test::feed(R"({"code":"bad_request","id":2,"message":"bad_request: key: must be lowercase","t":"err"})");
  wrapper_test::pump();
  CHECK(refused == 1);
  wrapper_test::end();
}

void notice_spec_owns_temporary_strings() {
  mndw::Plugin plugin;
  wrapper_test::begin("notice spec owns temporary strings", plugin);
  wrapper_test::ready();

  mndw::NoticeSpec notice;
  notice.key = std::string("backup.") + "failed";
  notice.level = mndw::NoticeLevel::info;
  notice.text = std::string("Backup failed: ") + "disk not found";
  notice.texts.push_back({std::string("ru"), std::string("Резервное копирование не удалось: ") + "диск не найден"});
  CHECK(plugin.events_publish(notice, [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
  wrapper_test::expect_frame(
      R"({"id":1,"key":"backup.failed","level":"info","op":"events.publish","t":"call","text":"Backup failed: disk not found","texts":{"ru":"Резервное копирование не удалось: диск не найден"}})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::end();
}

void notice_level_names() {
  mndw::Plugin plugin;
  wrapper_test::begin("notice levels serialize their names", plugin);
  wrapper_test::ready();

  mndw::NoticeSpec notice{
      .key = "backup.failed",
      .level = mndw::NoticeLevel::info,
      .text = "Backup failed",
      .texts = {},
  };
  const mndw::NoticeLevel levels[] = {mndw::NoticeLevel::info, mndw::NoticeLevel::warning, mndw::NoticeLevel::error};
  const char *const names[] = {"info", "warning", "error"};
  for (size_t index = 0; index < 3; index++) {
    notice.level = levels[index];
    CHECK(plugin.events_publish(notice, [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
    const std::string header = "{\"id\":" + std::to_string(index + 1) + ",\"key\":\"backup.failed\",\"level\":\"" +
                               names[index] + "\",\"op\":\"events.publish\",\"t\":\"call\",\"text\":\"Backup failed\"}";
    wrapper_test::expect_frame(header);
    wrapper_test::feed("{\"id\":" + std::to_string(index + 1) + ",\"t\":\"ok\"}");
    wrapper_test::pump();
  }
  wrapper_test::end();
}

void events_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("events subscriptions", plugin);
  wrapper_test::ready();

  mndw::EventsSpec spec;
  spec.topics = {"wan", "wifi"};
  spec.after = "cursor-4";
  mndw::EventsSubscription subscription;
  CHECK(plugin
            .events_subscribe(spec,
                              [&subscription](const mndw::Result &result, const mndw::EventsSubscription &started) {
                                CHECK(result.ok() && started.sid() == 20 && started.open());
                                CHECK(started.topics() == std::vector<std::string>{"wan"});
                                CHECK(started.dropped().has_value() &&
                                      *started.dropped() == std::vector<std::string>{"wifi"});
                                subscription = started;
                              })
            .ok());
  wrapper_test::expect_frame(
      R"({"after":"cursor-4","id":1,"op":"events.subscribe","t":"call","topics":["wan","wifi"],"window":1})");
  wrapper_test::feed(R"({"dropped":["wifi"],"id":1,"sid":20,"t":"ok","topics":["wan"]})");
  wrapper_test::pump();

  const std::string started = R"({"type":"resync","reason":"started"})";
  size_t resync_count = 0;
  CHECK(subscription
            .next([&resync_count](const mndw::EventsItem &item) {
              CHECK(item.kind() == mndw::EventsItem::Kind::resync && item.reason() == "started");
              CHECK(item.json().empty() && item.id().empty());
              ++resync_count;
            })
            .ok());
  wrapper_test::feed(R"({"sid":20,"t":"data"})", started);
  wrapper_test::pump();
  CHECK(resync_count == 1);
  wrapper_test::expect_frame("{\"bytes\":" + std::to_string(started.size() + 64) + ",\"sid\":20,\"t\":\"credit\"}");

  size_t first_reader = 0;
  size_t second_reader = 0;
  CHECK(
      subscription
          .next([&first_reader](const mndw::EventsItem &item) {
            CHECK(item.kind() == mndw::EventsItem::Kind::event);
            CHECK(
                item.json() ==
                R"({"id":"e-5","ts":10,"topic":"wan.connected","source":"hook","payload":{"up":true},"future":true})");
            CHECK(item.id() == "e-5");
            ++first_reader;
          })
          .ok());
  CHECK(subscription.next([&second_reader](const mndw::EventsItem &) { ++second_reader; }).code() == MNDW_E_BUSY);
  const std::string event =
      R"({"type":"event","event":{"id":"e-5","ts":10,"topic":"wan.connected","source":"hook","payload":{"up":true},"future":true}})";
  wrapper_test::feed(R"({"sid":20,"t":"data"})", event);
  wrapper_test::pump();
  CHECK(first_reader == 1 && second_reader == 0);
  wrapper_test::expect_frame("{\"bytes\":" + std::to_string(event.size() + 64) + ",\"sid\":20,\"t\":\"credit\"}");

  size_t closed = 0;
  CHECK(subscription
            .next([&closed](const mndw::EventsItem &item) {
              CHECK(item.kind() == mndw::EventsItem::Kind::closed && item.reason() == "closed");
              ++closed;
            })
            .ok());
  wrapper_test::feed(R"({"reason":"closed","sid":20,"t":"close"})");
  wrapper_test::pump();
  CHECK(closed == 1 && !subscription.open());
  CHECK(subscription.close([](const mndw::Result &) {}).code() == MNDW_E_CLOSED);

  mndw::EventsSubscription canceled;
  CHECK(plugin
            .events_subscribe(
                mndw::EventsSpec{{"wan"}, std::nullopt},
                [&canceled](const mndw::Result &result, const mndw::EventsSubscription &started_subscription) {
                  CHECK(result.ok() && started_subscription.sid() == 21);
                  canceled = started_subscription;
                })
            .ok());
  wrapper_test::expect_frame(R"({"id":2,"op":"events.subscribe","t":"call","topics":["wan"],"window":1})");
  wrapper_test::feed(R"({"id":2,"sid":21,"t":"ok","topics":["wan"]})");
  wrapper_test::pump();
  size_t canceled_count = 0;
  CHECK(canceled
            .next([&canceled_count](const mndw::EventsItem &item) {
              CHECK(item.kind() == mndw::EventsItem::Kind::canceled && item.reason() == "canceled");
              ++canceled_count;
            })
            .ok());
  mndw_event shutdown{};
  shutdown.kind = MNDW_EV_SHUTDOWN;
  shutdown.deadline_ms = 1000;
  plugin.dispatch(shutdown);
  wrapper_test::expect_no_output();
  CHECK(canceled_count == 1);
  CHECK(!canceled.open());
  wrapper_test::pump();
  CHECK(canceled_count == 1 && !canceled.open());
  wrapper_test::end();
}

static mndw::EventsSubscription subscribe(mndw::Plugin &plugin, uint64_t call_id, uint64_t sid) {
  mndw::EventsSubscription subscription;
  mndw::EventsSpec spec;
  spec.topics = {"wan"};
  CHECK(plugin
            .events_subscribe(spec,
                              [&subscription](const mndw::Result &result, const mndw::EventsSubscription &started) {
                                CHECK(result.ok());
                                subscription = started;
                              })
            .ok());
  wrapper_test::expect_frame("{\"id\":" + std::to_string(call_id) +
                             ",\"op\":\"events.subscribe\",\"t\":\"call\",\"topics\":[\"wan\"],\"window\":1}");
  wrapper_test::feed("{\"id\":" + std::to_string(call_id) + ",\"sid\":" + std::to_string(sid) +
                     ",\"t\":\"ok\",\"topics\":[\"wan\"]}");
  wrapper_test::pump();
  return subscription;
}

static std::string event_item(std::string_view id) {
  return "{\"type\":\"event\",\"event\":{\"id\":\"" + std::string(id) +
         "\",\"ts\":10,\"topic\":\"wan.connected\",\"source\":\"hook\",\"payload\":{\"up\":true}}}";
}

void events_queued_items_stay_ordered_before_closed() {
  mndw::Plugin plugin;
  wrapper_test::begin("events queued items before close", plugin);
  wrapper_test::ready();
  mndw::EventsSubscription subscription = subscribe(plugin, 1, 20);

  const std::string first = event_item("e-1");
  const std::string second = event_item("e-2");
  wrapper_test::feed(R"({"sid":20,"t":"data"})", first);
  wrapper_test::feed(R"({"sid":20,"t":"data"})", second);
  wrapper_test::pump();
  CHECK(subscription.close().ok());
  wrapper_test::expect_frame(R"({"id":2,"op":"events.unsubscribe","sid":20,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::feed(R"({"reason":"unsubscribed","sid":20,"t":"close"})");
  wrapper_test::pump();

  bool inside_callback = false;
  std::vector<std::string> ids;
  CHECK(subscription
            .next([&](const mndw::EventsItem &item) {
              CHECK(!inside_callback);
              inside_callback = true;
              CHECK(item.kind() == mndw::EventsItem::Kind::event);
              ids.emplace_back(item.id());
              if (ids.size() == 1) {
                CHECK(subscription
                          .next([&](const mndw::EventsItem &queued) {
                            CHECK(!inside_callback);
                            inside_callback = true;
                            CHECK(queued.kind() == mndw::EventsItem::Kind::event);
                            ids.emplace_back(queued.id());
                            CHECK(subscription
                                      .next([&](const mndw::EventsItem &closed) {
                                        CHECK(!inside_callback);
                                        CHECK(closed.kind() == mndw::EventsItem::Kind::closed);
                                        ids.emplace_back("closed");
                                      })
                                      .ok());
                            inside_callback = false;
                          })
                          .ok());
              }
              inside_callback = false;
            })
            .ok());
  CHECK(ids.empty());
  mndw_event wake{};
  wake.kind = MNDW_EV_TIMER;
  plugin.dispatch(wake);

  CHECK((ids == std::vector<std::string>{"e-1", "e-2", "closed"}));
  wrapper_test::expect_no_output();
  wrapper_test::end();
}

void events_close_and_refusal_release_the_subscription() {
  mndw::Plugin plugin;
  wrapper_test::begin("events close and refusal", plugin);
  wrapper_test::ready();

  mndw::EventsSubscription refused;
  mndw::EventsSpec spec;
  spec.topics = {"wifi"};
  CHECK(plugin
            .events_subscribe(spec,
                              [&refused](const mndw::Result &result, const mndw::EventsSubscription &started) {
                                CHECK(!result.ok() && result.code() == mndw::Code::not_permitted);
                                refused = started;
                              })
            .ok());
  wrapper_test::expect_frame(R"({"id":1,"op":"events.subscribe","t":"call","topics":["wifi"],"window":1})");
  wrapper_test::feed(R"({"code":"not_permitted","id":1,"message":"topic denied","t":"err"})");
  wrapper_test::pump();

  mndw::EventsSubscription subscription = subscribe(plugin, 2, 21);
  CHECK(subscription.close().ok());
  CHECK(subscription.close().code() == MNDW_E_STATE);
  wrapper_test::expect_frame(R"({"id":3,"op":"events.unsubscribe","sid":21,"t":"call"})");
  wrapper_test::feed(R"({"id":3,"t":"ok"})");
  wrapper_test::feed(R"({"reason":"unsubscribed","sid":21,"t":"close"})");
  wrapper_test::pump();
  CHECK(!subscription.open());
  size_t closed_again = 0;
  CHECK(subscription
            .next([&closed_again](const mndw::EventsItem &item) {
              CHECK(item.kind() == mndw::EventsItem::Kind::closed);
              ++closed_again;
            })
            .ok());
  CHECK(closed_again == 0);
  mndw_event wake{};
  wake.kind = MNDW_EV_TIMER;
  plugin.dispatch(wake);
  CHECK(closed_again == 1);

  mndw::EventsSubscription reopened = subscribe(plugin, 4, 22);
  CHECK(reopened.open());
  CHECK(reopened.close().ok());
  wrapper_test::expect_frame(R"({"id":5,"op":"events.unsubscribe","sid":22,"t":"call"})");
  wrapper_test::feed(R"({"id":5,"t":"ok"})");
  wrapper_test::feed(R"({"reason":"unsubscribed","sid":22,"t":"close"})");
  wrapper_test::pump();
  CHECK(!reopened.open());
  wrapper_test::end();
}

void events_late_subscribe_is_canceled_on_shutdown() {
  mndw::Plugin plugin;
  wrapper_test::begin("events late subscribe at shutdown", plugin);
  wrapper_test::ready();
  bool start_called = false;
  bool canceled_called = false;
  mndw::EventsSubscription late_subscription;
  mndw::EventsSpec spec;
  spec.topics = {"wan"};
  CHECK(plugin
            .events_subscribe(spec,
                              [&](const mndw::Result &result, const mndw::EventsSubscription &subscription) {
                                CHECK(result.ok() && subscription.sid() == 30 && !subscription.open());
                                start_called = true;
                                late_subscription = subscription;
                              })
            .ok());
  wrapper_test::expect_frame(R"({"id":1,"op":"events.subscribe","t":"call","topics":["wan"],"window":1})");

  mndw_event shutdown{};
  shutdown.kind = MNDW_EV_SHUTDOWN;
  shutdown.deadline_ms = 1000;
  plugin.dispatch(shutdown);
  wrapper_test::feed(R"({"id":1,"sid":30,"t":"ok","topics":["wan"]})");
  wrapper_test::pump();

  CHECK(start_called);
  CHECK(late_subscription
            .next([&canceled_called](const mndw::EventsItem &item) {
              CHECK(item.kind() == mndw::EventsItem::Kind::canceled && item.reason() == "canceled");
              canceled_called = true;
            })
            .ok());
  mndw_event wake{};
  wake.kind = MNDW_EV_TIMER;
  plugin.dispatch(wake);
  CHECK(canceled_called);
  wrapper_test::expect_frame(R"({"id":2,"op":"events.unsubscribe","sid":30,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::feed(R"({"reason":"unsubscribed","sid":30,"t":"close"})");
  wrapper_test::pump();
  wrapper_test::end();
}

void events_exception_closes_subscription_and_connection_end_cancels() {
  mndw::Plugin plugin;
  wrapper_test::begin("events callback exception and connection end", plugin);
  wrapper_test::ready();
  mndw::EventsSubscription subscription = subscribe(plugin, 1, 20);
  CHECK(subscription.next([](const mndw::EventsItem &) { throw std::runtime_error("read failed"); }).ok());
  const std::string event = event_item("e-1");
  wrapper_test::feed(R"({"sid":20,"t":"data"})", event);
  wrapper_test::pump();
  wrapper_test::expect_frame("{\"bytes\":" + std::to_string(event.size() + 64) + ",\"sid\":20,\"t\":\"credit\"}");
  wrapper_test::expect_frame(R"({"id":2,"op":"events.unsubscribe","sid":20,"t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::feed(R"({"reason":"unsubscribed","sid":20,"t":"close"})");
  wrapper_test::pump();
  CHECK(!subscription.open());

  mndw::EventsSubscription throwing;
  CHECK(plugin
            .events_subscribe(mndw::EventsSpec{{"wan"}, std::nullopt},
                              [](const mndw::Result &, const mndw::EventsSubscription &) {
                                throw std::runtime_error("subscribe callback failed");
                              })
            .ok());
  wrapper_test::expect_frame(R"({"id":3,"op":"events.subscribe","t":"call","topics":["wan"],"window":1})");
  wrapper_test::feed(R"({"id":3,"sid":21,"t":"ok","topics":["wan"]})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":4,"op":"events.unsubscribe","sid":21,"t":"call"})");
  wrapper_test::feed(R"({"id":4,"t":"ok"})");
  wrapper_test::feed(R"({"reason":"unsubscribed","sid":21,"t":"close"})");
  wrapper_test::pump();

  mndw::EventsSubscription ending = subscribe(plugin, 5, 22);
  size_t canceled = 0;
  CHECK(ending
            .next([&canceled](const mndw::EventsItem &item) {
              CHECK(item.kind() == mndw::EventsItem::Kind::canceled && item.reason() == "canceled");
              ++canceled;
            })
            .ok());
  CHECK(mndw_core_end(plugin.core()) == MNDW_OK);
  wrapper_test::pump();
  CHECK(canceled == 1 && !ending.open());
  wrapper_test::end();
}

void events_plugin_destruction_releases_waiter_callback() {
  size_t destroyed = 0;
  {
    mndw::Plugin plugin;
    wrapper_test::begin("events plugin destruction releases callback", plugin);
    wrapper_test::ready();
    mndw::EventsSubscription subscription = subscribe(plugin, 1, 20);
    auto lifetime = std::shared_ptr<int>(new int(0), [&destroyed](int *value) {
      ++destroyed;
      delete value;
    });
    CHECK(subscription
              .next([subscription, lifetime](const mndw::EventsItem &) {
                CHECK(subscription.sid() == 20);
                (void)lifetime;
              })
              .ok());
    lifetime.reset();
    wrapper_test::end();
  }
  CHECK(destroyed == 1);
}
