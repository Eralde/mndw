package redact

import "testing"

func TestLine(t *testing.T) {
	tests := []struct {
		name string
		line string
		want string
	}{
		// A header name hides the rest of its line.
		{"bearer", "Authorization: Bearer abc123", "Authorization: [redacted]"},
		{"bearer without space", "Authorization:Bearer abc123", "Authorization:[redacted]"},
		{"basic", "Authorization: Basic dXNlcjpwYXNz", "Authorization: [redacted]"},
		{"basic without space", "Authorization:Basic dXNlcjpwYXNz", "Authorization:[redacted]"},
		{"bearer mixed case", "aUtHoRiZaTiOn: bEaReR abc123", "aUtHoRiZaTiOn: [redacted]"},
		{"basic upper case, space before the colon", "AUTHORIZATION : BASIC dXNlcjpwYXNz", "AUTHORIZATION : [redacted]"},
		{"bearer after an equals sign", "authorization=Bearer abc123", "authorization=[redacted]"},
		{
			"digest",
			`Authorization: Digest username="bob", realm="r", response="6629fae4"`,
			"Authorization: [redacted]",
		},
		{"cookie", "Cookie: a=b; c=d", "Cookie: [redacted]"},
		{"cookie without spaces", "cookie:a=b;c=d", "cookie:[redacted]"},
		{"cookie upper case", "COOKIE: a=b; c=d", "COOKIE: [redacted]"},
		{"proxy authorization", "Proxy-Authorization: Basic dXNlcjpwYXNz", "Proxy-Authorization: [redacted]"},
		{"set cookie", "Set-Cookie: sid=abc123; Path=/; HttpOnly", "Set-Cookie: [redacted]"},
		{"text before a header", "request failed: Authorization: Bearer abc123", "request failed: Authorization: [redacted]"},
		{"header in JSON", `{"authorization":"Bearer abc123","user":"bob"}`, `{"authorization":[redacted]`},
		{"printed header map", "map[Authorization:[Bearer abc123] Cookie:[a=b]]", "map[Authorization:[redacted]"},
		{"header name as another name's value", "bad token: Authorization: Bearer abc123", "bad token: [redacted] [redacted]"},
		{"value, then a header", "token=abc123 Cookie: a=b; c=d", "token=[redacted] Cookie: [redacted]"},
		{"header with no value", "Authorization:", "Authorization:"},
		{"header in JSON inside a quoted string", `body="{\"authorization\":\"Bearer abc123\"}"`, `body="{\"authorization\":[redacted]`},
		{"router session token", "X-Ndma-Tkn: 0123abcd", "X-Ndma-Tkn: [redacted]"},

		// A named credential is not always available, such as in a HAR name/value pair or a tail cut after its header.
		{"bare bearer", "diagnostic: Bearer abc123 expired", "diagnostic: Bearer [redacted] expired"},
		{"bare basic", "Basic dXNlcjpwYXNz", "Basic [redacted]"},
		{"bare mixed-case scheme", "bEaReR abc123", "bEaReR [redacted]"},
		{
			"HAR authorization value",
			`{"name":"Authorization","value":"Bearer abc123"}`,
			`{"name":"Authorization","value":"Bearer [redacted]"}`,
		},
		{"tail after authorization header", "Bearer abc123 request failed", "Bearer [redacted] request failed"},
		{"basic settings prose", "basic settings", "basic settings"},
		{"bearer authentication prose", "Bearer authentication required", "Bearer authentication required"},
		{"basic title-case prose", "Basic Settings", "Basic Settings"},
		{"invalid credential characters", "Bearer abc$123", "Bearer abc$123"},

		// Any other name hides one value.
		{"one word", "startup token=abc123 failed", "startup token=[redacted] failed"},
		{"colon and space", "password: hunter2", "password: [redacted]"},
		{"two names, upper case", "PASSWD=hunter2 SECRET:abc123", "PASSWD=[redacted] SECRET:[redacted]"},
		{"name inside a longer name", "X-Auth-Token: abc123 client_secret=def456", "X-Auth-Token: [redacted] client_secret=[redacted]"},
		{"query string", "GET http://host/?token=abc123&user=bob failed", "GET http://host/?token=[redacted] failed"},
		{"spaces around the sign", "password = hunter2", "password = [redacted]"},
		{"JSON", `{"token":"abc123","user":"bob"}`, `{"token":[redacted],"user":"bob"}`},
		{"double-quoted value with a space", `password="two words" user=bob`, "password=[redacted] user=bob"},
		{"single-quoted value with a space", "secret: 'two words' next", "secret: [redacted] next"},
		{"escaped quote in a value", `"password": "a\"b c", "user": "bob"`, `"password": [redacted], "user": "bob"`},
		{"quote never closed", `password="two words`, "password=[redacted]"},
		{"JSON inside a quoted string", `{"msg":"req","body":"{\"token\":\"abc123\"}"}`, `{"msg":"req","body":"{\"token\":[redacted]`},
		{"scheme word before the value", "access_token: Bearer abc123 expired", "access_token: [redacted] expired"},
		{
			"twice: the marker of an earlier pass",
			`{"level":"info","token":[REDACTED],"user":"bob","msg":"login ok"}`,
			`{"level":"info","token":[redacted],"user":"bob","msg":"login ok"}`,
		},

		// Only ASCII spaces separate, as in the host's copy of the rule.
		{"no-break space inside a value", "token=abc def", "token=[redacted]"},
		{"ideographic space after a header", "Cookie:　a=b", "Cookie:[redacted]"},

		// What stays readable.
		{"no name", "listening on /tmp/demo.sock", "listening on /tmp/demo.sock"},
		{"name without a sign", "token expired", "token expired"},
		{"name not right before the sign", "token_count: 5", "token_count: 5"},
		{"token of punctuation only", "bad token: } at line 3", "bad token: } at line 3"},
		{"quoted token of punctuation only", `unexpected token: "}" at line 3`, `unexpected token: "}" at line 3`},
		{"word after token", "bad token: abc at line 3", "bad token: [redacted] at line 3"},
		{"password of punctuation only", "password: } at line 3", "password: [redacted] at line 3"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := Line(test.line, "[redacted]"); got != test.want {
				t.Fatalf("Line(%q) = %q, want %q", test.line, got, test.want)
			}
		})
	}
}

func TestTextKeepsEachRuleOnItsLine(t *testing.T) {
	got := Text("token:\nabc123\nCookie: a=b; c=d\nexit status 1", "[redacted]")

	if want := "token:\nabc123\nCookie: [redacted]\nexit status 1"; got != want {
		t.Fatalf("Text = %q, want %q", got, want)
	}
}

func TestIsSecretName(t *testing.T) {
	tests := []struct {
		name string
		want bool
	}{
		{"token", true},
		{"Authorization", true},
		{"Proxy-Authorization", true},
		{"set-cookie", true},
		{"X-NDMA-TKN", true},
		{"access_token", true},
		{"client_secret", true},
		{"token_count", false},
		{"cookies", false},
		{"status", false},
	}

	for _, test := range tests {
		if got := IsSecretName(test.name); got != test.want {
			t.Errorf("IsSecretName(%q) = %v, want %v", test.name, got, test.want)
		}
	}
}
