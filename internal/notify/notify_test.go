package notify

import (
	"encoding/xml"
	"strings"
	"testing"
)

func TestBuildEscapesAndParses(t *testing.T) {
	x := Build(Toast{Title: `Claude <Code> & "co"`, Body: "等待你的输入 ✓", Args: `{"sid":3}`})
	var v struct {
		Launch string   `xml:"launch,attr"`
		Texts  []string `xml:"visual>binding>text"`
	}
	if err := xml.Unmarshal([]byte(x), &v); err != nil {
		t.Fatalf("invalid XML: %v\n%s", err, x)
	}
	if v.Launch != `{"sid":3}` || len(v.Texts) != 2 || v.Texts[0] != `Claude <Code> & "co"` || v.Texts[1] != "等待你的输入 ✓" {
		t.Fatalf("round trip = %+v", v)
	}
	if !strings.Contains(Build(Toast{Silent: true}), `silent="true"`) {
		t.Fatal("silent audio missing")
	}
}
