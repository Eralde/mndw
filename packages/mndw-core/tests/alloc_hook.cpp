// Test only: the global operator new fails chosen allocations, so the boundary test can show that an allocation
// failure anywhere inside an export comes back as MNDW_E_MEMORY, and counts what the core holds, so it can show that
// destroy frees everything. The shipped core has no hook. libc++ forwards the array and nothrow-delete forms to
// the ones below, but not the aligned forms: an over-aligned type in the core would bypass the sweep and the count.
#include <cstdlib>
#include <new>

namespace {
long countdown = -1;      // allocations still to pass before the first that fails; -1 when none is armed
bool persistent = false;  // every allocation from the first that fails on fails too, as under real out-of-memory
long refused = 0;
long live = 0;
long nothrow_requests = 0;

bool refuse_this_one() {
  if (countdown < 0) { return false; }
  if (countdown > 0) {
    countdown--;
    return false;
  }
  if (!persistent) { countdown = -1; }
  refused++;
  return true;
}

void *granted(void *memory) {
  if (memory != nullptr) { live++; }
  return memory;
}

void release(void *memory) {
  if (memory != nullptr) { live--; }
  std::free(memory);
}
}  // namespace

// Allocation number `index` from now on fails (0 is the next one); with `every_later`, so does each one after it.
// -1 fails none.
extern "C" void test_fail_allocation(long index, int every_later) {
  countdown = index;
  persistent = every_later != 0;
  refused = 0;
}

// How many allocations failed since test_fail_allocation. Disarms the hook.
extern "C" long test_allocation_refused(void) {
  countdown = -1;
  return refused;
}

// Allocations through the hook minus frees.
extern "C" long test_live_allocations(void) { return live; }

// Requests of operator new(std::nothrow), granted or not. The core's own code allocates through the throwing form;
// the nothrow form is its allocator for yyjson.
extern "C" long test_nothrow_allocations(void) { return nothrow_requests; }

void *operator new(std::size_t size) {
  if (refuse_this_one()) { throw std::bad_alloc(); }
  if (void *memory = granted(std::malloc(size != 0 ? size : 1))) { return memory; }
  throw std::bad_alloc();
}

void *operator new(std::size_t size, const std::nothrow_t &) noexcept {
  nothrow_requests++;
  if (refuse_this_one()) { return nullptr; }
  return granted(std::malloc(size != 0 ? size : 1));
}

void operator delete(void *memory) noexcept { release(memory); }
void operator delete(void *memory, std::size_t) noexcept { release(memory); }
// AddressSanitizer brings its own nothrow delete, which would free this hook's memory without it.
void operator delete(void *memory, const std::nothrow_t &) noexcept { release(memory); }
