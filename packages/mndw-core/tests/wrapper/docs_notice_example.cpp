#include "mndw.hpp"

#include <cstdio>

void send_test_notice(mndw::Plugin &plugin) {
  const mndw::NoticeSpec notice{
      .key = "test",
      .level = mndw::NoticeLevel::info,
      .text = "Test notice from the plugin",
      .texts = {{"ru", "Проверочное сообщение от плагина"}},
  };
  const mndw::Status status = plugin.events_publish(notice, [](const mndw::Result &result) {
    if (!result.ok()) {
      std::fprintf(stderr, "notice failed (%s): %.*s\n", mndw_status_name(static_cast<mndw_status>(result.code())),
                   static_cast<int>(result.message().size()), result.message().data());
    }
  });
  if (!status.ok()) { std::fprintf(stderr, "notice failed (%s): notice was not queued\n", status.name()); }
}
