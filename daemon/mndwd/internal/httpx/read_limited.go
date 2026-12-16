package httpx

import "io"

// ReadLimited reads at most limit+1 bytes and reports whether the body exceeds limit.
func ReadLimited(body io.Reader, limit int64) ([]byte, bool, error) {
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, false, err
	}

	if int64(len(data)) > limit {
		return nil, true, nil
	}

	return data, false, nil
}
