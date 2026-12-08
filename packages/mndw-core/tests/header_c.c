#include "mndw_core.h"

static mndw_str literal = MNDW_STR_INIT("header check");

int header_c(void) { return literal.len == 12 && literal.ptr[0] == 'h' && MNDW_CORE_ABI == 1 ? 0 : 1; }
