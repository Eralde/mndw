package s3

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

const (
	awsExampleAccess = "AKIAIOSFODNN7EXAMPLE"
	awsExampleSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
)

func TestPublishedAWSSignatureExamples(t *testing.T) {
	cases := []struct {
		name        string
		method      string
		target      string
		payloadHash string
		headers     map[string]string
		want        string
	}{
		{
			name:        "GET object",
			method:      http.MethodGet,
			target:      "https://examplebucket.s3.amazonaws.com/test.txt",
			payloadHash: emptyPayloadHash,
			headers:     map[string]string{"Range": "bytes=0-9"},
			want: "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
				"SignedHeaders=host;range;x-amz-content-sha256;x-amz-date," +
				"Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
		},
		{
			name:        "PUT object",
			method:      http.MethodPut,
			target:      "https://examplebucket.s3.amazonaws.com/test$file.text",
			payloadHash: "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
			headers: map[string]string{
				"Date":                "Fri, 24 May 2013 00:00:00 GMT",
				"x-amz-storage-class": "REDUCED_REDUNDANCY",
			},
			want: "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
				"SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class," +
				"Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
		},
		{
			name:        "GET bucket objects",
			method:      http.MethodGet,
			target:      "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J",
			payloadHash: emptyPayloadHash,
			want: "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
				"SignedHeaders=host;x-amz-content-sha256;x-amz-date," +
				"Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			req, err := http.NewRequest(test.method, test.target, nil)
			if err != nil {
				t.Fatal(err)
			}

			for name, value := range test.headers {
				req.Header.Set(name, value)
			}

			client := &Client{access: awsExampleAccess, secret: awsExampleSecret, region: "us-east-1"}

			client.signAt(req, test.payloadHash, time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC))

			if got := req.Header.Get("Authorization"); got != test.want {
				t.Fatalf("Authorization\n got: %s\nwant: %s", got, test.want)
			}
		})
	}
}

func TestSigV4EncodingUsesPercent20AndPreservesPathSeparators(t *testing.T) {
	if got, want := canonicalURIPath("/mndw backups/one two"), "/mndw%20backups/one%20two"; got != want {
		t.Fatalf("canonical URI %q, want %q", got, want)
	}

	if got, want := uriEncode("mndw backups/"), "mndw%20backups%2F"; got != want {
		t.Fatalf("query encoding %q, want %q", got, want)
	}

	if strings.Contains(uriEncode("mndw backups/"), "+") {
		t.Fatal("SigV4 encoding used plus for a space")
	}
}
