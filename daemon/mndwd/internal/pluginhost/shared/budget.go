package shared

import "fmt"

// The descriptor budget of one load (spec 3.7). A tenant counts for Config.TenantDescriptors, the cap the host
// that runs it gives its limiter (the run package hands over core's figure), and reserveDescriptors is what the
// process keeps for itself: the control connection, the log and the listeners. The service limit is not in the
// count.
const reserveDescriptors = 64

// budgetRefusal returns the one-line reason a new tenant does not fit next to
// tenants others, or "" when it fits. perTenant is the descriptors one tenant
// may use and limit is the process's soft descriptor limit.
func budgetRefusal(tenants int, perTenant uint64, limit uint64) string {
	// An unset cap would count every tenant for nothing and admit them all; refuse instead.
	if perTenant == 0 {
		return "descriptor budget: the per-tenant cap is not set"
	}

	needed := uint64(tenants+1)*perTenant + reserveDescriptors

	if needed <= limit {
		return ""
	}

	return fmt.Sprintf(
		"descriptor budget: %d tenants of %d and a reserve of %d exceed the limit %d",
		tenants+1, perTenant, reserveDescriptors, limit,
	)
}
