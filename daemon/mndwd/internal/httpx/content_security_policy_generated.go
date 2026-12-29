// GENERATED from frontend/sdk-internal/src/content-security-policy.ts — do not edit by hand.
package httpx

const (
	contentSecurityPolicyEnforce                      = "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; script-src 'self' 'wasm-unsafe-eval'"
	contentSecurityPolicyFrameAncestors               = "frame-ancestors 'self'"
	contentSecurityPolicyEnforceWithoutFrameAncestors = "object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; script-src 'self' 'wasm-unsafe-eval'"
	contentSecurityPolicyReportOnly                   = "connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-src 'self'"
)
