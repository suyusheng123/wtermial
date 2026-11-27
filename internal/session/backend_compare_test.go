package session

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"testing"
	"time"

	"wterm/internal/pty"
)

var vtSeq = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>78DEHM]`)

// TestCompareBackends measures the Windows ConPTY against the bundled one.
// Run with WTERM_COMPARE=1 (it takes ~30s and only logs numbers, except
// that the bundled backend must not lose lines).
func TestCompareBackends(t *testing.T) {
	if os.Getenv("WTERM_COMPARE") == "" {
		t.Skip("set WTERM_COMPARE=1")
	}
	bundledDir, _ := filepath.Abs(filepath.Join("..", "..", "third_party", "conpty", "x64"))
	wd, _ := os.Getwd()
	flood := filepath.Join(wd, "..", "..", "build", "tools", "flood.exe")
	defer pty.UseSystem()

	for _, backend := range []string{"system", "bundled"} {
		if backend == "bundled" {
			if err := pty.UseBundled(bundledDir); err != nil {
				t.Fatalf("load bundled conpty: %v", err)
			}
		} else {
			pty.UseSystem()
		}

		// 1. Throughput.
		sink := &capSink{exit: make(chan uint32, 1)}
		s := start(t, sink, `"`+flood+`" -seconds 3`)
		sink.ack = func(n int) { s.Ack(int64(n)) }
		s.Attach()
		<-sink.exit
		sink.mu.Lock()
		mbps := float64(sink.data.Len()) / 1048576 / 3
		sink.mu.Unlock()

		// 2. Lines lost while scrolling fast.
		const N = 3000
		sink = &capSink{exit: make(chan uint32, 1)}
		s = start(t, sink, `"`+cmdExe()+`" /c for /L %i in (1,1,`+strconv.Itoa(N)+`) do @echo line-%i-end`)
		sink.ack = func(n int) { s.Ack(int64(n)) }
		s.Attach()
		<-sink.exit
		sink.mu.Lock()
		plain := vtSeq.ReplaceAllString(sink.data.String(), "")
		sink.mu.Unlock()
		seen := map[int]bool{}
		for _, m := range regexp.MustCompile(`line-(\d+)-end`).FindAllStringSubmatch(plain, -1) {
			n, _ := strconv.Atoi(m[1])
			seen[n] = true
		}
		missing := 0
		for i := 1; i <= N; i++ {
			if !seen[i] {
				missing++
			}
		}

		// 3. Marker delay for silent commands + 4. echo latency, in PowerShell.
		m, esink, _ := setup(t)
		ps, err := m.Create("c", "powershell", 120, 30, "")
		if err != nil {
			t.Fatal(err)
		}
		ps.Attach()
		waitFor(t, esink, ps.ID, "input", 30*time.Second)
		var delays []time.Duration
		for i := 0; i < 5; i++ {
			t0 := time.Now()
			ps.Write([]byte("Start-Sleep -Milliseconds 600\r"))
			var marker time.Duration
			for marker == 0 {
				ev := waitFor(t, esink, ps.ID, "running", 10*time.Second)
				if ev.Cmd != "" { // the shell's own marker, not the Enter shortcut
					marker = time.Since(t0)
				}
			}
			waitFor(t, esink, ps.ID, "input", 10*time.Second)
			delays = append(delays, marker)
		}
		sort.Slice(delays, func(i, j int) bool { return delays[i] < delays[j] })

		var echo []time.Duration
		for i := 0; i < 20; i++ {
			before := len(esink.output(ps.ID))
			t0 := time.Now()
			ps.Write([]byte("x"))
			for len(esink.output(ps.ID)) == before && time.Since(t0) < 2*time.Second {
				time.Sleep(100 * time.Microsecond)
			}
			echo = append(echo, time.Since(t0))
			ps.Write([]byte("\x7f"))
			time.Sleep(40 * time.Millisecond)
		}
		sort.Slice(echo, func(i, j int) bool { return echo[i] < echo[j] })
		m.Shutdown()

		t.Logf("%-8s throughput %.2f MB/s | lost lines %d/%d | 'running' marker delay p50 %v max %v | echo p50 %v p95 %v",
			backend, mbps, missing, N, delays[2].Round(time.Millisecond), delays[4].Round(time.Millisecond),
			echo[10].Round(10*time.Microsecond), echo[19].Round(10*time.Microsecond))
		if backend == "bundled" && missing > 0 {
			t.Errorf("bundled ConPTY lost %d lines", missing)
		}
	}
}
