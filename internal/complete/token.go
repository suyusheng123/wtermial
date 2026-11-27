// Package complete produces command-line completions: command specs, file
// paths, executables, PowerShell's TabExpansion2 and history predictions.
package complete

import "strings"

// Token is one word of the command line. Start/End are rune offsets into
// the line; Text is the unquoted value.
type Token struct {
	Text  string
	Start int
	End   int
	Quote rune // opening quote if the token is quoted (still open or closed)
}

// Parsed is the command segment around the cursor.
type Parsed struct {
	Words []string // unquoted words of the segment before the current token
	Cur   Token    // token under the cursor (may be empty)
}

// Parse splits line around cursor (rune index). Command separators (| ; &)
// start a new segment; quotes group words. kind selects escape rules.
func Parse(line string, cursor int, kind string) Parsed {
	r := []rune(line)
	if cursor > len(r) {
		cursor = len(r)
	}
	if cursor < 0 {
		cursor = 0
	}
	var words []Token
	var cur strings.Builder
	start := -1
	var quote rune
	var openQuote rune
	flush := func(end int) {
		if start >= 0 {
			words = append(words, Token{Text: cur.String(), Start: start, End: end, Quote: openQuote})
		}
		cur.Reset()
		start = -1
		openQuote = 0
	}
	escape := '\\'
	switch kind {
	case "powershell":
		escape = '`'
	case "cmd":
		escape = '^'
	}
	for i := 0; i < cursor; i++ {
		c := r[i]
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
			} else {
				cur.WriteRune(c)
			}
		case c == escape && i+1 < cursor && kind != "cmd":
			if start < 0 {
				start = i
			}
			i++
			cur.WriteRune(r[i])
		case c == '"' || (c == '\'' && kind != "cmd"):
			if start < 0 {
				start = i
				openQuote = c
			}
			quote = c
		case c == ' ' || c == '\t':
			flush(i)
		case c == '|' || c == ';' || c == '&':
			flush(i)
			words = words[:0] // new command segment
		default:
			if start < 0 {
				start = i
			}
			cur.WriteRune(c)
		}
	}
	// The current token is whatever is being typed at the cursor.
	var tok Token
	if start >= 0 {
		tok = Token{Text: cur.String(), Start: start, Quote: openQuote}
	} else {
		tok = Token{Start: cursor}
	}
	// Extend the replaced range over the rest of the word after the cursor.
	end := cursor
	if quote == 0 {
		for end < len(r) && r[end] != ' ' && r[end] != '\t' && r[end] != '|' && r[end] != ';' && r[end] != '&' {
			end++
		}
	} else {
		// Inside quotes: the rest of the quoted text and its closing quote.
		for end < len(r) && r[end] != quote {
			end++
		}
		if end < len(r) {
			end++
		}
	}
	tok.End = end
	out := Parsed{Cur: tok}
	for _, w := range words {
		out.Words = append(out.Words, w.Text)
	}
	return out
}

// CommandName normalizes the first word: base name, lower case, no .exe.
func CommandName(w string) string {
	w = strings.ToLower(w)
	if i := strings.LastIndexAny(w, `\/`); i >= 0 {
		w = w[i+1:]
	}
	for _, ext := range []string{".exe", ".cmd", ".bat", ".ps1", ".com"} {
		w = strings.TrimSuffix(w, ext)
	}
	return w
}
