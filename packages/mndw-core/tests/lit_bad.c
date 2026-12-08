#include "mndw_core.h"

int main(int argc, char **argv) {
  const char *dynamic = argv[argc - 1];
  mndw_str literal = {MNDW_LIT(dynamic)};
  return (int)literal.len;
}
