#include <optional>

#include "check.hpp"

// The example of the History section of the C++ backend guide, as a file that the guide shows whole.
#include "docs_history_example.cpp"

void docs_history_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("docs history", plugin);
  wrapper_test::ready();

  CHECK(monitor::write_sample(plugin, 12.5).ok());
  wrapper_test::expect_frame(R"({"id":1,"op":"history.samples","series":"wan","t":"call"})",
                             R"([{"values":{"up":1,"rtt":12.5}}])");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();

  CHECK(monitor::write_sample(plugin, std::nullopt).ok());
  wrapper_test::expect_frame(R"({"id":2,"op":"history.samples","series":"wan","t":"call"})",
                             R"([{"values":{"up":0,"rtt":null}}])");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::pump();

  CHECK(monitor::write_event(plugin, false).ok());
  wrapper_test::expect_frame(R"({"id":3,"op":"history.event","series":"outages","t":"call"})", R"({"type":"down"})");
  wrapper_test::feed(R"({"id":3,"t":"ok"})");
  wrapper_test::pump();

  int down = -1;

  CHECK(monitor::count_minutes_down(plugin, 1800003600000, down).ok());
  wrapper_test::expect_frame(R"({"id":4,"op":"history.query","series":"wan","t":"call"})",
                             "from=1800000000000&to=1800003600000&step=1m&fields=up");
  wrapper_test::feed(
      R"({"id":4,"t":"ok"})",
      R"({"times":[1800000000000,1800000060000,1800000120000],"keys":{"":{"up":{"avg":[1,0.5,null]}}}})");
  wrapper_test::pump();
  CHECK(down == 1);

  // A failed call is logged and leaves the result alone.
  int unchanged = -1;

  CHECK(monitor::count_minutes_down(plugin, 1800003600000, unchanged).ok());
  wrapper_test::expect_frame(R"({"id":5,"op":"history.query","series":"wan","t":"call"})",
                             "from=1800000000000&to=1800003600000&step=1m&fields=up");
  wrapper_test::feed(R"({"code":"not_permitted","id":5,"message":"history is disabled","t":"err"})");
  wrapper_test::pump();
  CHECK(unchanged == -1);
  wrapper_test::end();
}
