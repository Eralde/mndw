package cloud

import (
	"net/url"
	"strings"
	"unicode"

	"device-backup-page/internal/store"
)

// Input is the body accepted by the cloud settings route. Force controls
// whether a failed remote check may be saved; it never bypasses secret binding.
// Check asks for the remote check alone: nothing is saved.
type Input struct {
	Enabled   bool              `json:"enabled"`
	Kind      string            `json:"kind"`
	Folder    string            `json:"folder"`
	KeepCloud int               `json:"keepCloud"`
	NoDelete  bool              `json:"noDelete"`
	WebDAV    store.CloudWebDAV `json:"webdav"`
	S3        store.CloudS3     `json:"s3"`
	Force     bool              `json:"force"`
	Check     bool              `json:"check"`
}

// Problem describes a rejected settings field without echoing any input.
type Problem struct {
	Code  string
	Field string
}

// Error returns only the stable code, never the rejected value or secret.
func (p *Problem) Error() string {
	return p.Code
}

// Validate checks a settings request and returns the persisted form. An empty
// password or secret key keeps the stored value only when its destination is
// still bound to the same kind and address (and S3 bucket).
func Validate(input Input, stored store.Cloud) (store.Cloud, *Problem) {
	if input.Kind != "webdav" && input.Kind != "s3" {
		return store.Cloud{}, problem(CodeBadCloudKind, "kind")
	}

	if !ValidFolder(input.Folder) {
		return store.Cloud{}, problem(CodeBadCloudFolder, "folder")
	}

	if input.KeepCloud < store.MinKeepCloud || input.KeepCloud > store.MaxKeepCloud {
		return store.Cloud{}, problem(CodeBadKeepCloud, "keepCloud")
	}

	result := store.Cloud{
		Enabled: input.Enabled, Kind: input.Kind, Folder: input.Folder, KeepCloud: input.KeepCloud,
		NoDelete: input.NoDelete,
	}

	switch input.Kind {
	case "webdav":
		address, ok := ValidAddress(input.WebDAV.URL, false)

		if !ok {
			return store.Cloud{}, problem(CodeBadCloudURL, "url")
		}

		if !validUser(input.WebDAV.User) {
			return store.Cloud{}, problem(CodeBadCloudUser, "user")
		}

		if input.WebDAV.Password != "" && !validPassword(input.WebDAV.Password) {
			return store.Cloud{}, problem(CodeBadCloudPassword, "password")
		}

		password := input.WebDAV.Password

		if password == "" {
			if stored.Kind == "webdav" && stored.WebDAV != nil && stored.WebDAV.Password != "" &&
				sameOrigin(address, stored.WebDAV.URL) {
				password = stored.WebDAV.Password
			}

			if password == "" && (input.Enabled || storedHasSecret(stored)) {
				return store.Cloud{}, problem(CodeBadCloudPassword, "password")
			}
		}

		result.WebDAV = &store.CloudWebDAV{URL: address, User: input.WebDAV.User, Password: password}

	case "s3":
		address, ok := validS3Address(input.S3.Endpoint)

		if !ok {
			return store.Cloud{}, problem(CodeBadCloudURL, "endpoint")
		}

		if !validRegion(input.S3.Region) {
			return store.Cloud{}, problem(CodeBadCloudRegion, "region")
		}

		if !validBucket(input.S3.Bucket) {
			return store.Cloud{}, problem(CodeBadCloudBucket, "bucket")
		}

		if !validAccessKey(input.S3.AccessKey) {
			return store.Cloud{}, problem(CodeBadCloudKey, "accessKey")
		}

		if input.S3.SecretKey != "" && !validSecretKey(input.S3.SecretKey) {
			return store.Cloud{}, problem(CodeBadCloudKey, "secretKey")
		}

		secretKey := input.S3.SecretKey

		if secretKey == "" {
			if stored.Kind == "s3" && stored.S3 != nil && stored.S3.SecretKey != "" &&
				stored.S3.Bucket == input.S3.Bucket && sameOrigin(address, stored.S3.Endpoint) {
				secretKey = stored.S3.SecretKey
			}

			if secretKey == "" && (input.Enabled || storedHasSecret(stored)) {
				return store.Cloud{}, problem(CodeBadCloudKey, "secretKey")
			}
		}

		result.S3 = &store.CloudS3{
			Endpoint: address, Region: input.S3.Region, Bucket: input.S3.Bucket,
			AccessKey: input.S3.AccessKey, SecretKey: secretKey,
		}
	}

	return result, nil
}

func validS3Address(raw string) (string, bool) {
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}

	raw = strings.TrimSuffix(raw, "/")

	return ValidAddress(raw, true)
}

func problem(code, field string) *Problem {
	return &Problem{Code: code, Field: field}
}

func storedHasSecret(cloud store.Cloud) bool {
	return cloud.WebDAV != nil && cloud.WebDAV.Password != "" || cloud.S3 != nil && cloud.S3.SecretKey != ""
}

func ValidAddress(raw string, noPath bool) (string, bool) {
	if len(raw) == 0 || len(raw) > 512 || strings.Contains(raw, "#") {
		return "", false
	}

	parsed, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" || parsed.Hostname() == "" {
		return "", false
	}

	if parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || parsed.Opaque != "" {
		return "", false
	}

	if noPath && (parsed.Path != "" || parsed.RawPath != "") {
		return "", false
	}

	parsed.Scheme = "https"

	if !noPath && !strings.HasSuffix(parsed.Path, "/") {
		parsed.Path += "/"

		if parsed.RawPath != "" {
			parsed.RawPath += "/"
		}
	}

	address := parsed.String()

	if len(address) > 512 {
		return "", false
	}

	return address, true
}

func sameOrigin(left, right string) bool {
	leftURL, leftErr := url.Parse(left)
	rightURL, rightErr := url.Parse(right)

	if leftErr != nil || rightErr != nil || leftURL.Hostname() == "" || rightURL.Hostname() == "" {
		return false
	}

	leftPort, rightPort := leftURL.Port(), rightURL.Port()

	if leftPort == "" {
		leftPort = "443"
	}

	if rightPort == "" {
		rightPort = "443"
	}

	return strings.EqualFold(leftURL.Scheme, rightURL.Scheme) &&
		strings.EqualFold(leftURL.Hostname(), rightURL.Hostname()) && leftPort == rightPort
}

func validUser(value string) bool {
	if len(value) < 1 || len(value) > 256 || strings.Contains(value, ":") {
		return false
	}

	for _, char := range value {
		if unicode.IsControl(char) {
			return false
		}
	}

	return true
}

func validPassword(value string) bool {
	return len(value) >= 1 && len(value) <= 256 && !strings.ContainsAny(value, "\r\n\x00")
}

func validRegion(value string) bool {
	if len(value) < 1 || len(value) > 64 {
		return false
	}

	for _, char := range value {
		if char < 'a' || char > 'z' {
			if (char < '0' || char > '9') && char != '-' {
				return false
			}
		}
	}

	return true
}

func validBucket(value string) bool {
	if len(value) < 3 || len(value) > 63 || !asciiAlphaNum(value[0]) || !asciiAlphaNum(value[len(value)-1]) {
		return false
	}

	for index := 0; index < len(value); index++ {
		char := value[index]

		if !asciiLowerAlphaNum(char) && char != '.' && char != '-' {
			return false
		}
	}

	return true
}

func validAccessKey(value string) bool {
	if len(value) < 1 || len(value) > 128 {
		return false
	}

	for index := 0; index < len(value); index++ {
		if value[index] < 0x21 || value[index] > 0x7e {
			return false
		}
	}

	return true
}

func validSecretKey(value string) bool {
	if len(value) < 1 || len(value) > 256 {
		return false
	}

	for _, char := range value {
		if unicode.IsControl(char) {
			return false
		}
	}

	return true
}

func ValidFolder(value string) bool {
	parts := strings.Split(value, "/")

	if len(parts) < 1 || len(parts) > 4 {
		return false
	}

	for _, part := range parts {
		if len(part) < 1 || len(part) > 64 || part == "." || part == ".." {
			return false
		}

		for index := 0; index < len(part); index++ {
			char := part[index]

			if !asciiAlphaNum(char) && char != ' ' && char != '.' && char != '_' && char != '-' {
				return false
			}
		}
	}

	return true
}

func asciiAlphaNum(char byte) bool {
	return char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9'
}

func asciiLowerAlphaNum(char byte) bool {
	return char >= 'a' && char <= 'z' || char >= '0' && char <= '9'
}
