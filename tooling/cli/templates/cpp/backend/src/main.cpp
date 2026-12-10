#include "mndw.hpp"
#include "mndw_json.hpp"

#include <cstdio>
#include <string>

int main() {
  mndw::Plugin plugin;

  plugin.http("hello", [](mndw::Request &request) {
    const std::string body = mndw::json::Object{}.set("message", "Hello from C++").text();
    const mndw::Status status = request.respond(200, {{"content-type", "application/json"}}, body);

    if (!status.ok()) { std::fprintf(stderr, "GET /hello: %s\n", status.name()); }
  });

  return plugin.run();
}
