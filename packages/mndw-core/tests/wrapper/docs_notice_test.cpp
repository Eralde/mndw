#include "docs_notice_example.cpp"

#include "check.hpp"

void docs_notice_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("docs notice example reports a daemon error", plugin);
  wrapper_test::ready();

  send_test_notice(plugin);
  wrapper_test::expect_frame(
      R"({"id":1,"key":"test","level":"info","op":"events.publish","t":"call","text":"Test notice from the plugin","texts":{"ru":"Проверочное сообщение от плагина"}})");
  const std::string reported = wrapper_test::capture_stderr([]() {
    wrapper_test::feed(R"({"code":"bad_request","id":1,"message":"bad_request: notice refused","t":"err"})");
    wrapper_test::pump();
  });
  CHECK(reported == "notice failed (bad_request): bad_request: notice refused\n");

  wrapper_test::end();
}
