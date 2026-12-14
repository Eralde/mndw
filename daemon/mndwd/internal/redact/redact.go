// Package redact hides credentials in text that mndwd shows or exports: a plugin backend's stderr, the daemon's own
// log tail and the strings in a plugin's live diagnostics. The host's diagnostics report has a copy of this rule in
// frontend/host/src/services/diagnostics.service.ts; change both together.
package redact

import (
	"regexp"
	"strings"
	"unicode"
)

// A quote may close the name (`"token": "..."`), also an escaped one when the line quotes a JSON text
// (`\"token\":`), and spaces may stand around the sign (`password = ...`).
const separator = `(\\?["']?[[:space:]]*[=:][[:space:]]*)`

// A header value has several words (`Bearer <token>`, `a=b; c=d`), so everything up to the end of the line goes.
// The name also matches at the end of `Proxy-Authorization` and `Set-Cookie`. `X-Ndma-Tkn` carries the router's
// session token.
var headerSecret = regexp.MustCompile(`(?i)(authorization|cookie|x-ndma-tkn)` + separator + `[^[:space:]].*`)

// A quoted value ends at its closing quote, so that a value with spaces does not keep its tail. A quote that is
// never closed takes the rest of the line. A scheme word belongs to the value (`access_token: Bearer <token>`):
// without it the scheme would be taken and the token left. A marker from an earlier pass is a whole value: the
// host's report runs the rule again on text mndwd already redacted, and an unquoted `[redacted],"user":"bob"` would
// otherwise lose everything up to the next space.
var valueSecret = regexp.MustCompile(
	`(?i)(password|passwd|token|secret)` + separator +
		`((?:(?:bearer|basic)[[:space:]]+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|[^[:space:]]+))`,
)

var bareCredential = regexp.MustCompile(`(?i)\b(bearer|basic)[[:space:]]+([^[:space:]]+)`)

var tokenCredentialChars = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)

var secretNames = []string{"authorization", "cookie", "x-ndma-tkn", "password", "passwd", "token", "secret"}

// Line replaces the credentials in one line with marker. The separator may span spaces, so text with newlines must
// go through Text: a name at the end of one line would otherwise take the first word of the next.
func Line(line, marker string) string {
	// Headers go first: the one-value rule would otherwise take a header name as its value and leave the
	// credential after it.
	line = headerSecret.ReplaceAllString(line, "${1}${2}"+marker)

	line = valueSecret.ReplaceAllStringFunc(line, func(match string) string {
		return redactValue(match, marker)
	})

	return bareCredential.ReplaceAllStringFunc(line, func(match string) string {
		parts := bareCredential.FindStringSubmatch(match)

		if parts == nil {
			return match
		}

		rawValue := parts[2]
		// JSON closing punctuation can be attached to a value when the rule scans a serialized name/value pair.
		credential := strings.TrimRight(rawValue, `"'{}[](),;`)

		if !isTokenCredential(credential) {
			return match
		}

		return parts[1] + " " + marker + rawValue[len(credential):]
	})
}

// Text applies Line to every line of text.
func Text(text, marker string) string {
	lines := strings.Split(text, "\n")

	for index, line := range lines {
		lines[index] = Line(line, marker)
	}

	return strings.Join(lines, "\n")
}

// IsSecretName reports whether a field name ends with one of the names Line looks for, in any case, so that
// structured data hides `access_token` and `Proxy-Authorization` as the text rule does.
func IsSecretName(name string) bool {
	lower := strings.ToLower(name)

	for _, secret := range secretNames {
		if strings.HasSuffix(lower, secret) {
			return true
		}
	}

	return false
}

func redactValue(match, marker string) string {
	parts := valueSecret.FindStringSubmatch(match)

	if parts == nil {
		return marker
	}

	name, sign, value := parts[1], parts[2], parts[3]

	// A parser's message such as `bad token: } at line 3` names a piece of syntax. No real token is made of
	// punctuation only, so such a value stays readable. Passwords and secrets get no such exception.
	if strings.EqualFold(name, "token") && !strings.ContainsFunc(value, isLetterOrDigit) {
		return match
	}

	return name + sign + marker
}

// Require token-safe characters plus a shape unlike ordinary prose such as "basic settings".
func isTokenCredential(value string) bool {
	if len(value) < 6 || !tokenCredentialChars.MatchString(value) {
		return false
	}

	var uppercase, lowercase int
	hasDigitOrPunctuation := false

	for index := 0; index < len(value); index++ {
		char := value[index]

		switch {
		case char >= 'A' && char <= 'Z':
			uppercase++
		case char >= 'a' && char <= 'z':
			lowercase++
		case char >= '0' && char <= '9':
			hasDigitOrPunctuation = true
		default:
			hasDigitOrPunctuation = true
		}
	}

	return hasDigitOrPunctuation || (uppercase >= 2 && lowercase >= 2) || len(value) >= 24
}

func isLetterOrDigit(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r)
}
