// Package svgcheck validates SVG icons accepted by the menu icon library.
package svgcheck

import (
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxBytes    = 8192
	MaxDepth    = 32
	MaxElements = 512

	svgNamespace   = "http://www.w3.org/2000/svg"
	xlinkNamespace = "http://www.w3.org/1999/xlink"
	xmlNamespace   = "http://www.w3.org/XML/1998/namespace"
)

type Reason string

const (
	ReasonTooLarge              Reason = "too-large"
	ReasonNotUTF8               Reason = "not-utf8"
	ReasonNotXML                Reason = "not-xml"
	ReasonNotSVG                Reason = "not-svg"
	ReasonDoctype               Reason = "doctype"
	ReasonProcessingInstruction Reason = "processing-instruction"
	ReasonElementNotAllowed     Reason = "element-not-allowed"
	ReasonEventAttribute        Reason = "event-attribute"
	ReasonExternalReference     Reason = "external-reference"
	ReasonForeignAttribute      Reason = "foreign-attribute"
	ReasonAttributeNotAllowed   Reason = "attribute-not-allowed"
	ReasonNoViewBox             Reason = "no-viewbox"
	ReasonTooDeep               Reason = "too-deep"
	ReasonTooManyElements       Reason = "too-many-elements"
	ReasonNestedReference       Reason = "nested-reference"
	ReasonUnsafeMarkup          Reason = "unsafe-markup"
)

type Result struct {
	Accepted bool
	SVG      []byte
	Reason   Reason
}

// Check validates SVG bytes without resolving references or changing accepted content.
func Check(input []byte) Result {
	if len(input) > MaxBytes {
		return refused(ReasonTooLarge)
	}

	if !utf8.Valid(input) {
		return refused(ReasonNotUTF8)
	}

	if bytes.Contains(bytes.ToLower(input), []byte("<![cdata[")) {
		return refused(ReasonUnsafeMarkup)
	}

	parseInput := bytes.TrimPrefix(input, []byte{0xef, 0xbb, 0xbf})
	decoder := xml.NewDecoder(bytes.NewReader(parseInput))
	decoder.Strict = true

	stack := make([]xml.Name, 0, MaxDepth)
	var rootSeen bool
	var viewBoxSeen bool
	elementCount := 0
	tokenCount := 0

	for {
		tokenStart := decoder.InputOffset()
		token, err := decoder.Token()

		if errors.Is(err, io.EOF) {
			break
		}

		if err != nil {
			return refused(ReasonNotXML)
		}

		switch value := token.(type) {
		case xml.CharData:
			if len(stack) == 0 && !isXMLWhitespace(value) {
				return refused(ReasonNotXML)
			}
		case xml.Comment:
			if !safeComment(value) {
				return refused(ReasonUnsafeMarkup)
			}
		case xml.Directive:
			return refused(ReasonDoctype)
		case xml.ProcInst:
			if tokenCount != 0 || value.Target != "xml" {
				return refused(ReasonProcessingInstruction)
			}

			if !validXMLDeclaration(value.Inst) {
				return refused(ReasonNotXML)
			}
		case xml.StartElement:
			if len(stack) == 0 {
				if rootSeen {
					return refused(ReasonNotXML)
				}

				if value.Name.Local != "svg" || value.Name.Space != svgNamespace {
					return refused(ReasonNotSVG)
				}

				rootSeen = true
			} else if value.Name.Space != svgNamespace || !allowedElement(value.Name.Local) {
				return refused(ReasonElementNotAllowed)
			}

			if len(stack) > 0 && (stack[len(stack)-1].Local == "title" || stack[len(stack)-1].Local == "desc") {
				return refused(ReasonUnsafeMarkup)
			}

			if !attributesSeparated(parseInput[tokenStart:decoder.InputOffset()]) {
				return refused(ReasonNotXML)
			}

			elementCount++

			if elementCount > MaxElements {
				return refused(ReasonTooManyElements)
			}

			if len(stack)+1 > MaxDepth {
				return refused(ReasonTooDeep)
			}

			seenAttributes := make(map[xml.Name]struct{}, len(value.Attr))
			insideDefinition := isDefinitionElement(value.Name.Local) || insideDefinitionElement(stack)

			for _, attribute := range value.Attr {
				if _, exists := seenAttributes[attribute.Name]; exists {
					return refused(ReasonNotXML)
				}

				seenAttributes[attribute.Name] = struct{}{}

				if invalidNamespaceDeclaration(attribute) {
					return refused(ReasonNotXML)
				}

				if !isNamespaceDeclaration(attribute) && strings.HasPrefix(strings.ToLower(attribute.Name.Local), "on") {
					return refused(ReasonEventAttribute)
				}

				if isExternalReference(attribute) {
					return refused(ReasonExternalReference)
				}

				if !isNamespaceDeclaration(attribute) && attribute.Name.Space != "" &&
					attribute.Name.Space != xlinkNamespace && attribute.Name.Space != xmlNamespace {
					return refused(ReasonForeignAttribute)
				}

				if !allowedAttribute(attribute) {
					return refused(ReasonAttributeNotAllowed)
				}

				if insideDefinition && referencesDefinition(attribute) {
					return refused(ReasonNestedReference)
				}

				if len(stack) == 0 && attribute.Name.Space == "" && attribute.Name.Local == "viewBox" {
					viewBoxSeen = validViewBox(attribute.Value)
				}
			}

			stack = append(stack, value.Name)
		case xml.EndElement:
			if len(stack) == 0 {
				return refused(ReasonNotXML)
			}

			stack = stack[:len(stack)-1]
		}

		tokenCount++
	}

	if !rootSeen {
		return refused(ReasonNotSVG)
	}

	if len(stack) != 0 {
		return refused(ReasonNotXML)
	}

	if !viewBoxSeen {
		return refused(ReasonNoViewBox)
	}

	return Result{Accepted: true, SVG: bytes.Clone(input)}
}

func refused(reason Reason) Result {
	return Result{Reason: reason}
}

func allowedElement(name string) bool {
	switch name {
	case "g", "defs", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
		"clipPath", "mask", "linearGradient", "radialGradient", "stop", "title", "desc":
		return true
	default:
		return false
	}
}

func allowedAttribute(attribute xml.Attr) bool {
	if isNamespaceDeclaration(attribute) {
		return true
	}

	if attribute.Name.Space == xlinkNamespace {
		return attribute.Name.Local == "href"
	}

	if attribute.Name.Space == xmlNamespace {
		return attribute.Name.Local == "lang" || attribute.Name.Local == "space"
	}

	if attribute.Name.Space != "" {
		return false
	}

	switch attribute.Name.Local {
	case "id", "viewBox", "version", "fx", "fy", "clipPathUnits", "maskUnits", "maskContentUnits", "width", "height", "preserveAspectRatio", "d", "x", "y", "x1",
		"x2", "y1", "y2", "cx", "cy", "r", "rx", "ry", "points", "transform", "fill", "fill-rule",
		"fill-opacity", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
		"stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "opacity", "offset", "stop-color", "stop-opacity",
		"gradientUnits", "gradientTransform", "spreadMethod", "clip-path", "clip-rule", "mask", "href":
		return true
	default:
		return false
	}
}

func isNamespaceDeclaration(attribute xml.Attr) bool {
	return attribute.Name.Local == "xmlns" && attribute.Name.Space == "" || attribute.Name.Space == "xmlns"
}

// invalidNamespaceDeclaration finds declarations a browser's XML parser refuses: an empty value for a prefix, and the
// prefixes xml and xmlns.
func invalidNamespaceDeclaration(attribute xml.Attr) bool {
	return attribute.Name.Space == "xmlns" &&
		(attribute.Value == "" || attribute.Name.Local == "xml" || attribute.Name.Local == "xmlns")
}

func isExternalReference(attribute xml.Attr) bool {
	if attribute.Name.Local == "href" && (attribute.Name.Space == "" || attribute.Name.Space == xlinkNamespace) &&
		!strings.HasPrefix(attribute.Value, "#") {
		return true
	}

	if strings.ContainsRune(attribute.Value, '\\') || hasDisallowedFunction(attribute.Value) {
		return true
	}

	value := strings.Map(func(character rune) rune {
		if unicode.IsSpace(character) {
			return -1
		}

		return unicode.ToLower(character)
	}, attribute.Value)

	for _, marker := range []string{"javascript:", "data:", "@import", "expression("} {
		if strings.Contains(value, marker) {
			return true
		}
	}

	for position := 0; ; {
		index := strings.Index(value[position:], "url(")

		if index < 0 {
			return false
		}

		position += index + len("url(")

		if position >= len(value) || value[position] != '#' {
			return true
		}

		position++
	}
}

func validViewBox(value string) bool {
	trimmed := strings.Trim(value, " \t\r\n")

	if trimmed == "" || strings.HasPrefix(trimmed, ",") || strings.HasSuffix(trimmed, ",") {
		return false
	}

	withoutWhitespace := strings.Map(func(character rune) rune {
		if character == ' ' || character == '\t' || character == '\r' || character == '\n' {
			return -1
		}

		return character
	}, trimmed)

	if strings.Contains(withoutWhitespace, ",,") {
		return false
	}

	parts := strings.FieldsFunc(trimmed, func(character rune) bool {
		return character == ' ' || character == '\t' || character == '\r' || character == '\n' || character == ','
	})

	if len(parts) != 4 {
		return false
	}

	numbers := make([]float64, 0, len(parts))

	for _, part := range parts {
		if !validNumber(part) {
			return false
		}

		number, err := strconv.ParseFloat(part, 64)
		if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
			return false
		}

		numbers = append(numbers, number)
	}

	return numbers[2] > 0 && numbers[3] > 0
}

// validNumber accepts the SVG number grammar only: ParseFloat also takes hex floats, "inf" and underscores.
func validNumber(text string) bool {
	position := 0

	if position < len(text) && (text[position] == '+' || text[position] == '-') {
		position++
	}

	integerDigits := skipDigits(text, &position)

	if position < len(text) && text[position] == '.' {
		position++

		if skipDigits(text, &position) == 0 {
			return false
		}
	} else if integerDigits == 0 {
		return false
	}

	if position < len(text) && (text[position] == 'e' || text[position] == 'E') {
		position++

		if position < len(text) && (text[position] == '+' || text[position] == '-') {
			position++
		}

		if skipDigits(text, &position) == 0 {
			return false
		}
	}

	return position == len(text)
}

func skipDigits(text string, position *int) int {
	start := *position

	for *position < len(text) && text[*position] >= '0' && text[*position] <= '9' {
		*position++
	}

	return *position - start
}

func isXMLWhitespace(data []byte) bool {
	for _, character := range data {
		if !isXMLSpace(character) {
			return false
		}
	}

	return true
}

// safeComment refuses comments an HTML parser would read as markup: "<!-->" ends a comment there, and "<" or ">"
// inside one can start an element when the bytes are ever parsed as HTML.
func safeComment(comment []byte) bool {
	return !bytes.ContainsAny(comment, "<>") && !bytes.HasPrefix(comment, []byte("-"))
}

func isDefinitionElement(name string) bool {
	return name == "mask" || name == "clipPath"
}

func insideDefinitionElement(stack []xml.Name) bool {
	for _, name := range stack {
		if isDefinitionElement(name.Local) {
			return true
		}
	}

	return false
}

// referencesDefinition reports a mask or clip-path reference. A mask or clip path that uses another one can be
// chained so that the drawing cost doubles per level, so definitions may not use each other.
func referencesDefinition(attribute xml.Attr) bool {
	if attribute.Name.Space != "" {
		return false
	}

	return attribute.Name.Local == "mask" || attribute.Name.Local == "clip-path"
}

// hasDisallowedFunction reports any CSS function other than the ones an icon needs. Functions such as image-set()
// load a file without writing url().
func hasDisallowedFunction(value string) bool {
	for position := 0; position < len(value); position++ {
		if value[position] != '(' {
			continue
		}

		start := position

		for start > 0 && isFunctionNameByte(value[start-1]) {
			start--
		}

		switch asciiLower(value[start:position]) {
		case "url", "rgb", "rgba", "hsl", "hsla", "translate", "scale", "rotate", "skewx", "skewy", "matrix":
		default:
			return true
		}
	}

	return false
}

// isFunctionNameByte and asciiLower are ASCII only on purpose: Unicode case folding turns U+212A (Kelvin sign) into
// "k", and a browser does not read that as part of a function name.
func isFunctionNameByte(character byte) bool {
	return character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z' ||
		character >= '0' && character <= '9' || character == '-' || character == '_'
}

func asciiLower(text string) string {
	lower := []byte(text)

	for index, character := range lower {
		if character >= 'A' && character <= 'Z' {
			lower[index] = character + 'a' - 'A'
		}
	}

	return string(lower)
}

// attributesSeparated checks the raw start tag: Go's decoder accepts `a="1"b="2"`, a browser's XML parser does not.
func attributesSeparated(tag []byte) bool {
	if len(tag) == 0 || tag[0] != '<' {
		return false
	}

	position := 1

	for position < len(tag) && !isXMLSpace(tag[position]) && tag[position] != '/' && tag[position] != '>' {
		position++
	}

	for {
		spaceSeen := false

		for position < len(tag) && isXMLSpace(tag[position]) {
			spaceSeen = true
			position++
		}

		if position >= len(tag) || tag[position] == '/' || tag[position] == '>' {
			return true
		}

		if !spaceSeen {
			return false
		}

		for position < len(tag) && tag[position] != '=' {
			position++
		}

		position++

		for position < len(tag) && isXMLSpace(tag[position]) {
			position++
		}

		if position >= len(tag) || tag[position] != '"' && tag[position] != '\'' {
			return false
		}

		quote := tag[position]
		position++

		for position < len(tag) && tag[position] != quote {
			position++
		}

		position++
	}
}

func validXMLDeclaration(instruction []byte) bool {
	position := 0
	version, ok := nextXMLDeclarationAttribute(instruction, &position, false)

	if !ok || version.name != "version" || version.value != "1.0" {
		return false
	}

	if atXMLDeclarationEnd(instruction, position) {
		return true
	}

	attribute, ok := nextXMLDeclarationAttribute(instruction, &position, true)

	if !ok {
		return false
	}

	if attribute.name == "encoding" {
		if !strings.EqualFold(attribute.value, "utf-8") {
			return false
		}

		if atXMLDeclarationEnd(instruction, position) {
			return true
		}

		attribute, ok = nextXMLDeclarationAttribute(instruction, &position, true)

		if !ok {
			return false
		}
	}

	return attribute.name == "standalone" && (attribute.value == "yes" || attribute.value == "no") &&
		atXMLDeclarationEnd(instruction, position)
}

type declarationAttribute struct {
	name  string
	value string
}

func nextXMLDeclarationAttribute(instruction []byte, position *int, requireSpace bool) (declarationAttribute, bool) {
	spaceSeen := false

	for *position < len(instruction) && isXMLSpace(instruction[*position]) {
		spaceSeen = true
		*position++
	}

	if requireSpace && !spaceSeen || *position == len(instruction) {
		return declarationAttribute{}, false
	}

	nameStart := *position

	for *position < len(instruction) && isXMLNameLetter(instruction[*position]) {
		*position++
	}

	if nameStart == *position {
		return declarationAttribute{}, false
	}

	name := string(instruction[nameStart:*position])

	for *position < len(instruction) && isXMLSpace(instruction[*position]) {
		*position++
	}

	if *position == len(instruction) || instruction[*position] != '=' {
		return declarationAttribute{}, false
	}

	*position++

	for *position < len(instruction) && isXMLSpace(instruction[*position]) {
		*position++
	}

	if *position == len(instruction) || instruction[*position] != '\'' && instruction[*position] != '"' {
		return declarationAttribute{}, false
	}

	quote := instruction[*position]
	*position++
	valueStart := *position

	for *position < len(instruction) && instruction[*position] != quote {
		*position++
	}

	if *position == len(instruction) {
		return declarationAttribute{}, false
	}

	value := string(instruction[valueStart:*position])
	*position++

	return declarationAttribute{name: name, value: value}, true
}

func atXMLDeclarationEnd(instruction []byte, position int) bool {
	for position < len(instruction) && isXMLSpace(instruction[position]) {
		position++
	}

	return position == len(instruction)
}

func isXMLSpace(character byte) bool {
	return character == ' ' || character == '\t' || character == '\r' || character == '\n'
}

func isXMLNameLetter(character byte) bool {
	return character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z'
}
