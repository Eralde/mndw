#ifndef MNDW_CORE_TEST_CHECK_H
#define MNDW_CORE_TEST_CHECK_H

#include <stdio.h>
#include <stdlib.h>

#include "mndw_core.h"

extern int checks;
extern size_t chunk;
extern const char *test_name;
extern mndw_core *test_core;

#define CHECK(condition)                                                                                \
  do {                                                                                                  \
    if (!(condition)) {                                                                                 \
      fprintf(stderr, "FAIL %s (chunk %zu) line %d: %s [%s]\n", test_name, chunk, __LINE__, #condition, \
              mndw_core_error_text(test_core));                                                         \
      exit(1);                                                                                          \
    }                                                                                                   \
    checks++;                                                                                           \
  } while (0)

#endif
