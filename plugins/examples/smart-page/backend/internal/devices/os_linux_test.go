//go:build linux

package devices

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func nvmeControllerFixture(t *testing.T) (linuxOS, string) {
	t.Helper()

	// Use an available character node and describe it as an NVMe controller in the isolated sysfs fixture.
	info, err := os.Stat("/dev/null")
	if err != nil {
		t.Fatal(err)
	}

	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatal("/dev/null stat has no Linux device number")
	}

	major, minor := linuxMajorMinor(uint64(stat.Rdev))
	majorMinor := fmt.Sprintf("%d:%d", major, minor)
	sysRoot := t.TempDir()
	controllerPath := filepath.Join(sysRoot, "devices", "platform", "0002:01:00.0", "nvme", "nvme0")
	if err := os.MkdirAll(controllerPath, 0o755); err != nil {
		t.Fatal(err)
	}

	for name, value := range map[string]string{
		"model":        "CT500P3SSD8\n",
		"serial":       "SYNTHETIC-NVME-001\n",
		"firmware_rev": "P9CR30A\n",
	} {
		if err := os.WriteFile(filepath.Join(controllerPath, name), []byte(value), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	for _, link := range []string{
		filepath.Join(sysRoot, "dev", "char", majorMinor),
		filepath.Join(sysRoot, "class", "nvme", "nvme0"),
	} {
		if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.Symlink(controllerPath, link); err != nil {
			t.Fatal(err)
		}
	}

	return linuxOS{devRoot: "/dev", sysRoot: sysRoot}, controllerPath
}

func TestLinuxOSInspectsNVMeCharacterDeviceFromSysfs(t *testing.T) {
	operatingSystem, _ := nvmeControllerFixture(t)
	first, err := operatingSystem.Inspect("/dev/null")
	if err != nil {
		t.Fatalf("Inspect() character NVMe controller: %v", err)
	}

	second, err := operatingSystem.Inspect("/dev/null")
	if err != nil {
		t.Fatalf("Inspect() same controller again: %v", err)
	}

	if first.Path != "/dev/null" || first.Token == "" || first.Token != second.Token || first.USBBridge != "" {
		t.Fatalf("controller bindings = %+v and %+v, want stable non-USB binding", first, second)
	}
}

func TestLinuxOSBindingTokenUsesNVMeControllerSerial(t *testing.T) {
	operatingSystem, controllerPath := nvmeControllerFixture(t)
	first, err := operatingSystem.Inspect("/dev/null")
	if err != nil {
		t.Fatalf("Inspect() character NVMe controller: %v", err)
	}

	if err := os.WriteFile(filepath.Join(controllerPath, "serial"), []byte("SYNTHETIC-NVME-REPLACEMENT\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	replacement, err := operatingSystem.Inspect("/dev/null")
	if err != nil || replacement.Token == first.Token {
		t.Fatalf("replacement controller binding = %+v, %v; want changed token", replacement, err)
	}
}

func TestNVMeScanEntryKeepsDeviceIDAcrossRescans(t *testing.T) {
	operatingSystem, _ := nvmeControllerFixture(t)
	binding, err := operatingSystem.Inspect("/dev/null")
	if err != nil {
		t.Fatalf("Inspect() character NVMe controller: %v", err)
	}

	scan, err := os.ReadFile(filepath.Join("..", "..", "testdata", "scan-nvme.json"))
	if err != nil {
		t.Fatal(err)
	}

	// The local host has no /dev/nvme0; carry the inspected controller token onto the captured scan path.
	fixtureOS := &fakeOS{bindings: map[string]Binding{
		"/dev/nvme0": {Path: "/dev/nvme0", Token: binding.Token},
	}}
	registry := NewRegistry(fixtureOS, func() string { return "nvme-device" })

	if err := registry.Discover(scan, []byte(`{}`)); err != nil {
		t.Fatalf("Discover() NVMe scan: %v", err)
	}

	device := registry.Devices()[0]
	target, err := registry.Target(string(device.DeviceID))
	if err != nil || target.Path != "/dev/nvme0" || target.Type != "nvme" {
		t.Fatalf("NVMe target = %+v, %v; want /dev/nvme0 nvme", target, err)
	}

	if err := registry.Discover(scan, []byte(`{}`)); err != nil {
		t.Fatalf("Discover() same NVMe scan again: %v", err)
	}

	if got := registry.Devices()[0].DeviceID; got != device.DeviceID {
		t.Fatalf("stable NVMe device ID = %q, want %q", got, device.DeviceID)
	}
}
