package lookup

// Result is the JSON the dns-util route answers with. DurationMs is set on every outcome that reached the resolver.
type Result struct {
	Success    bool     `json:"success"`
	Error      string   `json:"error,omitempty"`
	Message    string   `json:"message,omitempty"`
	Hostname   string   `json:"hostname,omitempty"`
	Addresses  []string `json:"addresses,omitempty"`
	Cname      string   `json:"cname,omitempty"`
	DurationMs float64  `json:"durationMs,omitempty"`
}
