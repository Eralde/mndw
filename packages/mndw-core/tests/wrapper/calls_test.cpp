#include <string>
#include <utility>

#include "check.hpp"

static void history_calls();

void calls_test() {
  mndw::Plugin plugin;
  wrapper_test::begin("calls", plugin);
  wrapper_test::ready();

  CHECK(plugin.storage_put("state", "document", [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
  wrapper_test::expect_frame(R"({"id":1,"name":"state","op":"storage.put","t":"call"})", "document");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();

  CHECK(plugin
            .storage_get("state",
                         [](const mndw::Result &result) {
                           CHECK(result.ok());
                           CHECK(result.payload() == "document");
                         })
            .ok());
  wrapper_test::expect_frame(R"({"id":2,"name":"state","op":"storage.get","t":"call"})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})", "document");
  wrapper_test::pump();

  CHECK(plugin.storage_list([](const mndw::Result &result) { CHECK(result.payload() == "[\"state\"]"); }).ok());
  wrapper_test::expect_frame(R"({"id":3,"op":"storage.list","t":"call"})");
  wrapper_test::feed(R"({"id":3,"t":"ok"})", "[\"state\"]");
  wrapper_test::pump();

  CHECK(plugin.storage_remove("state", [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
  wrapper_test::expect_frame(R"({"id":4,"name":"state","op":"storage.remove","t":"call"})");
  wrapper_test::feed(R"({"id":4,"t":"ok"})");
  wrapper_test::pump();

  CHECK(plugin
            .storage_get("state",
                         [](const mndw::Result &result) {
                           CHECK(result.code() == mndw::Code::not_found);
                           CHECK(result.message() == "not_found: no document \"state\"");
                         })
            .ok());
  wrapper_test::expect_frame(R"({"id":5,"name":"state","op":"storage.get","t":"call"})");
  wrapper_test::feed(R"({"code":"not_found","id":5,"message":"not_found: no document \"state\"","t":"err"})");
  wrapper_test::pump();

  CHECK(plugin
            .rci_targets([](const mndw::Result &result) {
              CHECK(result.ok());
              CHECK(result.payload() == R"([{"identity":"node-1","name":"Node 1","mac":"aa:bb:cc:dd:ee:ff"}])");
            })
            .ok());
  wrapper_test::expect_frame(R"({"id":6,"op":"rci.targets","t":"call"})");
  wrapper_test::feed(R"({"id":6,"t":"ok"})", R"([{"identity":"node-1","name":"Node 1","mac":"aa:bb:cc:dd:ee:ff"}])");
  wrapper_test::pump();
  CHECK(plugin
            .rci_request("node-1", "POST", "rci/show/version", R"({"enabled":true})",
                         [](const mndw::Result &result) {
                           CHECK(result.ok());
                           CHECK(result.status() == 200);
                           CHECK(result.payload() == R"({"ok":true})");
                         })
            .ok());
  wrapper_test::expect_frame(
      R"({"id":7,"method":"POST","op":"rci.request","path":"rci/show/version","t":"call","target":"node-1"})",
      R"({"enabled":true})");
  wrapper_test::feed(R"({"id":7,"status":200,"t":"ok"})", R"({"ok":true})");
  wrapper_test::pump();

  CHECK(plugin
            .rci_request("offline", "GET", "rci/show/version", {},
                         [](const mndw::Result &result) {
                           CHECK(result.code() == mndw::Code::target_unreachable);
                           CHECK(result.message() == "target_unreachable: RCI session answered: target-unreachable");
                         })
            .ok());
  wrapper_test::expect_frame(
      R"({"id":8,"method":"GET","op":"rci.request","path":"rci/show/version","t":"call","target":"offline"})");
  wrapper_test::feed(
      R"({"code":"target_unreachable","id":8,"message":"target_unreachable: RCI session answered: target-unreachable","t":"err"})");
  wrapper_test::pump();

  mndw::ProcessSpec spec;
  spec.path = "traceroute";
  spec.args = {"--version"};
  CHECK(plugin
            .capture(spec,
                     [](const mndw::Capture &result) {
                       CHECK(result.ok());
                       CHECK(result.exit_code() == 0);
                       CHECK(result.signal() == 0);
                       CHECK(result.out() == "version 1\n");
                       CHECK(result.err() == "warning\n");
                     })
            .ok());
  wrapper_test::expect_frame(
      R"({"args":["--version"],"id":9,"op":"process.capture","path":"traceroute","scope":"plugin","t":"call"})");
  wrapper_test::feed(R"({"exitCode":0,"id":9,"signal":0,"stdoutBytes":10,"t":"ok"})", "version 1\nwarning\n");
  wrapper_test::pump();

  const std::string large(1024 * 1024, 'x');
  CHECK(plugin
            .storage_put("state", large,
                         [](const mndw::Result &result) {
                           CHECK(result.code() == mndw::Code::busy);
                           CHECK(result.message() == "guest call payload budget is full");
                         })
            .ok());
  wrapper_test::expect_frame(R"({"id":10,"name":"state","op":"storage.put","t":"call"})", large);
  wrapper_test::feed(R"({"code":"busy","id":10,"message":"guest call payload budget is full","t":"err"})");
  wrapper_test::pump();
  CHECK(plugin.storage_put("large", large, [](const mndw::Result &result) { CHECK(result.ok()); }).ok());
  wrapper_test::expect_frame(R"({"id":11,"name":"large","op":"storage.put","t":"call"})", large);
  wrapper_test::feed(R"({"id":11,"t":"ok"})");
  wrapper_test::pump();
  CHECK(plugin
            .rci_request("router", "POST", "rci/show/version", "{}",
                         [](const mndw::Result &result) {
                           CHECK(result.ok());
                           CHECK(result.status() == 200);
                           CHECK(result.payload().size() == 1024 * 1024);
                         })
            .ok());
  wrapper_test::expect_frame(
      R"({"id":12,"method":"POST","op":"rci.request","path":"rci/show/version","t":"call","target":"router"})", "{}");
  wrapper_test::feed(R"({"id":12,"status":200,"t":"ok"})", std::string(1024 * 1024, '1'));
  wrapper_test::pump();

  bool nested = false;
  CHECK(plugin
            .storage_get(
                "nested",
                [&](const mndw::Result &result) {
                  CHECK(result.ok());
                  nested = plugin.storage_remove("nested", [](const mndw::Result &inner) { CHECK(inner.ok()); }).ok();
                })
            .ok());
  wrapper_test::expect_frame(R"({"id":13,"name":"nested","op":"storage.get","t":"call"})");
  wrapper_test::feed(R"({"id":13,"t":"ok"})");
  wrapper_test::pump();
  CHECK(nested);
  wrapper_test::expect_frame(R"({"id":14,"name":"nested","op":"storage.remove","t":"call"})");
  wrapper_test::feed(R"({"id":14,"t":"ok"})");
  wrapper_test::pump();

  mndw::Plugin scoped_capture;
  wrapper_test::begin("reply capture", scoped_capture);
  wrapper_test::ready();
  mndw::ProcessSpec request_process;
  request_process.path = "echo";
  request_process.args = {"--version"};
  scoped_capture.http("capture", [&](mndw::Request &request) {
    auto reply = std::make_shared<mndw::Reply>(request.defer());
    CHECK(reply
              ->capture(request_process,
                        [reply](const mndw::Capture &result) {
                          CHECK(result.ok());
                          CHECK(result.out() == "captured\n");
                          CHECK(reply->respond(200, {}, "done").ok());
                        })
              .ok());
  });
  wrapper_test::feed(R"({"id":1,"method":"GET","op":"http.request","query":"","route":"capture","t":"call"})");
  wrapper_test::pump();
  wrapper_test::expect_frame(
      R"({"args":["--version"],"id":1,"op":"process.capture","path":"echo","scope":{"call":1},"t":"call"})");
  wrapper_test::feed(R"({"exitCode":0,"id":1,"signal":0,"stdoutBytes":9,"t":"ok"})", "captured\n");
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"status":200,"t":"ok"})", "done");
  wrapper_test::end();

  mndw::Plugin mistakes;
  wrapper_test::begin("status logging", mistakes);
  const std::string mistake_log = wrapper_test::capture_stderr([&]() {
    for (int index = 0; index < 9; ++index) {
      const mndw::Timer failed = mistakes.after(0, []() {});
      CHECK(!failed.active());
    }
  });
  CHECK(wrapper_test::occurrences(mistake_log, "mndw: ") == 9);
  CHECK(wrapper_test::occurrences(mistake_log, "state: ") == 8);
  CHECK(mistake_log.find("not valid before mndw_core_ready") != std::string::npos);
  CHECK(mistake_log.find("further state/argument/limit errors suppressed") != std::string::npos);
  wrapper_test::end();

  mndw::Plugin before_ready;
  wrapper_test::begin("call rejected", before_ready);
  bool invoked = false;
  bool destroyed = false;
  struct DropFlag {
    bool *flag;
    ~DropFlag() { *flag = true; }
  };
  std::unique_ptr<DropFlag> capture(new DropFlag{&destroyed});
  const mndw::Status refused =
      before_ready.storage_get("state", [state = std::move(capture), &invoked](const mndw::Result &) {
        invoked = true;
        CHECK(state != nullptr);
      });
  CHECK(refused.code() == MNDW_E_STATE);
  CHECK(!invoked && destroyed);
  wrapper_test::expect_no_output();
  wrapper_test::end();

  {
    mndw::Plugin abandoned;
    wrapper_test::begin("destroy pending", abandoned);
    wrapper_test::ready();
    CHECK(abandoned.storage_get("pending", [](const mndw::Result &) {}).ok());
    wrapper_test::expect_frame(R"({"id":1,"name":"pending","op":"storage.get","t":"call"})");
    wrapper_test::end();
  }

  mndw::Plugin failures;
  wrapper_test::begin("call failures", failures);
  wrapper_test::ready();
  wrapper_test::feed(
      R"({"headers":{},"id":1,"method":"GET","op":"http.request","query":"","route":"large","t":"call"})");
  failures.http("large", [&](mndw::Request &request) {
    mndw::Reply reply = request.defer();
    const std::string too_large(1024 * 1024 + 1, 'x');
    const mndw::Status result =
        failures.storage_put("large", too_large, [reply = std::move(reply)](const mndw::Result &) mutable {});
    CHECK(result.code() == MNDW_E_LIMIT);
  });
  wrapper_test::pump();
  wrapper_test::expect_frame(R"({"id":1,"status":500,"t":"ok"})");
  wrapper_test::end();

  mndw::Plugin pending;
  wrapper_test::begin("pending calls", pending);
  wrapper_test::ready();
  int closed_count = 0;
  CHECK(pending
            .storage_get("state",
                         [&](const mndw::Result &result) {
                           CHECK(result.code() == mndw::Code::closed);
                           ++closed_count;
                         })
            .ok());
  wrapper_test::expect_frame(R"({"id":1,"name":"state","op":"storage.get","t":"call"})");
  mndw_event foreign{};
  foreign.kind = MNDW_EV_CALL_RESULT;
  foreign.tag = 0;
  pending.dispatch(foreign);
  CHECK(closed_count == 0);
  CHECK(mndw_core_end(pending.core()) == MNDW_OK);
  wrapper_test::pump();
  CHECK(closed_count == 1);
  wrapper_test::end();
  history_calls();
}

static void history_calls() {
  mndw::Plugin plugin;
  wrapper_test::begin("history calls", plugin);
  wrapper_test::ready();

  CHECK(plugin
            .history_write_samples("wan", R"([{"values":{"up":null}}])",
                                   [](const mndw::Result &result) {
                                     CHECK(result.ok());
                                     CHECK(result.payload().empty());
                                   })
            .ok());
  wrapper_test::expect_frame(R"({"id":1,"op":"history.samples","series":"wan","t":"call"})",
                             R"([{"values":{"up":null}}])");
  wrapper_test::feed(R"({"id":1,"t":"ok"})");
  wrapper_test::pump();

  CHECK(plugin
            .history_write_event("outages", R"({"type":"down","agoMs":15000})",
                                 [](const mndw::Result &result) { CHECK(result.ok()); })
            .ok());
  wrapper_test::expect_frame(R"({"id":2,"op":"history.event","series":"outages","t":"call"})",
                             R"({"type":"down","agoMs":15000})");
  wrapper_test::feed(R"({"id":2,"t":"ok"})");
  wrapper_test::pump();

  const std::string answer = "[{\"avg\":[null],\"count\":[0]}]";
  CHECK(plugin
            .history_query("wan", "from=1800000000000&to=1800003600000&step=1h",
                           [&answer](const mndw::Result &result) {
                             CHECK(result.ok());
                             CHECK(result.payload() == answer);
                           })
            .ok());
  wrapper_test::expect_frame(R"({"id":3,"op":"history.query","series":"wan","t":"call"})",
                             "from=1800000000000&to=1800003600000&step=1h");
  wrapper_test::feed(R"({"id":3,"t":"ok"})", answer);
  wrapper_test::pump();

  CHECK(plugin
            .history_events("outages", "from=1799996400000&to=1800003600000&types=down",
                            [](const mndw::Result &result) {
                              CHECK(result.ok());
                              CHECK(result.payload().find("\"type\":\"down\"") != std::string_view::npos);
                            })
            .ok());
  wrapper_test::expect_frame(R"({"id":4,"op":"history.events","series":"outages","t":"call"})",
                             "from=1799996400000&to=1800003600000&types=down");
  wrapper_test::feed(R"({"id":4,"t":"ok"})", R"({"events":[{"type":"down"}]})");
  wrapper_test::pump();

  CHECK(plugin
            .history_status([](const mndw::Result &result) {
              CHECK(result.ok());
              CHECK(result.payload().find("\"anchored\":true") != std::string_view::npos);
            })
            .ok());
  wrapper_test::expect_frame(R"({"id":5,"op":"history.status","t":"call"})");
  wrapper_test::feed(R"({"id":5,"t":"ok"})", R"({"enabled":true,"anchored":true})");
  wrapper_test::pump();

  CHECK(plugin
            .history_query("wan", "from=0&to=1&step=1m",
                           [](const mndw::Result &result) {
                             CHECK(result.code() == mndw::Code::busy);
                             CHECK(result.message() == "history is busy");
                           })
            .ok());
  wrapper_test::expect_frame(R"({"id":6,"op":"history.query","series":"wan","t":"call"})", "from=0&to=1&step=1m");
  wrapper_test::feed(R"({"code":"busy","id":6,"message":"history is busy","t":"err"})");
  wrapper_test::pump();

  const std::string bounded_answer = "[" + std::string(262142, ' ') + "]";
  CHECK(bounded_answer.size() == 262144);
  bool received_bounded_answer = false;
  CHECK(plugin
            .history_query("wan", "from=1800000000000&to=1800003600000&step=1h",
                           [&bounded_answer, &received_bounded_answer](const mndw::Result &result) {
                             CHECK(result.ok());
                             CHECK(result.payload() == bounded_answer);
                             CHECK(result.payload().data() == mndw::detail::TestAccess::result_payload_data(result));
                             received_bounded_answer = true;
                           })
            .ok());
  wrapper_test::expect_frame(R"({"id":7,"op":"history.query","series":"wan","t":"call"})",
                             "from=1800000000000&to=1800003600000&step=1h");
  wrapper_test::feed(R"({"id":7,"t":"ok"})", bounded_answer);
  wrapper_test::pump();
  CHECK(received_bounded_answer);

  const std::string too_large(1024 * 1024 + 1, 'x');
  CHECK(plugin.history_write_samples("wan", too_large, [](const mndw::Result &) {}).code() == MNDW_E_LIMIT);
  wrapper_test::expect_no_output();
  wrapper_test::end();
}
