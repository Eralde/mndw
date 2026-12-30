# mndw core

`mndw_core` is the guest side of the host protocol, exposed as a C ABI and implemented in C++17. It owns protocol
state and queues; the plugin owns descriptor 3 and feeds bytes into the core.

## Layout

- `include/mndw_core.h` defines ABI 2, events, and the C interface.
- `src/mndw_core.cpp` contains the frame codec and core state machine.
- `third_party/yyjson/` contains yyjson 0.13.0 (`yyjson.c`, `yyjson.h`) and its MIT license, unchanged.
- `tests/` contains the fixture replay, malformed-frame tests, and cross-target runner.

`MNDW_CORE_ABI` guards a compiled core against hand-written or vendored declarations.
Bump it for changes to existing signatures, enum values, or documented behavior.
Bump it when adding a field to `mndw_event` or `mndw_process`.
A new function or an event kind emitted by a new function does not require a bump.
`MNDW_CORE_PROTO` versions wire frames independently.

## History service calls

Plugins that declare history can call `mndw_core_history_write_samples`, `mndw_core_history_write_event`,
`mndw_core_history_query`, `mndw_core_history_events`, and `mndw_core_history_status`; the C++ wrapper has matching
`Plugin::history_write_samples`, `history_write_event`, `history_query`, `history_events`, and `history_status` methods.
They use the normal `CALL_RESULT` path. The core adds the protocol operation and series
to the header, then passes request bytes through. Samples and events are caller-built JSON; query arguments are
URL-encoded strings. The daemon owns declarations, validation, rates, retention, and range limits.

Read answers remain raw JSON in `mndw_event.payload` or `Result::payload()`, borrowed until the next event. A history
answer can be at most 262,144 bytes; the core does not make a decoded copy. JSON `null` remains distinct from zero for
empty gauge values. See the [host protocol](../../contracts/hostproto/PROTOCOL.md#guest-calls) and its
[`history-calls` fixture](../../contracts/hostproto/fixtures/history-calls.json).

## Build and test

The test runner needs Zig 0.17.1, QEMU user-mode runners for MIPS and MIPSel, `readelf` or `llvm-readelf`, and
clang-format 18. It compiles the header and core for aarch64, mips, and mipsel, then runs the core tests on each
target and natively under UBSan.

```sh
sh tests/run.sh
```

`sh tests/asan.sh` builds the same suites natively with gcc and runs them under AddressSanitizer and LeakSanitizer
(Zig 0.17.1 ships no ASan runtime). It requires gcc/g++ (GCC 13 on the build machine); clang/clang++ are optional
alternatives selected with `CC=clang CXX=clang++`.

`yyjson.c` is C11. It and every source that includes `yyjson.h` are built with three defines, so they all see one
configuration of the header:

```sh
-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1
```

`yyjson.c` also gets `-ffunction-sections -fdata-sections`. A plugin build uses the same flags. The core reads no
floats, so libc replaces the fast float code. `YYJSON_DISABLE_FILE` stays off, because 0.13.0 does not compile with
both it and `YYJSON_DISABLE_FAST_FP_CONV` set. Without the section flags the static link keeps all of yyjson. The core
relies on yyjson's UTF-8 check, so `YYJSON_DISABLE_UTF8_VALIDATION` must stay off; a bad-frame test pins it.

`ZIG_GLOBAL_CACHE_DIR` overrides Zig's persistent global cache. `ZIG_LOCAL_CACHE_DIR` overrides the runner's
temporary local cache; the runner removes only its own local cache when that variable is unset. Set
`MNDW_CORE_TEST_DIR` to keep test binaries and logs in a chosen directory; otherwise the runner removes its own
temporary output directory.

To format the core's own source and tests, run:

```sh
find include src tests -type f \( -name '*.h' -o -name '*.hpp' -o -name '*.c' -o -name '*.cpp' \) -exec clang-format -i {} +
```

The C++ wrapper is header-only: include `mndw.hpp` for the plugin API and `mndw_json.hpp` for the JSON helpers.
`sh tests/wrapper/run.sh` runs its suites on aarch64, mips and under UBSan and prints the size of a C and a C++ echo
plugin on mips; `sh tests/wrapper/asan.sh` runs them under AddressSanitizer and LeakSanitizer.

The core does no I/O and starts no thread. A caller reads descriptor 3, passes received bytes to
`mndw_core_received`, writes the span returned by `mndw_core_pending_output`, and reports the written count. Drain
events with `mndw_core_next_event` for automatic stream credit, or use `mndw_core_next_event_deferred` and call
`mndw_core_stream_consumed` when the application takes each queued stream message.

## Writing your own loop

`src/mndw_run.c` is the optional loop: `poll` on the host's descriptor (3), one callback per event. A plugin with its own loop
leaves that file out and runs the four steps above. One rule for such a loop: the core answers the host's `ping` only
when the loop feeds it bytes. A handler that blocks for more than about 5 s while a host call is pending misses the
`ping`, and the host kills the plugin after 15 s. `run_test` in `tests/run.sh` drives `mndw_run` over a socketpair.
