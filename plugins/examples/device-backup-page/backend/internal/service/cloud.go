package service

import (
	"context"
	"errors"
	"io"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/store"
)

const cloudCheckTimeout = 20 * time.Second

// CloudSnapshot is the saved configuration and uploader state for the page.
type CloudSnapshot struct {
	Settings store.Cloud
	State    store.CloudState
	Upload   cloud.Status
}

// CloudStatus returns the saved destination and its durable and in-memory state.
func (s *Service) CloudStatus() CloudSnapshot {
	return CloudSnapshot{Settings: s.opt.Store.Cloud(), State: s.opt.Store.CloudState(), Upload: s.uploader.Status()}
}

// CloudSent returns only sent-copy marks for the copies response.
func (s *Service) CloudSent() []store.CloudSent {
	return s.opt.Store.CloudState().Sent
}

// SaveCloud validates, checks when requested, and saves the cloud destination.
func (s *Service) SaveCloud(ctx context.Context, input cloud.Input) (store.Cloud, string, error) {
	s.cloudMu.Lock()

	defer s.cloudMu.Unlock()

	next, problem := cloud.Validate(input, s.opt.Store.Cloud())

	if problem != nil {
		return store.Cloud{}, "", problem
	}

	warning := ""

	if !input.Force {
		remote, err := s.opt.NewCloudRemote(next)
		if err != nil {
			return store.Cloud{}, "", err
		}

		checkCtx, cancel := context.WithTimeout(ctx, cloudCheckTimeout)
		stop := context.AfterFunc(s.ctx, cancel)

		defer stop()

		defer cancel()

		warning, err = cloud.Check(checkCtx, remote, next.NoDelete, cloud.SettingsHost(next))

		if err != nil {
			return store.Cloud{}, "", err
		}
	}

	if err := s.uploader.Save(next); err != nil {
		return store.Cloud{}, "", err
	}

	return next, warning, nil
}

// SendNow asks the uploader to send the newest confirmed copy.
func (s *Service) SendNow() error {
	return s.uploader.SendNow()
}

// ForgetCloud erases the cloud settings and upload state.
func (s *Service) ForgetCloud() (store.Cloud, error) {
	s.cloudMu.Lock()

	defer s.cloudMu.Unlock()

	if err := s.uploader.Forget(); err != nil {
		return store.Cloud{}, err
	}

	return s.opt.Store.Cloud(), nil
}

func (s *Service) openCloudCopy(ctx context.Context, name string) (io.ReadSeekCloser, store.Copy, error) {
	file, entry, err := s.Download(ctx, name)

	switch {
	case errors.Is(err, ErrNoDisk):
		return nil, store.Copy{}, backup.ErrNoCopy
	case err != nil:
		return nil, store.Copy{}, err
	}

	return file, entry, nil
}

func (s *Service) newestCloudCopy(ctx context.Context) (store.Copy, bool, error) {
	dest, present, err := s.dest(ctx)

	switch {
	case errors.Is(err, ErrNoDisk):
		return store.Copy{}, false, nil
	case err != nil:
		return store.Copy{}, false, err
	case !present:
		return store.Copy{}, false, disk.ErrNotMounted
	}

	copies, err := s.library.Copies(ctx, dest)
	if err != nil {
		return store.Copy{}, false, err
	}

	for _, entry := range copies {
		if !entry.Unconfirmed {
			return entry, true, nil
		}
	}

	return store.Copy{}, false, nil
}
