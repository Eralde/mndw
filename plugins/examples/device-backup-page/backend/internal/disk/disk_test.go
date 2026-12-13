package disk

import (
	"context"
	"errors"
	"os"
	"testing"

	"device-backup-page/internal/router"
)

type fakeMedia []router.Partition

func (f fakeMedia) Media(context.Context) ([]router.Partition, error) {
	return f, nil
}

const (
	uuidOne = "d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0"
	ext4    = 0xef53
)

func environment(t *testing.T, opt string, stats map[string]Stat) Env {
	t.Helper()

	data, err := os.ReadFile("testdata/mountinfo.txt")
	if err != nil {
		t.Fatal(err)
	}

	return Env{
		Mountinfo: func() ([]byte, error) { return data, nil },
		Stat: func(path string) (Stat, error) {
			if stat, ok := stats[path]; ok {
				return stat, nil
			}

			return Stat{Type: ext4, TotalBytes: 100, FreeBytes: 40}, nil
		},
		Opt: func() string { return opt },
	}
}

func mounted(partition router.Partition) router.Partition {
	partition.Mounted = true

	return partition
}

func TestParseMountinfo(t *testing.T) {
	data, err := os.ReadFile("testdata/mountinfo.txt")
	if err != nil {
		t.Fatal(err)
	}

	mounts := ParseMountinfo(data)

	if len(mounts) != 5 {
		t.Fatalf("got %d mounts, want 5 (the broken line is skipped): %+v", len(mounts), mounts)
	}

	if want := (Mount{Dev: "8:33", Point: "/tmp/mnt/my disk", FSType: "ext4", Source: "/dev/sdc1"}); mounts[3] != want {
		t.Fatalf("got %+v, want %+v (octal escapes undone)", mounts[3], want)
	}

	if want := (Mount{Dev: "8:0", Point: "/tmp/mnt/" + uuidOne, FSType: "ext4", Source: "/dev/sda"}); mounts[1] != want {
		t.Fatalf("got %+v, want %+v (an optional tag before the dash)", mounts[1], want)
	}
}

func TestListFindsTheMountOfEachPartition(t *testing.T) {
	tests := []struct {
		name      string
		partition router.Partition
		all       []router.Partition
		mount     string
		problem   string
	}{
		{"a disk without a label is mounted at its UUID", mounted(router.Partition{UUID: uuidOne}), nil,
			"/tmp/mnt/" + uuidOne, ""},
		{"a block name beats the mount point", mounted(router.Partition{UUID: "u2", Name: "sdb1"}), nil,
			"/tmp/mnt/BACKUPS", ""},
		{"a label that no other partition has", mounted(router.Partition{UUID: "u3", Label: "BACKUPS"}), nil,
			"/tmp/mnt/BACKUPS", ""},
		{"the same label on two partitions is no match", mounted(router.Partition{UUID: "u3", Label: "BACKUPS"}),
			[]router.Partition{{UUID: "u4", Label: "BACKUPS"}}, "", ProblemNotMounted},
		{"the router says it is not mounted", router.Partition{UUID: uuidOne}, nil, "", ProblemNotMounted},
		{"no mount under the root", mounted(router.Partition{UUID: "u5"}), nil, "", ProblemNotMounted},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			all := append([]router.Partition{test.partition}, test.all...)
			disks, err := New(fakeMedia(all), environment(t, "", nil)).List(context.Background())

			if err != nil {
				t.Fatal(err)
			}

			if disks[0].Mount != test.mount || disks[0].Problem != test.problem || disks[0].Usable != (test.problem == "") {
				t.Fatalf("got %+v", disks[0])
			}
		})
	}
}

func TestListLeavesOutWhatCannotBeNamedInTheCommand(t *testing.T) {
	media := fakeMedia{{UUID: ""}, {UUID: "a:b"}, mounted(router.Partition{UUID: uuidOne})}

	disks, err := New(media, environment(t, "", nil)).List(context.Background())

	if err != nil || len(disks) != 1 || disks[0].UUID != uuidOne {
		t.Fatalf("got %+v, %v", disks, err)
	}
}

func TestResolve(t *testing.T) {
	media := fakeMedia{
		mounted(router.Partition{UUID: uuidOne, FSType: "ext4"}),
		router.Partition{UUID: "u-off"},
		mounted(router.Partition{UUID: "u-ram", Name: "ram"}),
	}
	stats := map[string]Stat{"/tmp/mnt/" + uuidOne: {Type: ext4, TotalBytes: 1000, FreeBytes: 600}}

	service := New(media, environment(t, "/tmp/mnt/"+uuidOne+"/entware", stats))
	ctx := context.Background()

	found, err := service.Resolve(ctx, uuidOne)
	if err != nil || found.Mount != "/tmp/mnt/"+uuidOne || found.Dev != "8:0" || found.FreeBytes != 600 || found.TotalBytes != 1000 {
		t.Fatalf("got %+v, %v", found, err)
	}

	if !found.Entware {
		t.Fatal("/opt lives on this disk, the disk must say so")
	}

	for uuid, want := range map[string]error{"missing": ErrNotFound, "u-off": ErrNotMounted} {
		if _, err := service.Resolve(ctx, uuid); !errors.Is(err, want) {
			t.Fatalf("%s: got %v, want %v", uuid, err, want)
		}
	}
}

func TestResolveRefusesFlashAndMemoryFileSystems(t *testing.T) {
	for name, fsType := range map[string]int64{
		"ubifs": 0x24051905, "jffs2": 0x72b6, "squashfs": 0x73717368, "tmpfs": 0x01021994, "ramfs": 0x858458f6,
		"overlay": 0x794c7630,
	} {
		t.Run(name, func(t *testing.T) {
			media := fakeMedia{mounted(router.Partition{UUID: uuidOne})}
			stats := map[string]Stat{"/tmp/mnt/" + uuidOne: {Type: fsType}}

			if _, err := New(media, environment(t, "", stats)).Resolve(context.Background(), uuidOne); !errors.Is(err, ErrUnsupportedFS) {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestEntwareIsOnlyOnTheDiskThatHoldsOpt(t *testing.T) {
	media := fakeMedia{mounted(router.Partition{UUID: uuidOne})}

	for opt, want := range map[string]bool{
		"": false, "/opt": false, "/tmp/mnt/" + uuidOne: true, "/tmp/mnt/" + uuidOne + "x/opt": false,
	} {
		disks, err := New(media, environment(t, opt, nil)).List(context.Background())

		if err != nil || disks[0].Entware != want {
			t.Fatalf("/opt at %q: got %v, %v, want %v", opt, disks[0].Entware, err, want)
		}
	}
}
