#include "check.hpp"

static_assert(!std::is_copy_constructible_v<mndw::Hello>);
static_assert(!std::is_copy_constructible_v<mndw::Request>);
static_assert(!std::is_copy_constructible_v<mndw::Offer>);
static_assert(!std::is_copy_constructible_v<mndw::Result>);

void handshake_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("handshake", plugin);
  bool called = false;
  plugin.on_hello([&](const mndw::Hello &hello) {
    called = true;
    CHECK(hello.arg_count() == 2);
    CHECK(hello.arg(0) == "--name");
    CHECK(hello.arg(1) == "widget");
    CHECK(hello.args() == std::vector<std::string>({"--name", "widget"}));
    CHECK(hello.plugin_id() == "demo");
    CHECK(hello.plugin_dir() == "/plugins/demo");
    CHECK(hello.data_dir() == "/data/demo");
    CHECK(hello.service("storage") == 1);
    CHECK(hello.service("missing") == 0);
    CHECK(hello.capability("exec:ping"));
    CHECK(!hello.capability("exec:traceroute"));
    return true;
  });
  wrapper_test::feed(
      R"({"args":["--name","widget"],"capabilities":["exec:ping"],"plugin":{"id":"demo","dir":"/plugins/demo","dataDir":"/data/demo"},"proto":1,"services":{"storage":1},"t":"hello"})");
  wrapper_test::pump();
  CHECK(called);
  wrapper_test::expect_frame(R"({"proto":1,"t":"ready"})");

  mndw_event unknown{};
  unknown.kind = 0xffffffffU;
  plugin.dispatch(unknown);

  wrapper_test::feed(R"({"id":0,"op":"ping","t":"call"})");
  std::string_view last;
  CHECK(plugin.dropped(&last) == 1);
  CHECK(last == "a host call without a positive id");
  wrapper_test::end();

  mndw::Plugin rejected;
  wrapper_test::begin("rejected hello", rejected);
  rejected.on_hello([](const mndw::Hello &) { return false; });
  wrapper_test::feed(R"({"args":[],"capabilities":[],"plugin":{"id":"demo"},"proto":1,"services":{},"t":"hello"})");
  wrapper_test::pump();
  wrapper_test::expect_no_output();
  wrapper_test::end();
}
