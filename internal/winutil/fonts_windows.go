package winutil

import (
	"regexp"
	"sort"
	"strings"

	"golang.org/x/sys/windows/registry"
)

var (
	fontKind  = regexp.MustCompile(`\s*\((TrueType|OpenType|All res|VGA res|8514/a res)\)\s*$`)
	fontStyle = regexp.MustCompile(`(?i)\s+(Regular|Bold|Italic|Oblique|Light|Semilight|SemiLight|Semibold|SemiBold|Demibold|Black|Heavy|Medium|Thin|ExtraLight|Extra Light|UltraLight|Condensed|Narrow|Book|Normal)\b.*$`)
)

// FontFamilies lists installed font family names (system-wide and per-user
// installs), deduplicated and sorted.
func FontFamilies() []string {
	seen := map[string]string{}
	for _, root := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		k, err := registry.OpenKey(root, `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts`, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		names, _ := k.ReadValueNames(-1)
		k.Close()
		for _, n := range names {
			n = fontKind.ReplaceAllString(n, "")
			// Collections list several families: "Microsoft YaHei & Microsoft YaHei UI".
			for _, part := range strings.Split(n, " & ") {
				f := strings.TrimSpace(fontStyle.ReplaceAllString(strings.TrimSpace(part), ""))
				// Skip vertical variants ("@...") and old bitmap fonts
				// ("Courier 10,12,15 (120)"), which browsers cannot use.
				if f == "" || strings.HasPrefix(f, "@") || strings.ContainsAny(f, ",()") {
					continue
				}
				if _, ok := seen[strings.ToLower(f)]; !ok {
					seen[strings.ToLower(f)] = f
				}
			}
		}
	}
	out := make([]string, 0, len(seen))
	for _, f := range seen {
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i]) < strings.ToLower(out[j]) })
	return out
}
