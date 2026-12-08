#include <mndw_json.hpp>

int main() {
  const mndw::json::Doc doc = mndw::json::Doc::parse("[]");
  doc.root().each([](int) {});
}
