#ifdef MNDW_HEADER_JSON
#include <mndw_json.hpp>
#else
#include <mndw.hpp>
#endif

#ifdef MNDW_HEADER_JSON
int main() {
  mndw::json::Object value;
  return value.ok() ? 0 : 1;
}
#else
int main() {
  mndw::Plugin plugin;
  return plugin.error_text()[0] == '\0' ? 0 : 1;
}
#endif
