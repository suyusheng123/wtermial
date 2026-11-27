// Package history stores executed commands in SQLite with an FTS5 index.
// Writes go through a single background goroutine so callers (the pty read
// path) never block on disk I/O.
package history

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// Entry is one executed command.
type Entry struct {
	ID        int64  `json:"id"`
	Command   string `json:"command"`
	Cwd       string `json:"cwd"`
	Shell     string `json:"shell"`
	ExitCode  *int   `json:"exitCode"`  // nil when the shell cannot report it (cmd)
	StartedAt int64  `json:"startedAt"` // unix ms
	Duration  int64  `json:"durationMs"`
	Session   uint32 `json:"session"`
}

// Store is a command history database.
type Store struct {
	db   *sql.DB
	in   chan Entry
	done chan struct{}
	once sync.Once
}

const schema = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS commands (
	id         INTEGER PRIMARY KEY,
	command    TEXT NOT NULL,
	cwd        TEXT NOT NULL DEFAULT '',
	shell      TEXT NOT NULL DEFAULT '',
	exit_code  INTEGER,
	started_at INTEGER NOT NULL,
	duration   INTEGER NOT NULL DEFAULT 0,
	session    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS commands_started ON commands(started_at);
CREATE INDEX IF NOT EXISTS commands_command ON commands(command);
CREATE VIRTUAL TABLE IF NOT EXISTS commands_fts USING fts5(
	command, content='commands', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS commands_ai AFTER INSERT ON commands BEGIN
	INSERT INTO commands_fts(rowid, command) VALUES (new.id, new.command);
END;
CREATE TRIGGER IF NOT EXISTS commands_ad AFTER DELETE ON commands BEGIN
	INSERT INTO commands_fts(commands_fts, rowid, command) VALUES ('delete', old.id, old.command);
END;
`

// Open opens (or creates) the database at path.
func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(3000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db, in: make(chan Entry, 1024), done: make(chan struct{})}
	go s.writer()
	return s, nil
}

// ShouldRecord filters commands that must not be stored: empty ones and,
// like bash's HISTCONTROL=ignorespace, commands typed with a leading space.
func ShouldRecord(cmd string) bool {
	if strings.TrimSpace(cmd) == "" {
		return false
	}
	return !strings.HasPrefix(cmd, " ")
}

// Add queues an entry; it never blocks the caller (drops when overloaded).
func (s *Store) Add(e Entry) {
	if !ShouldRecord(e.Command) {
		return
	}
	e.Command = strings.TrimRight(e.Command, "\r\n")
	select {
	case s.in <- e:
	default:
	}
}

func (s *Store) writer() {
	defer close(s.done)
	for e := range s.in {
		batch := []Entry{e}
	drain:
		for len(batch) < 256 {
			select {
			case e, ok := <-s.in:
				if !ok {
					break drain
				}
				batch = append(batch, e)
			default:
				break drain
			}
		}
		s.insert(batch)
	}
}

func (s *Store) insert(batch []Entry) {
	tx, err := s.db.Begin()
	if err != nil {
		return
	}
	st, err := tx.Prepare(`INSERT INTO commands(command, cwd, shell, exit_code, started_at, duration, session) VALUES (?,?,?,?,?,?,?)`)
	if err != nil {
		tx.Rollback()
		return
	}
	defer st.Close()
	for _, e := range batch {
		var code any
		if e.ExitCode != nil {
			code = *e.ExitCode
		}
		st.Exec(e.Command, e.Cwd, e.Shell, code, e.StartedAt, e.Duration, e.Session)
	}
	tx.Commit()
}

// Flush waits until queued entries are written (tests, shutdown).
func (s *Store) Flush(ctx context.Context) error {
	for len(s.in) > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(5 * time.Millisecond):
		}
	}
	// The writer may still be inside a transaction; a read barrier through
	// the same pool after a short wait is good enough here.
	time.Sleep(20 * time.Millisecond)
	return nil
}

// Close flushes and closes the database.
func (s *Store) Close() error {
	s.once.Do(func() {
		close(s.in)
		<-s.done
	})
	return s.db.Close()
}

// Query describes a history search.
type Query struct {
	Text       string `json:"text"` // substring / full-text; "" lists recent commands
	Cwd        string `json:"cwd"`  // restrict to this directory ("" = any)
	FailedOnly bool   `json:"failedOnly"`
	Since      int64  `json:"since"` // only commands started at/after this unix ms (0 = any)
	Limit      int    `json:"limit"`
}

// Search returns the most recent matching commands, newest first, with
// duplicate command lines collapsed to their latest run.
func (s *Store) Search(ctx context.Context, q Query) ([]Entry, error) {
	if q.Limit <= 0 || q.Limit > 1000 {
		q.Limit = 200
	}
	var where []string
	var args []any
	// Every whitespace-separated term must appear as a substring. Terms of
	// 3+ characters use the trigram index; shorter ones fall back to LIKE.
	var long []string
	for _, term := range strings.Fields(q.Text) {
		if len([]rune(term)) >= 3 {
			long = append(long, term)
		} else {
			where = append(where, "c.command LIKE ? ESCAPE '\\'")
			args = append(args, "%"+likeEscape(term)+"%")
		}
	}
	if len(long) > 0 {
		where = append(where, "c.id IN (SELECT rowid FROM commands_fts WHERE commands_fts MATCH ?)")
		args = append(args, ftsQuery(strings.Join(long, " ")))
	}
	if q.Cwd != "" {
		where = append(where, "c.cwd = ? COLLATE NOCASE")
		args = append(args, q.Cwd)
	}
	if q.FailedOnly {
		where = append(where, "c.exit_code IS NOT NULL AND c.exit_code != 0")
	}
	if q.Since > 0 {
		where = append(where, "c.started_at >= ?")
		args = append(args, q.Since)
	}
	sqlText := `SELECT c.id, c.command, c.cwd, c.shell, c.exit_code, c.started_at, c.duration, c.session
		FROM commands c JOIN (SELECT command, MAX(id) AS id FROM commands c`
	if len(where) > 0 {
		sqlText += " WHERE " + strings.Join(where, " AND ")
	}
	sqlText += ` GROUP BY command) latest ON latest.id = c.id ORDER BY c.id DESC LIMIT ?`
	args = append(args, q.Limit)
	rows, err := s.db.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Entry
	for rows.Next() {
		var e Entry
		var code sql.NullInt64
		if err := rows.Scan(&e.ID, &e.Command, &e.Cwd, &e.Shell, &code, &e.StartedAt, &e.Duration, &e.Session); err != nil {
			return nil, err
		}
		if code.Valid {
			c := int(code.Int64)
			e.ExitCode = &c
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// Count returns the number of stored commands.
func (s *Store) Count(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM commands").Scan(&n)
	return n, err
}

// Delete removes one entry.
func (s *Store) Delete(ctx context.Context, id int64) error {
	res, err := s.db.ExecContext(ctx, "DELETE FROM commands WHERE id = ?", id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errors.New("not found")
	}
	return nil
}

// ftsQuery turns user text into an FTS5 query where every whitespace
// separated term must match as a (quoted) substring.
func ftsQuery(text string) string {
	var terms []string
	for _, t := range strings.Fields(text) {
		if len([]rune(t)) < 3 {
			continue // trigram index cannot match shorter terms
		}
		terms = append(terms, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
	}
	if len(terms) == 0 {
		return `""`
	}
	return strings.Join(terms, " AND ")
}

func likeEscape(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

// Prediction is a history command that extends a typed prefix.
type Prediction struct {
	Command string
	Score   float64
}

// Predict returns commands that start with prefix (case-sensitive), best
// first. Frecency: how often (sqrt of runs) and how recently a command ran,
// boosted when it ran in cwd and penalized when it always failed.
func (s *Store) Predict(ctx context.Context, prefix, cwd string, limit int, now time.Time) ([]Prediction, error) {
	if prefix == "" {
		return nil, nil
	}
	// Range scan on the command index: prefix <= command < prefix+U+10FFFF.
	rows, err := s.db.QueryContext(ctx, `
		SELECT command, COUNT(*), MAX(started_at),
		       SUM(CASE WHEN cwd = ? COLLATE NOCASE THEN 1 ELSE 0 END),
		       SUM(CASE WHEN exit_code IS NOT NULL AND exit_code != 0 THEN 1 ELSE 0 END)
		FROM commands WHERE command >= ? AND command < ?
		GROUP BY command ORDER BY MAX(started_at) DESC LIMIT 300`,
		cwd, prefix, prefix+"\U0010FFFF")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Prediction
	for rows.Next() {
		var cmd string
		var n, last, here, failed int64
		if err := rows.Scan(&cmd, &n, &last, &here, &failed); err != nil {
			return nil, err
		}
		if cmd == prefix || !strings.HasPrefix(cmd, prefix) {
			continue
		}
		ageH := now.Sub(time.UnixMilli(last)).Hours()
		if ageH < 0 {
			ageH = 0
		}
		score := math.Sqrt(float64(n)) / (1 + ageH/24) // halves after a day
		if here > 0 {
			score *= 2
		}
		if failed == n {
			score *= 0.3
		}
		out = append(out, Prediction{Command: cmd, Score: score})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Score > out[j].Score })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, rows.Err()
}
