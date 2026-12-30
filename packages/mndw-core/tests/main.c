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
void answers_test(void);
void lookups_test(void);
void calls_test(void);
void streams_test(void);
void lifecycle_test(void);
void lifetime_test(void);
void docs_events_test(void);
void docs_notice_test(void);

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
  if (argc == 2 && strcmp(argv[1], "answers") == 0) {
    answers_test();
    printf("suite: answers (%d checks)\n", checks);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "lookups") == 0) {
    lookups_test();
    printf("suite: lookups (%d checks)\n", checks);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "calls") == 0) {
    calls_test();
    printf("suite: calls (%d checks)\n", checks);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "streams") == 0) {
    streams_test();
    printf("suite: streams (%d checks)\n", checks);
    return 0;
  }
  if (argc == 2 && strcmp(argv[1], "lifecycle") == 0) {
    lifecycle_test();
    printf("suite: lifecycle (%d checks)\n", checks);
    return 0;
  }
  if (argc != 1) {
    fprintf(stderr, "usage: core_test [frames|replay|boundary|answers|lookups|calls|streams|lifecycle]\n");
    return 2;
  }

  int before = checks;
  replay_test();
  printf("suite: replay (%d checks)\n", checks - before);

  before = checks;
  frames_test();
  printf("suite: frames (%d checks)\n", checks - before);

  before = checks;
  answers_test();
  printf("suite: answers (%d checks)\n", checks - before);

  before = checks;
  lookups_test();
  printf("suite: lookups (%d checks)\n", checks - before);

  before = checks;
  calls_test();
  printf("suite: calls (%d checks)\n", checks - before);

  before = checks;
  streams_test();
  printf("suite: streams (%d checks)\n", checks - before);

  before = checks;
  lifecycle_test();
  printf("suite: lifecycle (%d checks)\n", checks - before);

  before = checks;
  lifetime_test();
  printf("suite: lifetime (%d checks)\n", checks - before);

  before = checks;
  docs_events_test();
  printf("suite: docs events (%d checks)\n", checks - before);

  before = checks;
  docs_notice_test();
  printf("suite: docs notice (%d checks)\n", checks - before);

  before = checks;
  boundary_test();
  printf("suite: boundary (%d checks)\n", checks - before);
  printf("%d checks passed\n", checks);
  return 0;
}
