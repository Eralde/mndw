// Package disk finds the external disks the router offers, where each is
// mounted for local file work, and whether it is fit to hold backups.
package disk

import (
	"context"
	"errors"
	"path/filepath"
	"strings"

	"device-backup-page/internal/router"
)

// MountRoot is where the router mounts its external disks.
const MountRoot = "/tmp/mnt"

// Errors Resolve gives for a disk that cannot be used now.
var (
	// ErrNotFound: the router lists no external partition with that UUID.
	ErrNotFound = errors.New("disk: not found")

	// ErrNotMounted: the partition exists but no mount for it was found.
	ErrNotMounted = errors.New("disk: not mounted")

	// ErrUnsupportedFS: the mount sits on flash, memory or another file system
	// that is not for backups.
	ErrUnsupportedFS = errors.New("disk: file system not supported")
)

// Problems a listed disk can carry.
const (
	ProblemNotMounted = "not-mounted"
	ProblemFileSystem = "unsupported-filesystem"
)

// Magic numbers of file systems that never hold backups: flash (ubifs, jffs2),
// read-only images (squashfs) and memory (tmpfs, ramfs, overlay). The mount
// root is on none of them for a real disk.
var refusedTypes = map[int64]bool{
	0x24051905: true, // ubifs
	0x72b6:     true, // jffs2
	0x73717368: true, // squashfs
	0x01021994: true, // tmpfs
	0x858458f6: true, // ramfs
	0x794c7630: true, // overlayfs
}

// Stat is what the kernel says about a mounted file system.
type Stat struct {
	Type       int64
	TotalBytes uint64
	FreeBytes  uint64
}

// Disk is an external partition and where it is mounted.
type Disk struct {
	UUID         string
	Label        string
	Manufacturer string
	Product      string
	FSType       string
	Mount        string
	// Dev is the mount's device number, `major:minor`: the folder package
	// checks the directory it opens is on this file system.
	Dev        string
	TotalBytes uint64
	FreeBytes  uint64
	// Usable is false when Problem says why.
	Usable  bool
	Problem string
	// Entware: /opt lives on this disk.
	Entware bool
}

// Media lists the router's external partitions.
type Media interface {
	Media(ctx context.Context) ([]router.Partition, error)
}

// Env is what the package reads from the machine, replaceable in tests.
type Env struct {
	// Mountinfo returns /proc/self/mountinfo.
	Mountinfo func() ([]byte, error)
	// Stat asks about the file system that holds a path.
	Stat func(path string) (Stat, error)
	// Opt returns /opt with symlinks resolved, empty when there is none.
	Opt func() string
	// MountRoot defaults to MountRoot.
	MountRoot string
}

// Service lists and resolves disks.
type Service struct {
	media Media
	env   Env
}

// New returns a Service.
func New(media Media, env Env) *Service {
	if env.MountRoot == "" {
		env.MountRoot = MountRoot
	}

	return &Service{media: media, env: env}
}

// List returns every external partition with a UUID, each with its mount and
// problem. A disk with a problem is listed so the page can say why it is not
// offered.
func (s *Service) List(ctx context.Context) ([]Disk, error) {
	partitions, err := s.media.Media(ctx)
	if err != nil {
		return nil, err
	}

	mounts, err := s.mounts()
	if err != nil {
		return nil, err
	}

	disks := make([]Disk, 0, len(partitions))

	for _, partition := range partitions {
		if partition.UUID == "" || !router.ValidUUID(partition.UUID) {
			continue
		}

		disks = append(disks, s.describe(partition, partitions, mounts))
	}

	return disks, nil
}

// Resolve finds the disk with the UUID and checks it can hold backups now.
func (s *Service) Resolve(ctx context.Context, uuid string) (Disk, error) {
	disks, err := s.List(ctx)
	if err != nil {
		return Disk{}, err
	}

	for _, disk := range disks {
		if disk.UUID != uuid {
			continue
		}

		switch disk.Problem {
		case ProblemNotMounted:
			return disk, ErrNotMounted
		case ProblemFileSystem:
			return disk, ErrUnsupportedFS
		}

		return disk, nil
	}

	return Disk{}, ErrNotFound
}

func (s *Service) mounts() ([]Mount, error) {
	data, err := s.env.Mountinfo()
	if err != nil {
		return nil, err
	}

	var mounts []Mount

	for _, mount := range ParseMountinfo(data) {
		if strings.HasPrefix(mount.Point, s.env.MountRoot+"/") {
			mounts = append(mounts, mount)
		}
	}

	return mounts, nil
}

func (s *Service) describe(partition router.Partition, all []router.Partition, mounts []Mount) Disk {
	disk := Disk{
		UUID: partition.UUID, Label: partition.Label, Manufacturer: partition.Manufacturer,
		Product: partition.Product, FSType: partition.FSType, TotalBytes: uint64(max(partition.TotalBytes, 0)),
	}

	mount, found := s.mountOf(partition, all, mounts)

	if !partition.Mounted || !found {
		disk.Problem = ProblemNotMounted

		return disk
	}

	disk.Mount, disk.Dev = mount.Point, mount.Dev

	stat, err := s.env.Stat(mount.Point)

	if err != nil {
		disk.Problem = ProblemNotMounted

		return disk
	}

	if refusedTypes[stat.Type] {
		disk.Problem = ProblemFileSystem

		return disk
	}

	disk.Usable = true
	disk.TotalBytes, disk.FreeBytes = stat.TotalBytes, stat.FreeBytes
	disk.Entware = holds(mount.Point, s.env.Opt())

	return disk
}

// mountOf matches the partition to a mount under the mount root: by its block
// device when the answer names it, else by the mount point being its UUID (the
// router's mount for a disk without a label) or its label when no other
// partition has the same label.
func (s *Service) mountOf(partition router.Partition, all []router.Partition, mounts []Mount) (Mount, bool) {
	if partition.Name != "" {
		for _, mount := range mounts {
			if mount.Source == "/dev/"+partition.Name {
				return mount, true
			}
		}
	}

	for _, mount := range mounts {
		if filepath.Base(mount.Point) == partition.UUID {
			return mount, true
		}
	}

	if partition.Label == "" || labelCount(all, partition.Label) != 1 {
		return Mount{}, false
	}

	for _, mount := range mounts {
		if filepath.Base(mount.Point) == partition.Label {
			return mount, true
		}
	}

	return Mount{}, false
}

func labelCount(partitions []router.Partition, label string) int {
	count := 0

	for _, partition := range partitions {
		if partition.Label == label {
			count++
		}
	}

	return count
}

// holds tells whether path (already without symlinks) is on the mount.
func holds(mountPoint, path string) bool {
	return path != "" && (path == mountPoint || strings.HasPrefix(path, mountPoint+"/"))
}
