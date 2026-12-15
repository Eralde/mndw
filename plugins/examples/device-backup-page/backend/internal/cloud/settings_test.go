package cloud

import (
	"strings"
	"testing"

	"device-backup-page/internal/store"
)

func validWebDAVInput() Input {
	return Input{
		Enabled: true, Kind: "webdav", Folder: "mndw-backups/daily", KeepCloud: 7,
		WebDAV: store.CloudWebDAV{
			URL: "https://cloud.example.com/remote.php/dav/files/router", User: "router", Password: "private-password",
		},
	}
}

func validS3Input() Input {
	return Input{
		Enabled: true, Kind: "s3", Folder: "mndw-backups/daily", KeepCloud: 7,
		S3: store.CloudS3{
			Endpoint: "https://s3.eu-west-1.example.com", Region: "eu-west-1", Bucket: "router-backups",
			AccessKey: "ACCESSKEY", SecretKey: "private-secret",
		},
	}
}

func webDAVWithoutPassword(address, folder string, force bool) Input {
	input := validWebDAVInput()
	input.WebDAV.URL = address
	input.WebDAV.Password = ""
	input.Folder = folder
	input.Force = force

	return input
}

func s3WithoutSecret(endpoint, bucket string, force bool) Input {
	input := validS3Input()
	input.S3.Endpoint = endpoint
	input.S3.Bucket = bucket
	input.S3.SecretKey = ""
	input.Force = force

	return input
}

func TestValidateRefusesEachInvalidField(t *testing.T) {
	tests := []struct {
		name  string
		kind  string
		field string
		value string
		keep  int
		code  string
	}{
		{name: "kind", kind: "webdav", field: "kind", value: "ftp", code: CodeBadCloudKind},
		{name: "WebDAV URL", kind: "webdav", field: "url", value: "http://cloud.example.com/dav", code: CodeBadCloudURL},
		{name: "S3 HTTP endpoint", kind: "s3", field: "endpoint", value: "http://s3.example.com", code: CodeBadCloudURL},
		{name: "S3 endpoint user info", kind: "s3", field: "endpoint", value: "https://user@s3.example.com", code: CodeBadCloudURL},
		{name: "S3 endpoint query", kind: "s3", field: "endpoint", value: "https://s3.example.com?region=eu", code: CodeBadCloudURL},
		{name: "S3 endpoint fragment", kind: "s3", field: "endpoint", value: "https://s3.example.com#bucket", code: CodeBadCloudURL},
		{name: "S3 endpoint path", kind: "s3", field: "endpoint", value: "https://s3.example.com/bucket", code: CodeBadCloudURL},
		{name: "user", kind: "webdav", field: "user", value: "router:admin", code: CodeBadCloudUser},
		{name: "password control", kind: "webdav", field: "password", value: "bad\nsecret", code: CodeBadCloudPassword},
		{name: "required password", kind: "webdav", field: "password", value: "", code: CodeBadCloudPassword},
		{name: "region", kind: "s3", field: "region", value: "EU-west-1", code: CodeBadCloudRegion},
		{name: "bucket characters", kind: "s3", field: "bucket", value: "-bad", code: CodeBadCloudBucket},
		{name: "bucket uppercase", kind: "s3", field: "bucket", value: "Router-Backups", code: CodeBadCloudBucket},
		{name: "access key", kind: "s3", field: "accessKey", value: "has space", code: CodeBadCloudKey},
		{name: "secret key control", kind: "s3", field: "secretKey", value: "bad\x00secret", code: CodeBadCloudKey},
		{name: "required secret key", kind: "s3", field: "secretKey", value: "", code: CodeBadCloudKey},
		{name: "folder", kind: "webdav", field: "folder", value: "safe/../bad", code: CodeBadCloudFolder},
		{name: "keepCloud", kind: "webdav", field: "keepCloud", keep: 31, code: CodeBadKeepCloud},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			input := validWebDAVInput()
			if test.kind == "s3" {
				input = validS3Input()
			}

			switch test.field {
			case "kind":
				input.Kind = test.value
			case "url":
				input.WebDAV.URL = test.value
			case "endpoint":
				input.S3.Endpoint = test.value
			case "user":
				input.WebDAV.User = test.value
			case "password":
				input.WebDAV.Password = test.value
			case "region":
				input.S3.Region = test.value
			case "bucket":
				input.S3.Bucket = test.value
			case "accessKey":
				input.S3.AccessKey = test.value
			case "secretKey":
				input.S3.SecretKey = test.value
			case "folder":
				input.Folder = test.value
			case "keepCloud":
				input.KeepCloud = test.keep
			}

			_, problem := Validate(input, store.Cloud{})
			if problem == nil || problem.Code != test.code || problem.Field != test.field {
				t.Fatalf("problem = %+v, want code %q field %q", problem, test.code, test.field)
			}
			for _, secret := range []string{input.WebDAV.Password, input.S3.SecretKey} {
				if secret != "" && strings.Contains(problem.Error(), secret) {
					t.Fatalf("error text exposed input secret: %q", problem.Error())
				}
			}
		})
	}
}

func TestValidateBindsKeptSecretsToDestination(t *testing.T) {
	webDAVStored := store.Cloud{
		Kind: "webdav", WebDAV: &store.CloudWebDAV{URL: "https://cloud.example.com/dav/", User: "router", Password: "stored-password"},
	}
	s3Stored := store.Cloud{
		Kind: "s3", S3: &store.CloudS3{
			Endpoint: "https://s3.eu-west-1.example.com", Region: "eu-west-1", Bucket: "router-backups",
			AccessKey: "ACCESSKEY", SecretKey: "stored-secret",
		},
	}

	tests := []struct {
		name       string
		input      Input
		stored     store.Cloud
		wantCode   string
		wantField  string
		wantSecret string
	}{
		{
			name:   "address host changed, secret left out",
			input:  webDAVWithoutPassword("https://other.example.com/dav", "mndw-backups/daily", false),
			stored: webDAVStored, wantCode: CodeBadCloudPassword, wantField: "password",
		},
		{
			name:   "address host changed with force, secret left out",
			input:  webDAVWithoutPassword("https://other.example.com/dav", "mndw-backups/daily", true),
			stored: webDAVStored, wantCode: CodeBadCloudPassword, wantField: "password",
		},
		{
			name:   "kind changed, secret left out",
			input:  s3WithoutSecret("https://s3.eu-west-1.example.com", "router-backups", false),
			stored: webDAVStored, wantCode: CodeBadCloudKey, wantField: "secretKey",
		},
		{
			name:   "kind changed with force, secret left out",
			input:  s3WithoutSecret("https://s3.eu-west-1.example.com", "router-backups", true),
			stored: webDAVStored, wantCode: CodeBadCloudKey, wantField: "secretKey",
		},
		{
			name:   "bucket changed, secret left out",
			input:  s3WithoutSecret("https://s3.eu-west-1.example.com", "another-bucket", false),
			stored: s3Stored, wantCode: CodeBadCloudKey, wantField: "secretKey",
		},
		{
			name:   "bucket changed with force, secret left out",
			input:  s3WithoutSecret("https://s3.eu-west-1.example.com", "another-bucket", true),
			stored: s3Stored, wantCode: CodeBadCloudKey, wantField: "secretKey",
		},
		{
			name:   "only the folder changed, secret left out",
			input:  webDAVWithoutPassword("https://cloud.example.com/remote.php/dav/files/router", "other-folder", false),
			stored: webDAVStored, wantSecret: "stored-password",
		},
		{
			name:   "WebDAV path changed, secret stays bound to host",
			input:  webDAVWithoutPassword("https://cloud.example.com/different/path", "mndw-backups/daily", false),
			stored: webDAVStored, wantSecret: "stored-password",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, problem := Validate(test.input, test.stored)
			if test.wantCode != "" {
				if problem == nil || problem.Code != test.wantCode || problem.Field != test.wantField {
					t.Fatalf("problem = %+v, want code %q field %q", problem, test.wantCode, test.wantField)
				}
				return
			}
			if problem != nil {
				t.Fatalf("unexpected problem: %+v", problem)
			}
			if got.WebDAV == nil || got.WebDAV.Password != test.wantSecret {
				t.Fatal("WebDAV password was not retained")
			}
		})
	}
}

func TestValidateAllowsMissingSecretOnlyWhenDisabledAndUnconfigured(t *testing.T) {
	input := validWebDAVInput()
	input.Enabled = false
	input.WebDAV.Password = ""

	got, problem := Validate(input, store.Cloud{})
	if problem != nil {
		t.Fatalf("unexpected problem: %+v", problem)
	}
	if got.Enabled || got.WebDAV == nil || got.WebDAV.Password != "" {
		t.Fatal("disabled destination did not allow an empty secret")
	}
}

func TestValidateRequiresSecretWhenStoredSecretIsEmpty(t *testing.T) {
	input := validWebDAVInput()
	input.WebDAV.Password = ""
	stored := store.Cloud{
		Kind: "webdav", WebDAV: &store.CloudWebDAV{URL: "https://cloud.example.com/remote.php/dav/files/router/", User: "router"},
	}

	_, problem := Validate(input, stored)
	if problem == nil || problem.Code != CodeBadCloudPassword || problem.Field != "password" {
		t.Fatalf("problem = %+v, want required password", problem)
	}
}

func TestValidateNormalizesWebDAVAddressAndStoresOnlySelectedBlock(t *testing.T) {
	input := validWebDAVInput()
	input.WebDAV.URL = "HTTPS://Cloud.Example.com/dav"
	input.S3 = store.CloudS3{SecretKey: "ignored-secret"}

	got, problem := Validate(input, store.Cloud{})
	if problem != nil {
		t.Fatalf("unexpected problem: %s", problem.Error())
	}
	if got.WebDAV == nil || got.WebDAV.URL != "https://Cloud.Example.com/dav/" || got.S3 != nil {
		t.Fatal("WebDAV address was not normalized or inactive S3 settings were kept")
	}
}

func TestValidateNormalizesS3Endpoint(t *testing.T) {
	tests := []struct {
		name     string
		endpoint string
	}{
		{name: "bare host", endpoint: "s3.eu-central-003.backblazeb2.com"},
		{name: "one trailing slash", endpoint: "https://s3.eu-central-003.backblazeb2.com/"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			input := validS3Input()
			input.S3.Endpoint = test.endpoint

			got, problem := Validate(input, store.Cloud{})
			if problem != nil {
				t.Fatalf("unexpected problem: %+v", problem)
			}
			if got.S3 == nil {
				t.Fatal("validated settings have no S3 block")
			}
			if got.S3.Endpoint != "https://s3.eu-central-003.backblazeb2.com" {
				t.Fatalf("stored S3 endpoint %q, want normalized HTTPS host", got.S3.Endpoint)
			}
		})
	}
}
