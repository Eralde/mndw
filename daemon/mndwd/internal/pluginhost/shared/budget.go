package shared

import "fmt"

// The descriptor budget of one load (spec 3.7). perTenantDescriptors is the
// value of core.DefaultDescriptorLimit, which every tenant's limiter is built
// with, and reserveDescriptors is what the process keeps for itself: the
// control connection, the log and the listeners. This package does not import
// core, so the run package pins that the per-tenant numbers agree. The
// service limit is not in the count.
const (
	// TenantDescriptorLimit is the per-load descriptor cap shared with core.Limiter.
	TenantDescriptorLimit = 128
	perTenantDescriptors  = TenantDescriptorLimit
	reserveDescriptors    = 64
)

// budgetRefusal returns the one-line reason a new tenant does not fit next to
// tenants others, or "" when it fits. limit is the process's soft descriptor
// limit.
func budgetRefusal(tenants int, limit uint64) string {
	needed := uint64(tenants+1)*perTenantDescriptors + reserveDescriptors

	if needed <= limit {
		return ""
	}

	return fmt.Sprintf(
		"descriptor budget: %d tenants of %d and a reserve of %d exceed the limit %d",
		tenants+1, perTenantDescriptors, reserveDescriptors, limit,
	)
}
