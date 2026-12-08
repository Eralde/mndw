#include <mndw.hpp>

int main() {
  mndw::Plugin plugin;
  plugin.http("ping", [](mndw::Request &request) { (void)request.respond(204); });
  return plugin.run();
}
