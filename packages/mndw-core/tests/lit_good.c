#include "mndw_core.h"

int lit_good(void) {
  mndw_str literal = {MNDW_LIT("x")};
  return literal.len == 1 && literal.ptr[0] == 'x' ? 0 : 1;
}
