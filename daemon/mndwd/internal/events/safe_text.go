package events

import (
	"strings"
	"unicode"
)

// CleanText removes control and direction-control code points, then keeps at most maxCodePoints runes.
func CleanText(text string, maxCodePoints int) string {
	var clean strings.Builder
	codePoints := 0

	for _, codePoint := range text {
		if forbiddenTextCodePoint(codePoint) {
			continue
		}

		if codePoints == maxCodePoints {
			break
		}

		clean.WriteRune(codePoint)

		codePoints++
	}

	return clean.String()
}

// CleanName is CleanText for a name that a client on the network chose: a name with nothing visible in it (spaces,
// zero-width characters, Hangul fillers) counts as empty, so no log line or message shows a blank name.
func CleanName(text string, maxCodePoints int) string {
	clean := strings.TrimSpace(CleanText(text, maxCodePoints))

	for _, codePoint := range clean {
		if !invisibleNameCodePoint(codePoint) {
			return clean
		}
	}

	return ""
}

func invisibleNameCodePoint(codePoint rune) bool {
	return unicode.IsSpace(codePoint) || unicode.Is(unicode.Cf, codePoint) ||
		codePoint == 0x115f || codePoint == 0x1160 || codePoint == 0x3164 || codePoint == 0xffa0
}

func forbiddenTextCodePoint(codePoint rune) bool {
	return codePoint <= 0x1f || codePoint >= 0x7f && codePoint <= 0x9f || codePoint == 0x2028 || codePoint == 0x2029 ||
		codePoint >= 0x202a && codePoint <= 0x202e || codePoint >= 0x2066 && codePoint <= 0x2069
}
