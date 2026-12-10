package backend

import (
	"regexp"
	"strings"
	"unicode"
)

const stderrRedacted = "[redacted]"

// A quote may close the name (`"token": "..."`), also an escaped one when the line quotes a JSON text
// (`\"token\":`), and spaces may stand around the sign (`password = ...`).
const stderrSecretSeparator = `(\\?["']?[[:space:]]*[=:][[:space:]]*)`

// A header value has several words (`Bearer <token>`, `a=b; c=d`), so everything up to the end of the line goes.
// The name also matches at the end of `Proxy-Authorization` and `Set-Cookie`. `X-Ndma-Tkn` carries the router's
// session token.
var stderrHeaderSecret = regexp.MustCompile(
	`(?i)(authorization|cookie|x-ndma-tkn)` + stderrSecretSeparator + `[^[:space:]].*`,
)

// A quoted value ends at its closing quote, so that a value with spaces does not keep its tail. A quote that is
// never closed takes the rest of the line. A scheme word belongs to the value (`access_token: Bearer <token>`):
// without it the scheme would be taken and the token left.
var stderrValueSecret = regexp.MustCompile(
	`(?i)(password|passwd|token|secret)` + stderrSecretSeparator +
		`((?:(?:bearer|basic)[[:space:]]+)?(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|[^[:space:]]+))`,
)

func redactStderrLines(lines []string) []string {
	redacted := make([]string, 0, len(lines))

	for _, line := range lines {
		// Headers go first: the one-value rule would otherwise take a header name as its value and leave the
		// credential after it.
		line = stderrHeaderSecret.ReplaceAllString(line, "$1$2"+stderrRedacted)
		line = stderrValueSecret.ReplaceAllStringFunc(line, redactStderrValue)

		if strings.ContainsRune(line, '\x00') {
			line = strings.ReplaceAll(line, "\x00", stderrRedacted)
		}

		redacted = append(redacted, line)
	}

	return redacted
}

func redactStderrValue(match string) string {
	parts := stderrValueSecret.FindStringSubmatch(match)

	if parts == nil {
		return stderrRedacted
	}

	name, separator, value := parts[1], parts[2], parts[3]

	// A parser's message such as `bad token: } at line 3` names a piece of syntax. No real token is made of
	// punctuation only, so such a value stays readable. Passwords and secrets get no such exception.
	if strings.EqualFold(name, "token") && !strings.ContainsFunc(value, isLetterOrDigit) {
		return match
	}

	return name + separator + stderrRedacted
}

func isLetterOrDigit(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r)
}
