package svgcheck

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const fixtureDirectory = "../mgmt/fixtures/mgmt/menu-svg"

type expectedFixture struct {
	File     string `json:"file"`
	Accepted bool   `json:"accepted"`
	Reason   Reason `json:"reason"`
}

func TestCheckFixtures(t *testing.T) {
	fixtures := readExpectedFixtures(t)
	listed := make(map[string]struct{}, len(fixtures))

	for _, fixture := range fixtures {
		if _, exists := listed[fixture.File]; exists {
			t.Fatalf("duplicate fixture entry %q", fixture.File)
		}

		listed[fixture.File] = struct{}{}
		input, err := os.ReadFile(filepath.Join(fixtureDirectory, filepath.FromSlash(fixture.File)))
		if err != nil {
			t.Fatalf("read fixture %q: %v", fixture.File, err)
		}

		result := Check(input)

		if result.Accepted != fixture.Accepted || result.Reason != fixture.Reason {
			t.Errorf("Check(%q) = accepted %t, reason %q; want accepted %t, reason %q",
				fixture.File, result.Accepted, result.Reason, fixture.Accepted, fixture.Reason)
		}
	}

	for _, kind := range []string{"valid", "invalid"} {
		files, err := os.ReadDir(filepath.Join(fixtureDirectory, kind))
		if err != nil {
			t.Fatalf("read %s fixtures: %v", kind, err)
		}

		for _, file := range files {
			if file.IsDir() || filepath.Ext(file.Name()) != ".svg" {
				continue
			}

			relative := filepath.ToSlash(filepath.Join(kind, file.Name()))

			if _, exists := listed[relative]; !exists {
				t.Errorf("fixture %q is missing from expected.json", relative)
			}
		}
	}
}

func TestCheckRefusalRules(t *testing.T) {
	validSVG := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0"/></svg>`)
	withContent := func(content string) []byte {
		return []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` + content + `</svg>`)
	}

	tooLarge := append(bytes.Clone(validSVG), bytes.Repeat([]byte(" "), MaxBytes+1-len(validSVG))...)
	tooDeep := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
		strings.Repeat("<g>", MaxDepth) + strings.Repeat("</g>", MaxDepth) + `</svg>`)
	tooMany := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
		strings.Repeat("<g/>", MaxElements) + `</svg>`)
	noViewBox := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>`)
	invalidViewBox := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 NaN 24"><path/></svg>`)

	cases := []struct {
		name   string
		input  []byte
		reason Reason
	}{
		{name: "too-large", input: tooLarge, reason: ReasonTooLarge},
		{name: "not-utf8", input: []byte{0xff}, reason: ReasonNotUTF8},
		{name: "not-xml", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path></svg>`), reason: ReasonNotXML},
		{name: "not-svg", input: []byte(`<html/>`), reason: ReasonNotSVG},
		{name: "doctype", input: []byte(`<!DOCTYPE svg [<!ENTITY icon "x">]><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>`), reason: ReasonDoctype},
		{name: "processing-instruction", input: withContent(`<?mndw unsafe?>`), reason: ReasonProcessingInstruction},
		{name: "element-not-allowed", input: withContent(`<style>path { fill: red }</style>`), reason: ReasonElementNotAllowed},
		{name: "event-attribute", input: withContent(`<path onLoad="run()"/>`), reason: ReasonEventAttribute},
		{name: "external-reference", input: withContent(`<linearGradient href="https://example.test/icon.svg#x"/>`), reason: ReasonExternalReference},
		{name: "foreign-attribute", input: withContent(`<path xmlns:other="urn:other" other:data="x"/>`), reason: ReasonForeignAttribute},
		{name: "attribute-not-allowed", input: withContent(`<path tabindex="0"/>`), reason: ReasonAttributeNotAllowed},
		{name: "no-viewbox", input: noViewBox, reason: ReasonNoViewBox},
		{name: "invalid-viewbox", input: invalidViewBox, reason: ReasonNoViewBox},
		{name: "too-deep", input: tooDeep, reason: ReasonTooDeep},
		{name: "too-many-elements", input: tooMany, reason: ReasonTooManyElements},
		{name: "use element", input: withContent(`<use href="#a"/>`), reason: ReasonElementNotAllowed},
		{name: "symbol element", input: withContent(`<symbol id="a"/>`), reason: ReasonElementNotAllowed},
		{name: "mask inside mask", input: withContent(`<mask id="a"><path mask="url(#b)"/></mask>`), reason: ReasonNestedReference},
		{name: "mask attribute on a mask", input: withContent(`<mask id="a" mask="url(#b)"/>`), reason: ReasonNestedReference},
		{name: "clip path inside mask", input: withContent(`<mask id="a"><path clip-path="url(#b)"/></mask>`), reason: ReasonNestedReference},
		{name: "clip path inside clip path", input: withContent(`<clipPath id="a"><g><path clip-path="url(#b)"/></g></clipPath>`), reason: ReasonNestedReference},
		{name: "backslash", input: withContent(`<path fill="u\72l(https://example.test/)"/>`), reason: ReasonExternalReference},
		{name: "entity backslash", input: withContent(`<path fill="&#92;75rl(https://example.test/)"/>`), reason: ReasonExternalReference},
		{name: "image-set", input: withContent(`<path fill="image-set('https://example.test/a.png' 1x)"/>`), reason: ReasonExternalReference},
		{name: "image", input: withContent(`<path fill="image(url(#a))"/>`), reason: ReasonExternalReference},
		{name: "cross-fade", input: withContent(`<path fill="cross-fade(red, blue)"/>`), reason: ReasonExternalReference},
		{name: "var", input: withContent(`<path fill="var(--x)"/>`), reason: ReasonExternalReference},
		{name: "comment with markup", input: withContent(`<!-- <img src=x> -->`), reason: ReasonUnsafeMarkup},
		{name: "comment closing early in HTML", input: withContent(`<!--><img src=x>-->`), reason: ReasonUnsafeMarkup},
		{name: "comment starting with dash", input: withContent(`<!--- note -->`), reason: ReasonUnsafeMarkup},
		{name: "cdata", input: withContent(`<desc><![CDATA[text]]></desc>`), reason: ReasonUnsafeMarkup},
		{name: "element in title", input: withContent(`<title><g/></title>`), reason: ReasonUnsafeMarkup},
		{name: "element in desc", input: withContent(`<desc><g/></desc>`), reason: ReasonUnsafeMarkup},
		{name: "text before root", input: append([]byte("junk"), validSVG...), reason: ReasonNotXML},
		{name: "text after root", input: append(bytes.Clone(validSVG), "junk"...), reason: ReasonNotXML},
		{name: "second BOM", input: append([]byte("\xef\xbb\xbf\xef\xbb\xbf"), validSVG...), reason: ReasonNotXML},
		{name: "attributes without space", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg"viewBox="0 0 24 24"/>`), reason: ReasonNotXML},
		{name: "attributes without space in a child", input: withContent(`<path d="M0 0"fill="none"/>`), reason: ReasonNotXML},
		{name: "viewBox hex float", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0x18p0 0x18p0"/>`), reason: ReasonNoViewBox},
		{name: "viewBox zero size", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 24"/>`), reason: ReasonNoViewBox},
		{name: "viewBox negative size", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 -24"/>`), reason: ReasonNoViewBox},
		{name: "viewBox no-break space", input: []byte("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0\u00a00\u00a024\u00a024\"/>"), reason: ReasonNoViewBox},
		{name: "viewBox double comma", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0,,0 24 24"/>`), reason: ReasonNoViewBox},
		{name: "viewBox overflow", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1e999 24"/>`), reason: ReasonNoViewBox},
		{name: "style attribute", input: withContent(`<path style="fill:red"/>`), reason: ReasonAttributeNotAllowed},
		{name: "class attribute", input: withContent(`<path class="icon"/>`), reason: ReasonAttributeNotAllowed},
		{name: "viewBox number ending in a dot", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5. 5."/>`), reason: ReasonNoViewBox},
		{name: "empty prefix declaration", input: withContent(`<g xmlns:a=""/>`), reason: ReasonNotXML},
		{name: "xml prefix declaration", input: withContent(`<g xmlns:xml="urn:x"/>`), reason: ReasonNotXML},
		{name: "xmlns prefix declaration", input: withContent(`<g xmlns:xmlns="urn:x"/>`), reason: ReasonNotXML},
		{name: "function name with a Kelvin sign", input: withContent("<path transform=\"s\u212Aewx(4)\"/>"), reason: ReasonExternalReference},
		{name: "function name after a space", input: withContent(`<path fill="rgb (1,2,3)"/>`), reason: ReasonExternalReference},
		{name: "xml base", input: withContent(`<path xml:base="https://example.test/"/>`), reason: ReasonAttributeNotAllowed},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			result := Check(testCase.input)

			if result.Accepted || result.Reason != testCase.reason || len(result.SVG) != 0 {
				t.Fatalf("Check() = %+v, want refusal %q", result, testCase.reason)
			}
		})
	}

	t.Run("accepted bytes are preserved", func(t *testing.T) {
		input := []byte("\xef\xbb\xbf" + string(validSVG))
		result := Check(input)

		if !result.Accepted || result.Reason != "" || !bytes.Equal(result.SVG, input) {
			t.Fatalf("Check() = %+v, want accepted original bytes", result)
		}

		result.SVG[0] = 0

		if input[0] != 0xef {
			t.Fatal("accepted bytes alias the input")
		}
	})
}

func TestCheckLimitBoundaries(t *testing.T) {
	validWithChildren := func(children string) []byte {
		return []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` + children + `</svg>`)
	}

	cases := []struct {
		name  string
		input []byte
	}{
		{name: "depth cap", input: validWithChildren(strings.Repeat("<g>", MaxDepth-1) + strings.Repeat("</g>", MaxDepth-1))},
		{name: "element cap", input: validWithChildren(strings.Repeat("<g/>", MaxElements-1))},
		{name: "namespace declaration with an on prefix", input: validWithChildren(`<g xmlns:one="urn:x"/>`)},
		{name: "viewBox with exponent and commas", input: []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox=" -1.5e1,.5 , 24.0,2E1 "/>`)},
		{name: "rgb and transform functions", input: validWithChildren(`<path fill="rgb(1,2,3)" transform="translate(1 2) rotate(45)"/>`)},
		{name: "mask reference outside a definition", input: validWithChildren(`<path mask="url(#a)" clip-path="url(#b)"/>`)},
		{name: "comment", input: validWithChildren(`<!-- plain note -->`)},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			result := Check(testCase.input)

			if !result.Accepted {
				t.Fatalf("Check() refused boundary input with %q", result.Reason)
			}
		})
	}
}

func readExpectedFixtures(t *testing.T) []expectedFixture {
	t.Helper()

	data, err := os.ReadFile(filepath.Join(fixtureDirectory, "expected.json"))
	if err != nil {
		t.Fatalf("read expected.json: %v", err)
	}

	var fixtures []expectedFixture

	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatalf("decode expected.json: %v", err)
	}

	if len(fixtures) == 0 {
		t.Fatal("expected.json contains no fixtures")
	}

	return fixtures
}
