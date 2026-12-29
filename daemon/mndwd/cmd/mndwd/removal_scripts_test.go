//go:build unix

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/state"
)

// cleanupDevice is a data directory with a state.json and one real script per plugin. Every script appends the
// plugin's name to a shared file, so a test reads the order and the number of runs from it.
type cleanupDevice struct {
	cfg     Config
	ran     string
	plugins map[string]*state.Plugin
}

type cleanupPlugin struct {
	name     string
	script   string
	approval state.Approval
	source   state.Source
	enabled  bool
	mark     string
	pending  bool
}

func newCleanupDevice(t *testing.T, plugins ...cleanupPlugin) *cleanupDevice {
	t.Helper()

	root := t.TempDir()
	cfg, _, err := parseFlags([]string{
		"--data-dir", filepath.Join(root, "data"),
		"--user-plugins-dir", filepath.Join(root, "data", "user-plugins"),
		"--plugin-runtime-root", filepath.Join(root, "runtime"),
	})
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}

	device := &cleanupDevice{cfg: cfg, ran: filepath.Join(root, "ran"), plugins: map[string]*state.Plugin{}}

	for _, plugin := range plugins {
		device.add(t, plugin)
	}

	device.save(t)

	return device
}

func (d *cleanupDevice) add(t *testing.T, plugin cleanupPlugin) {
	t.Helper()

	if plugin.approval == "" {
		plugin.approval = state.ApprovalApproved
	}

	if plugin.source == "" {
		plugin.source = state.SourceUpload
	}

	if plugin.script == "" {
		plugin.script = `printf '%s\n' "$MNDW_PLUGIN_ID" >> ` + d.ran
	}

	dir := filepath.Join(d.cfg.UserPluginsDir, plugin.name)

	if err := os.MkdirAll(filepath.Join(dir, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "backend", "remove.sh"), []byte("#!/bin/sh\n"+plugin.script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	d.plugins[plugin.name] = &state.Plugin{
		Name: plugin.name, Source: plugin.source, Approval: plugin.approval, Enabled: plugin.enabled, Version: "1.0.0",
		RemovalCleanup: plugin.mark, RemovalPending: plugin.pending,
		Manifest: json.RawMessage(`{"manifestVersion":1,"name":"` + plugin.name + `","version":"1.0.0","type":"widget","label":"` +
			plugin.name + `","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"exec","removeCommand":"backend/remove.sh"}}`),
	}
}

func (d *cleanupDevice) save(t *testing.T) {
	t.Helper()

	data, err := json.Marshal(state.State{Version: 1, Plugins: d.plugins, Audit: []state.AuditEntry{}})
	if err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(d.cfg.DataDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(d.cfg.StateFile(), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func (d *cleanupDevice) run(ctx context.Context, limits backend.RemoveCommandConfig) (stdout, stderr string, err error) {
	var out, errOut bytes.Buffer

	err = runRemovalScripts(ctx, d.cfg, limits, &out, &errOut)

	return out.String(), errOut.String(), err
}

func (d *cleanupDevice) list(t *testing.T) string {
	t.Helper()

	var out bytes.Buffer

	if err := printRemovalScripts(d.cfg, &out); err != nil {
		t.Fatalf("printRemovalScripts: %v", err)
	}

	return out.String()
}

func (d *cleanupDevice) ranNames(t *testing.T) string {
	t.Helper()

	data, err := os.ReadFile(d.ran)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}

	return strings.ReplaceAll(strings.TrimSpace(string(data)), "\n", " ")
}

func (d *cleanupDevice) mark(t *testing.T, name string) string {
	t.Helper()

	snapshot, err := state.ReadOnly(d.cfg.StateFile())
	if err != nil {
		t.Fatal(err)
	}

	return snapshot.Plugins[name].RemovalCleanup
}

var fastLimits = backend.RemoveCommandConfig{
	Timeout:         time.Second,
	KillGrace:       50 * time.Millisecond,
	ReapTimeout:     time.Second,
	OutputWaitDelay: 50 * time.Millisecond,
}

// Rule: only approved user plugins that declare a script and have no mark are listed and run, whether enabled or not,
// in name order; each result is one "<plugin> <status>" line.
func TestRemovalScriptsRunTheApprovedUserPluginsWithAScriptInOrder(t *testing.T) {
	device := newCleanupDevice(t,
		cleanupPlugin{name: "zeta", enabled: true},
		cleanupPlugin{name: "alpha"},
		cleanupPlugin{name: "pending", approval: state.ApprovalPending},
		cleanupPlugin{name: "builtin", source: state.SourceBuiltin},
		cleanupPlugin{name: "marked", mark: "done"},
	)

	device.plugins["no-script"] = &state.Plugin{
		Name: "no-script", Source: state.SourceUpload, Approval: state.ApprovalApproved,
		Manifest: json.RawMessage(serviceManifest("no-script")),
	}

	device.save(t)

	if got, want := device.list(t), "alpha\nzeta\n"; got != want {
		t.Fatalf("listed = %q, want %q", got, want)
	}

	stdout, _, err := device.run(context.Background(), fastLimits)
	if err != nil {
		t.Fatalf("runRemovalScripts: %v", err)
	}

	if want := "alpha done\nzeta done\n"; stdout != want {
		t.Fatalf("results = %q, want %q", stdout, want)
	}

	if got := device.ranNames(t); got != "alpha zeta" {
		t.Fatalf("scripts that ran = %q, want alpha then zeta only", got)
	}
}

// Rule: a plugin whose delete stopped before its script ran still has its files and no mark, so the cleanup runs it.
func TestRemovalScriptOfAPluginWhoseDeleteStoppedEarlyStillRuns(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha", pending: true})

	if got, want := device.list(t), "alpha\n"; got != want {
		t.Fatalf("listed = %q, want %q", got, want)
	}

	if stdout, _, err := device.run(context.Background(), fastLimits); err != nil || stdout != "alpha done\n" {
		t.Fatalf("run = %q, %v, want alpha done", stdout, err)
	}
}

// Rule: the script comes from the folder of the installed version that the record names.
func TestRemovalScriptComesFromTheInstalledVersionFolder(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha", script: `echo OTHER >> ` + t.TempDir() + `/never`})
	active := filepath.Join(device.cfg.UserPluginsDir, "alpha", "versions", "1.0.0")

	if err := os.MkdirAll(filepath.Join(active, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	script := "#!/bin/sh\nprintf 'active\\n' >> " + device.ran + "\n"

	if err := os.WriteFile(filepath.Join(active, "backend", "remove.sh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	device.plugins["alpha"].ActiveVersionDir = active

	device.save(t)

	if _, _, err := device.run(context.Background(), fastLimits); err != nil {
		t.Fatal(err)
	}

	if got := device.ranNames(t); got != "active" {
		t.Fatalf("script that ran = %q, want the one in the active version folder", got)
	}
}

// Rule: an earlier mark or result means the script does not run again; the mark of this run is on disk before the
// script starts; a plugin that failed, timed out or was started once is never listed again.
func TestRemovalScriptRunsOnceAndItsMarkIsOnDiskBeforeItStarts(t *testing.T) {
	probe := `while IFS= read -r line; do case "$line" in *'"removalCleanup": "started"'*) echo started-on-disk >> ` + "RAN" + `;; esac; done < STATE`
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"}, cleanupPlugin{name: "beta"}, cleanupPlugin{name: "gamma"})

	device.add(t, cleanupPlugin{name: "alpha", script: strings.NewReplacer("RAN", device.ran, "STATE", device.cfg.StateFile()).Replace(probe)})
	device.add(t, cleanupPlugin{name: "beta", script: "exit 3"})
	device.add(t, cleanupPlugin{name: "gamma", script: "/bin/sleep 30"})
	device.save(t)

	stdout, _, err := device.run(context.Background(), backend.RemoveCommandConfig{
		Timeout: 100 * time.Millisecond, KillGrace: 50 * time.Millisecond, ReapTimeout: time.Second, OutputWaitDelay: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}

	if want := "alpha done\nbeta failed\ngamma timeout\n"; stdout != want {
		t.Fatalf("results = %q, want %q", stdout, want)
	}

	if got := device.ranNames(t); got != "started-on-disk" {
		t.Fatalf("what the script saw in state.json = %q, want its own mark", got)
	}

	for name, want := range map[string]string{"alpha": "done", "beta": "failed", "gamma": "timeout"} {
		if got := device.mark(t, name); got != want {
			t.Fatalf("mark of %s = %q, want %q", name, got, want)
		}
	}

	if listed := device.list(t); listed != "" {
		t.Fatalf("listed after the run = %q, want nothing", listed)
	}

	stdout, _, err = device.run(context.Background(), fastLimits)
	if err != nil || stdout != "" || device.ranNames(t) != "started-on-disk" {
		t.Fatalf("second run: stdout %q, err %v, ran %q; want nothing to run", stdout, err, device.ranNames(t))
	}
}

// Rule: a plugin whose folder is gone is reported as failed and the run goes on.
func TestRemovalScriptOfAPluginWithoutItsFolderFailsAndTheRunGoesOn(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"}, cleanupPlugin{name: "beta"})

	if err := os.RemoveAll(filepath.Join(device.cfg.UserPluginsDir, "alpha")); err != nil {
		t.Fatal(err)
	}

	stdout, _, err := device.run(context.Background(), fastLimits)
	if err != nil || stdout != "alpha failed\nbeta done\n" {
		t.Fatalf("results = %q, err %v, want alpha failed then beta done", stdout, err)
	}
}

// Rule: an update that stopped halfway is repaired first, so the approved script runs and never the new file.
func TestRemovalScriptRepairsAnUnfinishedUpdateFirst(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"})
	active := filepath.Join(device.cfg.UserPluginsDir, "alpha")
	backup := filepath.Join(device.cfg.UserPluginsDir, "alpha.previous-1.0.0")

	if err := os.Rename(active, backup); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(active, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	newScript := "#!/bin/sh\nprintf 'new\\n' >> " + device.ran + "\n"

	if err := os.WriteFile(filepath.Join(active, "backend", "remove.sh"), []byte(newScript), 0o755); err != nil {
		t.Fatal(err)
	}

	device.plugins["alpha"].PendingUpdate = &state.PendingUpdate{
		Digest: strings.Repeat("a", 64), Version: "2.0.0", Manifest: device.plugins["alpha"].Manifest,
		Phase: state.PendingUpdatePhaseApplying,
	}

	device.save(t)

	stdout, _, err := device.run(context.Background(), fastLimits)
	if err != nil || stdout != "alpha done\n" {
		t.Fatalf("results = %q, err %v, want alpha done", stdout, err)
	}

	if got := device.ranNames(t); got != "alpha" {
		t.Fatalf("script that ran = %q, want the approved one (it prints the plugin name), not the new file", got)
	}
}

// Rule: no state file, a damaged one or one of a newer version means nothing runs and no file is created, moved or
// rewritten; a state without a script touches nothing either, not even the lock file.
func TestRemovalScriptsLeaveTheDataDirectoryAloneWhenThereIsNothingSafeToRun(t *testing.T) {
	t.Run("no state at all", func(t *testing.T) {
		device := newCleanupDevice(t)

		if err := os.RemoveAll(device.cfg.DataDir); err != nil {
			t.Fatal(err)
		}

		if stdout, _, err := device.run(context.Background(), fastLimits); err != nil || stdout != "" {
			t.Fatalf("run = %q, %v; want nothing", stdout, err)
		}

		if _, err := os.Stat(device.cfg.DataDir); !os.IsNotExist(err) {
			t.Fatalf("data directory after the run: %v, want it still missing", err)
		}
	})

	t.Run("no plugin with a script", func(t *testing.T) {
		device := newCleanupDevice(t, cleanupPlugin{name: "alpha", mark: "done"})

		if _, _, err := device.run(context.Background(), fastLimits); err != nil {
			t.Fatal(err)
		}

		entries, err := os.ReadDir(device.cfg.DataDir)
		if err != nil {
			t.Fatal(err)
		}

		for _, entry := range entries {
			if entry.Name() != "state.json" && entry.Name() != "user-plugins" {
				t.Fatalf("the run created %q", entry.Name())
			}
		}
	})

	for name, content := range map[string]string{
		"damaged": `{"version":1,"plugins":`,
		"newer":   `{"version":99,"plugins":{}}`,
	} {
		t.Run(name+" state", func(t *testing.T) {
			device := newCleanupDevice(t, cleanupPlugin{name: "alpha"})

			if err := os.WriteFile(device.cfg.StateFile(), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}

			_, _, err := device.run(context.Background(), fastLimits)
			if err == nil || device.ranNames(t) != "" {
				t.Fatalf("run err = %v, ran %q; want a refusal and no script", err, device.ranNames(t))
			}

			after, _ := os.ReadFile(device.cfg.StateFile())
			entries, _ := os.ReadDir(device.cfg.DataDir)

			if string(after) != content || len(entries) != 2 {
				t.Fatalf("state.json = %q, data dir has %d entries; want the file untouched and no backup or lock", after, len(entries))
			}
		})
	}
}

// Rule: the run holds the data directory lock, so a serving daemon or a second run makes it refuse with a plain
// message, runs no script and writes nothing; and a daemon refuses to start while a run holds it.
func TestRemovalScriptsNeedTheDataDirectoryToThemselves(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"})
	before, _ := os.ReadFile(device.cfg.StateFile())

	release, err := lockDataDir(device.cfg.DataDir, lockForRun)
	if err != nil {
		t.Fatal(err)
	}

	_, _, runErr := device.run(context.Background(), fastLimits)

	if runErr == nil || !strings.Contains(runErr.Error(), "another mndwd or mndw-cleanup is using the data directory") {
		t.Fatalf("run while the lock is held: %v, want the plain refusal", runErr)
	}

	// Without the lock the daemon would start and serve for ever, so the start gets a deadline.
	device.cfg.Listen = "127.0.0.1:0"
	started := make(chan error, 1)

	go func() { started <- run(device.cfg) }()

	select {
	case err := <-started:
		if err == nil || !strings.Contains(err.Error(), "open state: another mndwd or mndw-cleanup") {
			t.Fatalf("daemon start while the lock is held: %v, want the same refusal", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the daemon started although the data directory was locked")
	}

	after, _ := os.ReadFile(device.cfg.StateFile())

	if device.ranNames(t) != "" || !bytes.Equal(before, after) {
		t.Fatalf("a refused run changed something: ran %q", device.ranNames(t))
	}

	release()

	if stdout, _, err := device.run(context.Background(), fastLimits); err != nil || stdout != "alpha done\n" {
		t.Fatalf("run after the lock is released: %q, %v", stdout, err)
	}
}

// Rule: a script that is stopped (Ctrl+C, a closed terminal) is ended and counts as failed; the plugins not yet
// started keep no mark, so the next run does exactly those and never repeats the stopped one.
func TestRemovalScriptsStoppedByASignalLeaveTheRestForTheNextRun(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"}, cleanupPlugin{name: "beta"}, cleanupPlugin{name: "gamma"})
	startedFile := filepath.Join(t.TempDir(), "started")

	device.add(t, cleanupPlugin{name: "beta", script: "echo go > " + startedFile + "\n/bin/sleep 30"})
	device.save(t)

	ctx, cancel := context.WithCancel(context.Background())

	t.Cleanup(cancel)

	go func() {
		waitForFile(t, startedFile)
		cancel()
	}()

	stdout, _, err := device.run(ctx, backend.RemoveCommandConfig{
		Timeout: 20 * time.Second, KillGrace: 50 * time.Millisecond, ReapTimeout: time.Second, OutputWaitDelay: 50 * time.Millisecond,
	})
	if err == nil || !strings.Contains(err.Error(), "interrupted") {
		t.Fatalf("run error = %v, want interrupted", err)
	}

	if stdout != "alpha done\nbeta failed\n" || device.mark(t, "gamma") != "" {
		t.Fatalf("results = %q, mark of gamma = %q; want alpha done, beta failed and gamma untouched", stdout, device.mark(t, "gamma"))
	}

	stdout, _, err = device.run(context.Background(), fastLimits)
	if err != nil || stdout != "gamma done\n" || device.ranNames(t) != "alpha gamma" {
		t.Fatalf("second run: %q, %v, ran %q; want only gamma", stdout, err, device.ranNames(t))
	}
}

// mndwd's main, run in a child process by the test below. It is skipped in a normal run.
func TestRemovalScriptsMainHelper(t *testing.T) {
	arguments := os.Getenv("MNDWD_TEST_MAIN_ARGS")

	if arguments == "" {
		t.Skip("helper process of TestRemovalScriptsEndWhenTheTerminalInterrupts")
	}

	os.Args = append([]string{"mndwd"}, strings.Split(arguments, "\n")...)

	main()
}

// mainCommand is mndwd --run-removal-scripts for the device, started as a child process of the test binary.
func mainCommand(device *cleanupDevice, stdout, stderr io.Writer, extraArgs ...string) *exec.Cmd {
	args := append([]string{
		"--run-removal-scripts",
		"--data-dir", device.cfg.DataDir,
		"--user-plugins-dir", device.cfg.UserPluginsDir,
		"--plugin-runtime-root", device.cfg.PluginRuntimeRoot,
	}, extraArgs...)
	command := exec.Command(os.Args[0], "-test.run=^TestRemovalScriptsMainHelper$")

	command.Env = append(os.Environ(), "MNDWD_TEST_MAIN_ARGS="+strings.Join(args, "\n"))
	command.Stdout, command.Stderr = stdout, stderr

	return command
}

// serveCommand is the serving daemon for the device, started as a child process of the test binary.
func serveCommand(device *cleanupDevice, stderr io.Writer) *exec.Cmd {
	command := exec.Command(os.Args[0], "-test.run=^TestRemovalScriptsMainHelper$")

	command.Env = append(os.Environ(), "MNDWD_TEST_MAIN_ARGS="+strings.Join([]string{
		"--data-dir", device.cfg.DataDir,
		"--user-plugins-dir", device.cfg.UserPluginsDir,
		"--plugin-runtime-root", device.cfg.PluginRuntimeRoot,
		"--listen", "127.0.0.1:0",
		"--frontend-listen", "127.0.0.1",
	}, "\n"))
	command.Stderr = stderr

	return command
}

// Rule: Ctrl+C, a closed terminal or a kill reaches the command as SIGINT, SIGHUP or SIGTERM; the running script is ended, its plugin
// counts as failed, nothing else starts, and the command ends with status 130 and a plain message.
func TestRemovalScriptsEndWhenTheTerminalInterrupts(t *testing.T) {
	for _, signal := range []os.Signal{os.Interrupt, syscall.SIGHUP, syscall.SIGTERM} {
		t.Run(signal.String(), func(t *testing.T) {
			device := newCleanupDevice(t, cleanupPlugin{name: "alpha"}, cleanupPlugin{name: "beta"})
			startedFile := filepath.Join(t.TempDir(), "started")

			device.add(t, cleanupPlugin{name: "alpha", script: "echo go > " + startedFile + "\n/bin/sleep 30"})
			device.save(t)

			var stdout, stderr bytes.Buffer

			command := mainCommand(device, &stdout, &stderr)

			if err := command.Start(); err != nil {
				t.Fatal(err)
			}

			waitForFile(t, startedFile)

			if err := command.Process.Signal(signal); err != nil {
				t.Fatal(err)
			}

			var exit *exec.ExitError

			if err := command.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 130 {
				t.Fatalf("exit = %v, want status 130; stderr %q", err, stderr.String())
			}

			if stdout.String() != "alpha failed\n" || !strings.Contains(stderr.String(), "mndwd: interrupted: run mndw-cleanup again to run the remaining scripts") {
				t.Fatalf("stdout %q, stderr %q; want alpha failed and the interruption", stdout.String(), stderr.String())
			}

			if device.mark(t, "alpha") != "failed" || device.mark(t, "beta") != "" {
				t.Fatalf("marks: alpha %q, beta %q", device.mark(t, "alpha"), device.mark(t, "beta"))
			}
		})
	}
}

func waitForFile(t *testing.T, path string) {
	t.Helper()

	deadline := time.Now().Add(10 * time.Second)

	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("%s did not appear", path)
}

// Rule: the flags are plain switches next to --print-plugin-packages.
func TestRemovalScriptFlagsAreSwitches(t *testing.T) {
	cfg, _, err := parseFlags([]string{"--data-dir", t.TempDir(), "--run-removal-scripts"})
	if err != nil || !cfg.RunRemovalScripts || cfg.PrintRemovalScripts {
		t.Fatalf("--run-removal-scripts: %+v, %v", cfg, err)
	}

	cfg, _, err = parseFlags([]string{"--data-dir", t.TempDir(), "--print-removal-scripts"})
	if err != nil || !cfg.PrintRemovalScripts || cfg.RunRemovalScripts {
		t.Fatalf("--print-removal-scripts: %+v, %v", cfg, err)
	}

	t.Setenv("MNDW_RUN_REMOVAL_SCRIPTS", "1")

	if cfg, _, err = parseFlags([]string{"--data-dir", t.TempDir()}); err != nil || cfg.RunRemovalScripts {
		t.Fatalf("a variable turned on --run-removal-scripts: %+v, %v", cfg, err)
	}
}

// Rule: a script gets the same folders as a delete gives it: the plugin's own folder, its data below plugin-data and
// its runtime folder below the runtime root.
func TestRemovalScriptGetsTheFoldersOfADelete(t *testing.T) {
	device := newCleanupDevice(t)
	seen := filepath.Join(t.TempDir(), "seen")

	device.add(t, cleanupPlugin{name: "alpha", script: `printf '%s\n' "$MNDW_PLUGIN_DIR" "$MNDW_PLUGIN_DATA_DIR" "$MNDW_PLUGIN_RUNTIME_DIR" > ` + seen})
	device.save(t)

	if _, _, err := device.run(context.Background(), fastLimits); err != nil {
		t.Fatal(err)
	}

	got, err := os.ReadFile(seen)
	if err != nil {
		t.Fatal(err)
	}

	want := strings.Join([]string{
		filepath.Join(device.cfg.UserPluginsDir, "alpha"),
		filepath.Join(device.cfg.DataDir, "plugin-data", "alpha"),
		filepath.Join(device.cfg.PluginRuntimeRoot, "alpha"),
	}, "\n") + "\n"

	if string(got) != want {
		t.Fatalf("the script saw\n%swant\n%s", got, want)
	}
}

// Rule: the run logs like a delete, into --log-file.
func TestRemovalScriptsLogToTheLogFile(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"})
	device.cfg.LogFile = filepath.Join(t.TempDir(), "mndwd.log")

	var stdout, stderr bytes.Buffer

	command := mainCommand(device, &stdout, &stderr, "--log-file", device.cfg.LogFile)

	if err := command.Run(); err != nil {
		t.Fatalf("run: %v, stderr %q", err, stderr.String())
	}

	log, err := os.ReadFile(device.cfg.LogFile)
	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(log), "plugin removal script finished") || !strings.Contains(string(log), "plugin=alpha") {
		t.Fatalf("log file = %q, want the line of the finished script", log)
	}
}

// Rule: the serving daemon holds the lock for its whole life and names itself in the lock file: a run is refused
// while it serves, and is let in once it has ended.
func TestRemovalScriptsAreRefusedWhileTheDaemonServes(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"})
	var stderr bytes.Buffer

	command := serveCommand(device, &stderr)

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = command.Process.Kill() })

	lockFile := filepath.Join(device.cfg.DataDir, "mndwd.lock")
	deadline := time.Now().Add(10 * time.Second)

	for {
		if got, _ := os.ReadFile(lockFile); strings.TrimSpace(string(got)) == strconv.Itoa(command.Process.Pid) {
			break
		}

		if time.Now().After(deadline) {
			t.Fatalf("the lock file never named the daemon (pid %d); stderr %q", command.Process.Pid, stderr.String())
		}

		time.Sleep(10 * time.Millisecond)
	}

	if _, _, err := device.run(context.Background(), fastLimits); !errors.Is(err, errDataDirBusy) {
		t.Fatalf("run while the daemon serves: %v, want the data directory to be busy", err)
	}

	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}

	_ = command.Wait()

	if stdout, _, err := device.run(context.Background(), fastLimits); err != nil || stdout != "alpha done\n" {
		t.Fatalf("run after the daemon ended: %q, %v", stdout, err)
	}
}

// Rule: the run holds the lock for as long as a script runs, not only while it starts.
func TestRemovalScriptsHoldTheLockWhileAScriptRuns(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"})
	flags := t.TempDir()
	started, finish := filepath.Join(flags, "started"), filepath.Join(flags, "finish")

	device.add(t, cleanupPlugin{name: "alpha", script: "echo go > " + started + "\nwhile [ ! -e " + finish + " ]; do /bin/sleep 0.02; done"})
	device.save(t)

	done := make(chan error, 1)

	go func() {
		_, _, err := device.run(context.Background(), backend.RemoveCommandConfig{
			Timeout: 20 * time.Second, KillGrace: 50 * time.Millisecond, ReapTimeout: time.Second, OutputWaitDelay: 50 * time.Millisecond,
		})
		done <- err
	}()

	waitForFile(t, started)

	_, err := lockDataDir(device.cfg.DataDir, lockForRun)

	if !errors.Is(err, errDataDirBusy) {
		t.Fatalf("lock while a script runs: %v, want the data directory to be busy", err)
	}

	if err := os.WriteFile(finish, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := <-done; err != nil {
		t.Fatal(err)
	}

	release, err := lockDataDir(device.cfg.DataDir, lockForRun)
	if err != nil {
		t.Fatalf("lock after the run: %v, want it free", err)
	}

	release()
}

// Rule: a run that has no script to run still refuses while the data directory is in use, so that mndw-cleanup never
// removes the data under a daemon or another cleanup; and with no lock file it creates none.
func TestRemovalScriptsWithNothingToRunStillNoticeABusyDataDirectory(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha", mark: "done"})

	if _, _, err := device.run(context.Background(), fastLimits); err != nil {
		t.Fatalf("run with nothing to run and no lock file: %v", err)
	}

	if _, err := os.Stat(filepath.Join(device.cfg.DataDir, "mndwd.lock")); !os.IsNotExist(err) {
		t.Fatalf("a run with nothing to run created the lock file: %v", err)
	}

	release, err := lockDataDir(device.cfg.DataDir, lockForRun)
	if err != nil {
		t.Fatal(err)
	}

	defer release()

	_, _, err = device.run(context.Background(), fastLimits)

	if !errors.Is(err, errDataDirBusy) {
		t.Fatalf("run with nothing to run while the directory is in use: %v, want it busy", err)
	}
}

// Rule: when the data directory is in use, the command ends with status 3 and no output, runs nothing, and does so
// with or without a script to run.
func TestRemovalScriptsEndWithStatus3WhileTheDataDirectoryIsInUse(t *testing.T) {
	for name, plugin := range map[string]cleanupPlugin{
		"a script to run": {name: "alpha"},
		"nothing to run":  {name: "alpha", mark: "done"},
	} {
		t.Run(name, func(t *testing.T) {
			device := newCleanupDevice(t, plugin)

			release, err := lockDataDir(device.cfg.DataDir, lockForRun)
			if err != nil {
				t.Fatal(err)
			}

			defer release()

			var stdout, stderr bytes.Buffer

			var exit *exec.ExitError

			if err := mainCommand(device, &stdout, &stderr).Run(); !errors.As(err, &exit) || exit.ExitCode() != exitDataDirBusy {
				t.Fatalf("exit = %v, want status %d", err, exitDataDirBusy)
			}

			if stdout.Len() != 0 || stderr.Len() != 0 || device.ranNames(t) != "" {
				t.Fatalf("stdout %q, stderr %q, ran %q; want no output and no script", stdout.String(), stderr.String(), device.ranNames(t))
			}
		})
	}
}

// writeNotifier tells the test about every write, so it can act when a line appears.
type writeNotifier struct {
	mu    sync.Mutex
	lines chan string
}

func (w *writeNotifier) Write(p []byte) (int, error) {
	w.mu.Lock()

	defer w.mu.Unlock()

	w.lines <- string(p)

	return len(p), nil
}

// Rule: each result is written when its script ends, not after the last one: the second script waits for a file that
// the test creates only after it has seen the first result.
func TestRemovalScriptResultsAreWrittenAsEachScriptEnds(t *testing.T) {
	device := newCleanupDevice(t, cleanupPlugin{name: "alpha"}, cleanupPlugin{name: "beta"})
	release := filepath.Join(t.TempDir(), "release")

	device.add(t, cleanupPlugin{name: "beta", script: "while [ ! -e " + release + " ]; do /bin/sleep 0.02; done"})
	device.save(t)

	notifier := &writeNotifier{lines: make(chan string, 8)}
	done := make(chan error, 1)

	go func() {
		done <- runRemovalScripts(context.Background(), device.cfg, backend.RemoveCommandConfig{
			Timeout: 20 * time.Second, KillGrace: 50 * time.Millisecond, ReapTimeout: time.Second, OutputWaitDelay: 50 * time.Millisecond,
		}, notifier, io.Discard)
	}()

	select {
	case line := <-notifier.lines:
		if line != "alpha done\n" {
			t.Fatalf("first line = %q, want alpha done", line)
		}
	case <-time.After(5 * time.Second):
		_ = os.WriteFile(release, nil, 0o600)

		t.Fatal("no result was written while the second script was still running")
	}

	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := <-done; err != nil {
		t.Fatal(err)
	}

	if line := <-notifier.lines; line != "beta done\n" {
		t.Fatalf("second line = %q, want beta done", line)
	}
}
