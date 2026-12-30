package events

import "strings"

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

func forbiddenTextCodePoint(codePoint rune) bool {
	return codePoint <= 0x1f || codePoint >= 0x7f && codePoint <= 0x9f || codePoint == 0x2028 || codePoint == 0x2029 ||
		codePoint >= 0x202a && codePoint <= 0x202e || codePoint >= 0x2066 && codePoint <= 0x2069
}
