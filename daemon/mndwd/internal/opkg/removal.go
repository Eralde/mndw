package opkg

import (
	"context"
	"fmt"
	"os"
	"strings"
)

type installedPackage struct {
	name         string
	status       string
	dependencies []string
}

func (m *execManager) AssessRemoval(ctx context.Context, packages []string) ([]RemovalAssessment, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	if len(packages) == 0 {
		return []RemovalAssessment{}, nil
	}

	if err := validate(packages); err != nil {
		return nil, err
	}

	m.defaults()

	status, err := os.ReadFile(m.statusPath)
	if err != nil {
		return nil, fmt.Errorf("read opkg status: %w", err)
	}

	installed, dependents, err := parseInstalledStatus(string(status))
	if err != nil {
		return nil, err
	}

	assessments := make([]RemovalAssessment, 0, len(packages))

	for _, name := range packages {
		_, isInstalled := installed[name]
		packageDependents := dependents[name]
		assessments = append(assessments, RemovalAssessment{
			Name:       name,
			Installed:  isInstalled,
			Required:   name == "mndw" || len(packageDependents) > 0,
			Dependents: packageDependents,
		})
	}

	return assessments, nil
}

func (m *stubManager) AssessRemoval(ctx context.Context, packages []string) ([]RemovalAssessment, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	if len(packages) == 0 {
		return []RemovalAssessment{}, nil
	}

	if err := validate(packages); err != nil {
		return nil, err
	}

	m.mu.Lock()

	defer m.mu.Unlock()

	assessments := make([]RemovalAssessment, 0, len(packages))

	for _, name := range packages {
		_, isInstalled := m.installed[name]
		assessments = append(assessments, RemovalAssessment{
			Name:      name,
			Installed: isInstalled,
			Required:  name == "mndw",
		})
	}

	return assessments, nil
}

func parseInstalledStatus(contents string) (map[string]struct{}, map[string][]string, error) {
	installed := make(map[string]struct{})
	records := make([]installedPackage, 0)
	current := installedPackage{}
	lastField := ""

	finish := func() error {
		if !strings.Contains(" "+current.status+" ", " installed ") {
			current = installedPackage{}

			return nil
		}

		if !pkgNameRe.MatchString(current.name) {
			return fmt.Errorf("malformed installed opkg status record: missing or invalid package name %q", current.name)
		}

		installed[current.name] = struct{}{}
		records = append(records, current)

		current = installedPackage{}

		return nil
	}

	for _, line := range strings.Split(strings.ReplaceAll(contents, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			if err := finish(); err != nil {
				return nil, nil, err
			}

			lastField = ""

			continue
		}

		if (lastField == "Depends" || lastField == "Pre-Depends") && (line[0] == ' ' || line[0] == '\t') {
			current.dependencies = append(current.dependencies, dependencyNames(line)...)

			continue
		}

		key, value, ok := strings.Cut(line, ":")

		if !ok {
			continue
		}

		lastField = strings.TrimSpace(key)
		value = strings.TrimSpace(value)

		switch lastField {
		case "Package":
			current.name = value
		case "Status":
			current.status = value
		case "Depends", "Pre-Depends":
			current.dependencies = append(current.dependencies, dependencyNames(value)...)
		}
	}

	if err := finish(); err != nil {
		return nil, nil, err
	}

	dependents := make(map[string][]string)
	seen := make(map[string]map[string]struct{})

	for _, record := range records {
		for _, dependency := range record.dependencies {
			if seen[dependency] == nil {
				seen[dependency] = make(map[string]struct{})
			}

			if _, exists := seen[dependency][record.name]; exists {
				continue
			}

			seen[dependency][record.name] = struct{}{}
			dependents[dependency] = append(dependents[dependency], record.name)
		}
	}

	return installed, dependents, nil
}

func dependencyNames(value string) []string {
	parts := strings.FieldsFunc(value, func(r rune) bool { return r == ',' || r == '|' })
	names := make([]string, 0, len(parts))

	for _, part := range parts {
		fields := strings.Fields(strings.TrimSpace(part))

		if len(fields) == 0 {
			continue
		}

		name := strings.SplitN(fields[0], ":", 2)[0]

		if pkgNameRe.MatchString(name) {
			names = append(names, name)
		}
	}

	return names
}
