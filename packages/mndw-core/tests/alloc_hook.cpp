// Test only: the global operator new fails one chosen allocation, so the boundary test can show that an
// allocation failure anywhere inside an export comes back as MNDW_E_MEMORY. The shipped core has no hook.
#include <cstdlib>
#include <new>

namespace {
long countdown = -1;  // allocations still to pass before the one that fails; -1 when none is armed
bool refused = false;

bool refuse_this_one() {
  if (countdown < 0) { return false; }
  if (countdown > 0) {
    countdown--;
    return false;
  }
  countdown = -1;
  refused = true;
  return true;
}
}  // namespace

// Allocation number `index` from now on fails (0 is the next one); -1 fails none.
extern "C" void test_fail_allocation(long index) {
  countdown = index;
  refused = false;
}

// Whether the armed allocation was requested, and so failed, since test_fail_allocation. Disarms the hook.
extern "C" int test_allocation_refused(void) {
  countdown = -1;
  return refused ? 1 : 0;
}

void *operator new(std::size_t size) {
  if (refuse_this_one()) { throw std::bad_alloc(); }
  if (void *memory = std::malloc(size != 0 ? size : 1)) { return memory; }
  throw std::bad_alloc();
}

void *operator new(std::size_t size, const std::nothrow_t &) noexcept {
  if (refuse_this_one()) { return nullptr; }
  return std::malloc(size != 0 ? size : 1);
}

void operator delete(void *memory) noexcept { std::free(memory); }
void operator delete(void *memory, std::size_t) noexcept { std::free(memory); }
