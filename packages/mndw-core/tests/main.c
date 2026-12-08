#include <stdio.h>
#include <string.h>

#include "mndw_core.h"

int checks;
size_t chunk;
const char *test_name;
mndw_core *test_core;

void replay_test(void);
void frames_test(void);
void boundary_test(void);

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "frames") == 0) {
    frames_test();
    printf("suite: frames (%d checks)\n", checks);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "boundary") == 0) {
    boundary_test();
    printf("suite: boundary (%d checks)\n", checks);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "replay") == 0) {
    replay_test();
    printf("suite: replay (%d checks)\n", checks);
    return 0;
  }
  if (argc != 1) {
    fprintf(stderr, "usage: core_test [frames|replay|boundary]\n");
    return 2;
  }

  int before = checks;
  replay_test();
  printf("suite: replay (%d checks)\n", checks - before);

  before = checks;
  frames_test();
  printf("suite: frames (%d checks)\n", checks - before);

  before = checks;
  boundary_test();
  printf("suite: boundary (%d checks)\n", checks - before);
  printf("%d checks passed\n", checks);
  return 0;
}
