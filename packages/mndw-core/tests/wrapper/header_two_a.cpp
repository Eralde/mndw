#include <mndw.hpp>
#include <mndw_json.hpp>

int header_two_b();

int main() { return static_cast<int>(mndw::Code::ok) == header_two_b() ? 0 : 1; }
