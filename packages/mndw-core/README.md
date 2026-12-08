# mndw core

`mndw_core` is the guest side of the host protocol, exposed as a C ABI and implemented in C++17. It owns protocol
state and queues; the plugin owns descriptor 3 and feeds bytes into the core.

## Layout

- `include/mndw_core.h` defines ABI 1, events, and the C interface.
- `src/mndw_core.cpp` contains the frame codec and core state machine.
- `third_party/nlohmann/` contains nlohmann/json 3.12.0 and its MIT license.
- `tests/` contains the fixture replay, malformed-frame tests, and cross-target runner.

`MNDW_CORE_ABI` guards a compiled core against hand-written or vendored declarations.
Bump it for changes to existing signatures, enum values, or documented behavior.
Bump it when adding a field to `mndw_event` or `mndw_process`.
A new function or an event kind emitted by a new function does not require a bump.
`MNDW_CORE_PROTO` versions wire frames independently.

## Build and test

The test runner needs Zig 0.17.1, QEMU user-mode runners for MIPS and MIPSel, `readelf` or `llvm-readelf`, and
clang-format 18. It compiles the header and core for aarch64, mips, and mipsel, then runs the core tests on each
target and natively under UBSan.

```sh
sh tests/run.sh
```

`ZIG_GLOBAL_CACHE_DIR` overrides Zig's persistent global cache. `ZIG_LOCAL_CACHE_DIR` overrides the runner's
temporary local cache; the runner removes only its own local cache when that variable is unset. Set
`MNDW_CORE_TEST_DIR` to keep test binaries and logs in a chosen directory; otherwise the runner removes its own
temporary output directory.

To format the core's own source and tests, run:

```sh
find include src tests -type f \( -name '*.h' -o -name '*.c' -o -name '*.cpp' \) -exec clang-format -i {} +
```

The core does no I/O and starts no thread. A caller reads descriptor 3, passes received bytes to
`mndw_core_received`, writes the span returned by `mndw_core_pending_output`, reports the written count, and drains
events with `mndw_core_next_event`.
