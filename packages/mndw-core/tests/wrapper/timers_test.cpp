#include <memory>
#include <stdexcept>
#include <string>

#include "check.hpp"

void timers_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("timers", plugin);
  wrapper_test::ready();

  int fired = 0;
  mndw::Timer once = plugin.after(0, [&]() { ++fired; });
  CHECK(once.active());
  wrapper_test::expect_frame(R"({"afterMs":0,"everyMs":0,"id":1,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"atMs":0,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(fired == 1 && !once.active());
  wrapper_test::feed(R"({"atMs":1,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(fired == 1);

  struct DropFlag {
    bool *flag;
    ~DropFlag() { *flag = true; }
  };
  bool released = false;
  std::unique_ptr<DropFlag> capture(new DropFlag{&released});
  mndw::Timer failed = plugin.every(100, [state = std::move(capture)]() { CHECK(state != nullptr); });
  CHECK(failed.active());
  wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":2,"op":"timer.set","t":"call","timerId":2})");
  wrapper_test::feed(R"({"code":"limit","id":2,"message":"timer limit","t":"err"})");
  wrapper_test::pump();
  CHECK(!failed.active() && released);

  mndw::Timer before_answer = plugin.after(10, []() {});
  wrapper_test::expect_frame(R"({"afterMs":10,"everyMs":0,"id":3,"op":"timer.set","t":"call","timerId":3})");
  before_answer.cancel();
  CHECK(!before_answer.active());
  wrapper_test::expect_frame(R"({"id":4,"op":"timer.cancel","t":"call","timerId":3})");
  wrapper_test::feed(R"({"id":3,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"cancelled":true,"id":4,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"atMs":2,"t":"timer","timerId":3})");
  wrapper_test::pump();

  mndw::Timer after_answer = plugin.every(100, [&]() { ++fired; });
  wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":5,"op":"timer.set","t":"call","timerId":4})");
  wrapper_test::feed(R"({"id":5,"t":"ok"})");
  wrapper_test::pump();
  after_answer.cancel();
  wrapper_test::expect_frame(R"({"id":6,"op":"timer.cancel","t":"call","timerId":4})");
  wrapper_test::feed(R"({"atMs":3,"t":"timer","timerId":4})");
  wrapper_test::pump();
  CHECK(fired == 1 && !after_answer.active());
  wrapper_test::feed(R"({"cancelled":true,"id":6,"t":"ok"})");
  wrapper_test::pump();

  int self_fired = 0;
  mndw::Timer self;
  self = plugin.every(100, [&]() {
    ++self_fired;
    self.cancel();
  });
  wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":7,"op":"timer.set","t":"call","timerId":5})");
  wrapper_test::feed(R"({"id":7,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"atMs":4,"t":"timer","timerId":5})");
  wrapper_test::pump();
  CHECK(self_fired == 1 && !self.active());
  wrapper_test::expect_frame(R"({"id":8,"op":"timer.cancel","t":"call","timerId":5})");
  wrapper_test::feed(R"({"cancelled":true,"id":8,"t":"ok"})");
  wrapper_test::pump();

  mndw::Timer throwing = plugin.every(100, []() { throw std::runtime_error("timer exploded"); });
  wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":9,"op":"timer.set","t":"call","timerId":6})");
  wrapper_test::feed(R"({"id":9,"t":"ok"})");
  wrapper_test::pump();
  const std::string timer_exception_log = wrapper_test::capture_stderr([]() {
    wrapper_test::feed(R"({"atMs":5,"t":"timer","timerId":6})");
    wrapper_test::pump();
  });
  CHECK(timer_exception_log.find("timer exploded") != std::string::npos);
  CHECK(!throwing.active());
  wrapper_test::expect_frame(R"({"id":10,"op":"timer.cancel","t":"call","timerId":6})");
  wrapper_test::feed(R"({"cancelled":true,"id":10,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::end();

  mndw::Plugin scoped;
  wrapper_test::begin("reply timers", scoped);
  wrapper_test::ready();
  mndw::Reply reply;
  mndw::Timer scoped_timer;
  int scoped_fired = 0;
  scoped.http("scoped", [&](mndw::Request &request) {
    reply = request.defer();
    scoped_timer = reply.after(0, [&]() { ++scoped_fired; });
  });
  wrapper_test::feed(R"({"id":1,"method":"GET","op":"http.request","query":"","route":"scoped","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"afterMs":0,"everyMs":0,"id":1,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  CHECK(reply.respond(200).ok());
  wrapper_test::expect_frame(R"({"id":1,"status":200,"t":"ok"})");
  CHECK(!scoped_timer.active());
  wrapper_test::expect_frame(R"({"id":2,"op":"timer.cancel","t":"call","timerId":1})");
  wrapper_test::feed(R"({"atMs":5,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(scoped_fired == 0);
  wrapper_test::feed(R"({"cancelled":true,"id":2,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::end();

  mndw::Plugin ready_plugin;
  wrapper_test::begin("on ready timer", ready_plugin);
  int ready_fired = 0;
  mndw::Timer ready_timer;
  ready_plugin.on_ready([&]() { ready_timer = ready_plugin.after(0, [&]() { ++ready_fired; }); });
  wrapper_test::feed(
      R"({"args":[],"capabilities":[],"plugin":{"id":"test","dir":"/plugins/test","dataDir":"/data/test"},"proto":1,"services":{},"t":"hello"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"proto":1,"t":"ready"})");
  wrapper_test::expect_frame(R"({"afterMs":0,"everyMs":0,"id":1,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"atMs":0,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(ready_fired == 1 && !ready_timer.active());
  wrapper_test::end();

  mndw::Plugin canceled_scope;
  wrapper_test::begin("canceled reply timer", canceled_scope);
  wrapper_test::ready();
  mndw::Reply canceled_reply;
  mndw::Timer canceled_timer;
  int canceled_timer_fired = 0;
  canceled_scope.http("cancel-timer", [&](mndw::Request &request) {
    canceled_reply = request.defer();
    canceled_timer = canceled_reply.every(100, [&]() { ++canceled_timer_fired; });
  });
  wrapper_test::feed(R"({"id":1,"method":"GET","op":"http.request","query":"","route":"cancel-timer","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":1,"op":"timer.set","t":"call","timerId":1})");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();
  wrapper_test::feed(R"({"id":1,"t":"cancel"})");
  wrapper_test::pump();
  CHECK(canceled_reply.canceled() && !canceled_timer.active());
  wrapper_test::expect_frame(R"({"code":"canceled","id":1,"message":"request canceled","t":"err"})");
  wrapper_test::expect_frame(R"({"id":2,"op":"timer.cancel","t":"call","timerId":1})");
  wrapper_test::feed(R"({"atMs":7,"t":"timer","timerId":1})");
  wrapper_test::pump();
  CHECK(canceled_timer_fired == 0);
  wrapper_test::feed(R"({"cancelled":true,"id":2,"t":"ok"})");
  wrapper_test::pump();
  CHECK(canceled_reply.respond(200).code() == MNDW_E_CANCELED);
  wrapper_test::end();

  mndw::Timer sibling;
  bool sibling_cancel_queued_during_destruction = false;
  struct CancelSiblingOnDrop {
    CancelSiblingOnDrop(mndw::Timer *value, mndw::Plugin *plugin, bool *queued)
        : timer(value), owner(plugin), cancel_was_queued(queued) {}
    mndw::Timer *timer;
    mndw::Plugin *owner;
    bool *cancel_was_queued;
    ~CancelSiblingOnDrop() {
      mndw::detail::TestAccess::set_timer_active(*timer, true);
      timer->cancel();
      *cancel_was_queued = owner->queued_bytes() > 0;
      mndw::detail::TestAccess::set_timer_active(*timer, false);
    }
  };
  {
    mndw::Plugin destroyed;
    wrapper_test::begin("destroy timers", destroyed);
    wrapper_test::ready();
    auto drop = std::make_unique<CancelSiblingOnDrop>(&sibling, &destroyed, &sibling_cancel_queued_during_destruction);
    mndw::Timer trigger = destroyed.after(100, [state = std::move(drop)]() { CHECK(state != nullptr); });
    wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":0,"id":1,"op":"timer.set","t":"call","timerId":1})");
    sibling = destroyed.every(100, []() {});
    wrapper_test::expect_frame(R"({"afterMs":100,"everyMs":100,"id":2,"op":"timer.set","t":"call","timerId":2})");
    CHECK(trigger.active() && sibling.active());
    wrapper_test::end();
  }
  CHECK(!sibling_cancel_queued_during_destruction && !sibling.active());
}
