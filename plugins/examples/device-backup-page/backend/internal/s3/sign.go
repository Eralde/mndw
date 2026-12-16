package s3

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

const emptyPayloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

func (c *Client) sign(req *http.Request, payloadHash string) {
	c.signAt(req, payloadHash, time.Now().UTC())
}

func (c *Client) signAt(req *http.Request, payloadHash string, stamp time.Time) {
	stamp = stamp.UTC()
	date := stamp.Format("20060102")

	req.Header.Set("x-amz-date", stamp.Format("20060102T150405Z"))
	req.Header.Set("x-amz-content-sha256", payloadHash)

	canonical, signedHeaders := canonicalRequest(req, payloadHash)
	scope := date + "/" + c.region + "/s3/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" + req.Header.Get("x-amz-date") + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	signingKey := hmacSHA256([]byte("AWS4"+c.secret), date)
	signingKey = hmacSHA256(signingKey, c.region)
	signingKey = hmacSHA256(signingKey, "s3")
	signingKey = hmacSHA256(signingKey, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(signingKey, stringToSign))

	req.Header.Set("Authorization", fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s,SignedHeaders=%s,Signature=%s",
		c.access, scope, signedHeaders, signature,
	))
}

func canonicalRequest(req *http.Request, payloadHash string) (string, string) {
	headers := map[string]string{"host": canonicalHost(req)}

	for name, values := range req.Header {
		lowerName := strings.ToLower(name)

		if !strings.HasPrefix(lowerName, "x-amz-") && lowerName != "range" && lowerName != "date" && lowerName != "content-md5" {
			continue
		}

		headers[lowerName] = normalizeHeaderValue(strings.Join(values, ","))
	}

	names := make([]string, 0, len(headers))

	for name := range headers {
		names = append(names, name)
	}

	sort.Strings(names)

	canonicalHeaders := strings.Builder{}

	for _, name := range names {
		canonicalHeaders.WriteString(name)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(headers[name])
		canonicalHeaders.WriteByte('\n')
	}

	canonical := strings.Join([]string{
		req.Method,
		canonicalURI(req.URL),
		canonicalQuery(req.URL),
		canonicalHeaders.String(),
		strings.Join(names, ";"),
		payloadHash,
	}, "\n")

	return canonical, strings.Join(names, ";")
}

func canonicalHost(req *http.Request) string {
	if req.Host != "" {
		return normalizeHeaderValue(req.Host)
	}

	return normalizeHeaderValue(req.URL.Host)
}

func canonicalURI(target *url.URL) string {
	if target.Path == "" {
		return "/"
	}

	return canonicalURIPath(target.Path)
}

func canonicalURIPath(path string) string {
	parts := strings.Split(path, "/")

	for index, part := range parts {
		parts[index] = uriEncode(part)
	}

	return strings.Join(parts, "/")
}

func canonicalQuery(target *url.URL) string {
	values, err := url.ParseQuery(target.RawQuery)
	if err != nil {
		return ""
	}

	return encodeQuery(values)
}

func encodeQuery(values url.Values) string {
	keys := make([]string, 0, len(values))

	for key := range values {
		keys = append(keys, key)
	}

	sort.Strings(keys)

	pairs := make([]string, 0)

	for _, key := range keys {
		items := append([]string(nil), values[key]...)

		sort.Strings(items)

		for _, value := range items {
			pairs = append(pairs, uriEncode(key)+"="+uriEncode(value))
		}
	}

	return strings.Join(pairs, "&")
}

func uriEncode(value string) string {
	const hexDigits = "0123456789ABCDEF"

	encoded := make([]byte, 0, len(value))

	for _, valueByte := range []byte(value) {
		if valueByte >= 'A' && valueByte <= 'Z' || valueByte >= 'a' && valueByte <= 'z' ||
			valueByte >= '0' && valueByte <= '9' || strings.ContainsRune("-._~", rune(valueByte)) {
			encoded = append(encoded, valueByte)

			continue
		}

		encoded = append(encoded, '%', hexDigits[valueByte>>4], hexDigits[valueByte&0x0f])
	}

	return string(encoded)
}

func normalizeHeaderValue(value string) string {
	return strings.Join(strings.Fields(value), " ")
}

func sha256Hex(value []byte) string {
	digest := sha256.Sum256(value)

	return hex.EncodeToString(digest[:])
}

func hmacSHA256(key []byte, value string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(value))

	return mac.Sum(nil)
}
