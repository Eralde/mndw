package svgcheck

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func FuzzCheck(f *testing.F) {
	data, err := os.ReadFile(filepath.Join(fixtureDirectory, "expected.json"))
	if err != nil {
		f.Fatalf("read expected.json: %v", err)
	}

	var fixtures []expectedFixture

	if err := json.Unmarshal(data, &fixtures); err != nil {
		f.Fatalf("decode expected.json: %v", err)
	}

	for _, fixture := range fixtures {
		input, err := os.ReadFile(filepath.Join(fixtureDirectory, filepath.FromSlash(fixture.File)))
		if err != nil {
			f.Fatalf("read fixture %q: %v", fixture.File, err)
		}

		f.Add(input)
	}

	f.Add([]byte(""))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><mask id="a"><path d="M0 0" mask="url(#b)"/></mask></defs></svg>`))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="u\72l(https://evil.test/p.svg#x)" d="M0 0"/></svg>`))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path mask="&#92;75 rl(https://evil.test/)"/></svg>`))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect fill="image-set('https://evil.test/a.png' 1x)"/></svg>`))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><!--><img src=x onerror=alert(1)>--></svg>`))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><desc><g><![CDATA[><img src=x>]]></g></desc></svg>`))
	f.Add([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0"/></svg>`))

	f.Fuzz(func(t *testing.T, input []byte) {
		result := Check(input)
		repeated := Check(input)

		if result.Accepted != repeated.Accepted || result.Reason != repeated.Reason {
			t.Fatalf("verdict changed between checks: first %+v, second %+v", result, repeated)
		}

		if !result.Accepted {
			if result.Reason == "" || len(result.SVG) != 0 {
				t.Fatalf("refusal has unstable output: %+v", result)
			}

			return
		}

		if result.Reason != "" || !bytes.Equal(result.SVG, input) {
			t.Fatalf("accepted result changed bytes or included a reason: %+v", result)
		}

		rechecked := Check(result.SVG)

		if !rechecked.Accepted || rechecked.Reason != "" || !bytes.Equal(rechecked.SVG, result.SVG) {
			t.Fatalf("accepted output failed a second check: %+v", rechecked)
		}

		if problem := unsafeAcceptedInput(result.SVG); problem != "" {
			t.Fatalf("accepted input is unsafe: %s\n%q", problem, result.SVG)
		}
	})
}

// unsafeAcceptedInput looks at accepted bytes without using Check's helpers: a bug shared by Check and its helpers
// would pass the rechecks above.
func unsafeAcceptedInput(input []byte) string {
	lower := strings.ToLower(string(input))

	for _, marker := range []string{"<script", "<!doctype", "<!entity", "<![cdata[", "<foreignobject", "<style", "<use"} {
		if strings.Contains(lower, marker) {
			return "contains " + marker
		}
	}

	allowed := map[string]bool{}

	for _, name := range strings.Fields(`svg g defs path rect circle ellipse line polyline polygon clipPath mask
		linearGradient radialGradient stop title desc`) {
		allowed[name] = true
	}

	decoder := xml.NewDecoder(bytes.NewReader(bytes.TrimPrefix(input, []byte("\xef\xbb\xbf"))))
	decoder.Strict = true

	var open []string

	for index := 0; ; index++ {
		token, err := decoder.RawToken()

		if errors.Is(err, io.EOF) {
			return ""
		}

		if err != nil {
			return "raw token error: " + err.Error()
		}

		switch value := token.(type) {
		case xml.Directive:
			return "directive"
		case xml.ProcInst:
			if index != 0 || value.Target != "xml" {
				return "processing instruction " + value.Target
			}
		case xml.Comment:
			if strings.ContainsAny(string(value), "<>") || strings.HasPrefix(string(value), "-") {
				return "comment " + string(value)
			}
		case xml.CharData:
			if len(open) == 0 && strings.Trim(string(value), " \t\r\n") != "" {
				return "text outside the root"
			}
		case xml.EndElement:
			open = open[:len(open)-1]
		case xml.StartElement:
			if !allowed[value.Name.Local] {
				return "element " + value.Name.Local
			}

			if len(open) > 0 && (open[len(open)-1] == "title" || open[len(open)-1] == "desc") {
				return "element inside " + open[len(open)-1]
			}

			inside := value.Name.Local == "mask" || value.Name.Local == "clipPath"

			for _, name := range open {
				inside = inside || name == "mask" || name == "clipPath"
			}

			for _, attribute := range value.Attr {
				name := strings.ToLower(attribute.Name.Local)

				if attribute.Name.Space != "xmlns" && attribute.Name.Local != "xmlns" && strings.HasPrefix(name, "on") {
					return "event attribute " + name
				}

				if strings.Contains(attribute.Value, "\\") {
					return "backslash in " + name
				}

				if name == "href" && !strings.HasPrefix(attribute.Value, "#") {
					return "external href " + attribute.Value
				}

				text := strings.ToLower(attribute.Value)

				if problem := unsafeValue(text); problem != "" {
					return problem + " in " + name
				}

				if inside && (name == "mask" || name == "clip-path") {
					return "nested reference in " + name
				}
			}

			open = append(open, value.Name.Local)
		}
	}
}

func unsafeValue(text string) string {
	for _, marker := range []string{"javascript:", "data:", "@import", "expression(", "image-set(", "image(", "cross-fade("} {
		if strings.Contains(text, marker) {
			return marker
		}
	}

	compact := strings.Join(strings.Fields(text), "")

	for position := 0; ; {
		index := strings.Index(compact[position:], "url(")

		if index < 0 {
			return ""
		}

		position += index + len("url(")

		if !strings.HasPrefix(compact[position:], "#") {
			return "url without a local reference"
		}
	}
}
