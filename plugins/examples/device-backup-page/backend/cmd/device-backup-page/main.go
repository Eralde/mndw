// Command device-backup-page is the backup plugin's backend. It has the router
// write its full backup to a USB disk by `copy` over the plugin's RCI session
// socket, on a schedule or on request, and serves the page's routes on the
// socket mndwd gives it.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/httpapi"
	"device-backup-page/internal/router"
	"device-backup-page/internal/s3"
	"device-backup-page/internal/service"
	"device-backup-page/internal/store"
	"device-backup-page/internal/webdav"
	"mndw.local/httpsocket"
)

const (
	// readTimeout bounds a read from the router.
	readTimeout = 5 * time.Second

	// copyTimeout is mndwd's 60 s limit for one RCI request plus a margin, so the
	// plugin sees mndwd's answer and not its own cut.
	copyTimeout = 65 * time.Second
	stopBudget  = 5 * time.Second

	protocolVersion = 1
	cloudRootsPath  = "/opt/etc/ssl/certs/ca-certificates.crt"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)

	defer stop()

	if err := run(ctx); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	socketPath := os.Getenv("MNDW_BACKEND_SOCKET")
	rciSocket := os.Getenv("MNDW_RCI_SESSION_SOCKET")
	pluginID := os.Getenv("MNDW_PLUGIN_ID")
	dataDir := os.Getenv("MNDW_PLUGIN_DATA_DIR")

	switch {
	case socketPath == "":
		return errors.New("MNDW_BACKEND_SOCKET is required")
	case rciSocket == "":
		return errors.New("MNDW_RCI_SESSION_SOCKET is required: grant write access to the router session and enable it")
	case dataDir == "":
		return errors.New("MNDW_PLUGIN_DATA_DIR is required")
	}

	storage, err := store.Open(dataDir)
	if err != nil {
		return err
	}

	dial := func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{Timeout: readTimeout}).DialContext(ctx, "unix", rciSocket)
	}
	short := router.NewClient(dial, pluginID, readTimeout)
	long := router.NewClient(dial, pluginID, copyTimeout)

	defer short.Close()

	defer long.Close()

	rt := router.New(short, long)
	disks := disk.New(rt, disk.Env{
		Mountinfo: func() ([]byte, error) { return os.ReadFile("/proc/self/mountinfo") },
		Stat:      disk.StatFS,
		Opt:       optPath,
	})
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	slog.SetDefault(logger)

	serviceCtx, cancelService := context.WithCancel(ctx)

	defer cancelService()

	svc := service.New(serviceCtx, service.Options{
		Router: rt, Disks: disks, Store: storage, Log: logger, NewCloudRemote: newCloudRemote,
	})

	svc.Start()

	serveErr := httpsocket.Serve(ctx, socketPath, httpapi.New(svc, pluginID, protocolVersion))

	cancelService()

	finished := make(chan struct{})

	go func() {
		svc.Wait()
		close(finished)
	}()

	select {
	case <-finished:
	case <-time.After(stopBudget):
	}

	return serveErr
}

func newCloudRemote(settings store.Cloud) (cloud.Remote, error) {
	options := cloudnet.Options{RootsPath: cloudRootsPath}

	switch settings.Kind {
	case "webdav":
		if settings.WebDAV == nil {
			return nil, &cloud.Error{Code: cloud.CodeBadCloudURL}
		}

		return webdav.New(webdav.Options{
			BaseURL: settings.WebDAV.URL, Folder: settings.Folder, User: settings.WebDAV.User,
			Password: settings.WebDAV.Password, Cloud: options,
		})
	case "s3":
		if settings.S3 == nil {
			return nil, &cloud.Error{Code: cloud.CodeBadCloudURL}
		}

		return s3.New(s3.Options{Settings: *settings.S3, Folder: settings.Folder, Cloud: options})
	default:
		return nil, &cloud.Error{Code: cloud.CodeBadCloudKind}
	}
}

// optPath is /opt with symlinks resolved: Entware lives there, and a disk that
// holds it gets a warning.
func optPath() string {
	resolved, err := filepath.EvalSymlinks("/opt")
	if err != nil {
		return ""
	}

	return resolved
}
