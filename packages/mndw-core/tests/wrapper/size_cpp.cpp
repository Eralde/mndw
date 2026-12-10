#include <mndw.hpp>

int main() {
  mndw::Plugin plugin;
  plugin.http("ping", [](mndw::Request &request) { (void)request.respond(204); });
  plugin.websocket("echo", [](mndw::Socket socket) {
    socket.on_message([socket](const mndw::Message &message) mutable {
      (void)(message.is_text() ? socket.send_text(message.data()) : socket.send_binary(message.data()));
    });
  });
  return plugin.run();
}
