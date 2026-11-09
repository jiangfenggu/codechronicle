// 所有被分析代码都在字符串中；panic/init/文件写入仅用于确认助手不执行目标代码。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func input(files map[string]string) request {
	r := request{Version: 1, RequestID: "11111111-1111-4111-8111-111111111111", Action: "analyze", LanguageVersion: "1.23", GOOS: "windows", GOARCH: "amd64", MaxNodes: 1000, MaxEdges: 2000, Modules: []module{{Repository: "root", Root: ".", ImportPath: "example.test/app"}}}
	for name, text := range files {
		r.Files = append(r.Files, &source{ID: "root/" + name, Repo: "root", Path: name, Text: text})
	}
	return r
}
func calls(r result) []edge {
	out := []edge{}
	for _, e := range r.Edges {
		if e.Kind == "calls" {
			out = append(out, e)
		}
	}
	return out
}
func byKey(r result, key string) node {
	for _, n := range r.Nodes {
		if n.Key == key {
			return n
		}
	}
	panic("missing node")
}
func TestDirectAndAlias(t *testing.T) {
	r, err := analyze(input(map[string]string{"lib/value.go": "package lib; func Value() int{return 2}", "app.go": "package app; import alias \"example.test/app/lib\"; func Run() int {return alias.Value()+alias.Value()}"}))
	if err != nil {
		t.Fatal(err)
	}
	if len(calls(r)) != 2 {
		t.Fatalf("calls=%v files=%v", calls(r), r.Files)
	}
	for _, e := range calls(r) {
		if byKey(r, e.To).Name != "Value" || e.Resolution != "static-binding" {
			t.Fatal(e)
		}
	}
	if calls(r)[0].Start == calls(r)[1].Start {
		t.Fatal("collapsed same-line calls")
	}
}
func TestMethodInterfaceGeneric(t *testing.T) {
	r, err := analyze(input(map[string]string{"app.go": "package app; type Api interface{ Get() int }; type Item struct{}; func (i *Item) Get() int{return 1}; func Identity[T any](v T)T{return v}; func Use(a Api,i *Item)int{return a.Get()+i.Get()+Identity[int](2)}"}))
	if err != nil {
		t.Fatal(err)
	}
	if len(calls(r)) != 3 {
		t.Fatalf("calls=%v unresolved=%v", calls(r), r.Unresolved)
	}
	possible := 0
	for _, e := range calls(r) {
		if e.Resolution == "possible-dispatch" {
			possible++
		}
	}
	if possible != 1 {
		t.Fatal(possible)
	}
}
func TestPlatformAndTestExclusions(t *testing.T) {
	r := input(map[string]string{"x_windows.go": "package app; func Windows(){}", "x_linux.go": "package app; func Linux(){}", "x_test.go": "package app; func Test(){}", "tag.go": "//go:build special\n\npackage app; func Tagged(){}"})
	value, err := analyze(r)
	if err != nil {
		t.Fatal(err)
	}
	excluded := 0
	for _, f := range value.Files {
		if len(f.Omissions) > 0 && f.Omissions[0] == "platform-excluded" {
			excluded++
		}
	}
	if excluded != 3 {
		t.Fatalf("excluded=%d", excluded)
	}
}
func TestErrorsAndDynamicCalls(t *testing.T) {
	for _, text := range []string{"package app; import \"missing.test/dependency\"; func A(){dependency.Go()}", "package app; func A(){unknown()}", "package app; func A(f func()){f()}", "package app; import \"C\"; func A(){C.bad()}"} {
		r, err := analyze(input(map[string]string{"app.go": text}))
		if err != nil {
			t.Fatal(err)
		}
		if len(calls(r)) != 0 || len(r.Unresolved) == 0 {
			t.Fatalf("unexpected binding: %+v", r)
		}
	}
	r, err := analyze(input(map[string]string{"app.go": "package app; type Number int; func Use(){_ = Number(2)}"}))
	if err != nil || len(calls(r)) != 0 || len(r.Unresolved) != 0 {
		t.Fatalf("conversion treated as call: %+v %v", r, err)
	}
}
func TestUnicodeAndNoExecution(t *testing.T) {
	text := "package app\r\n// 中文🙂\r\nfunc 目标(){}\r\nfunc init(){panic(\"never execute\")}\r\nfunc Use(){目标();目标()}\r\n"
	r, err := analyze(input(map[string]string{"中文.go": text}))
	if err != nil {
		t.Fatal(err)
	}
	if len(calls(r)) != 2 {
		t.Fatal(r.Unresolved)
	}
	for _, e := range calls(r) {
		if utf16Slice(text, e.Start, e.End) != "目标()" {
			t.Fatal(e)
		}
	}
}
func TestFrames(t *testing.T) {
	req := input(map[string]string{"app.go": "package app"})
	data, _ := json.Marshal(req)
	framed := fmt.Sprintf("%08x\n%s", len(data), data)
	var output bytes.Buffer
	if err := run(strings.NewReader(framed), &output); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output.String(), providerID) {
		t.Fatal(output.String())
	}
	for _, bad := range []string{framed + "x", framed + framed, "00000001\n{}", "00000007\n{\"x\":1}", "0000000d\n{\"x\":1,\"x\":2}"} {
		if _, err := decode(strings.NewReader(bad)); err == nil {
			t.Fatal("accepted bad frame")
		}
	}
}
func TestBudgets(t *testing.T) {
	r := input(map[string]string{"app.go": "package app; func A(){}; func B(){A();A()}"})
	r.MaxNodes = 1
	r.MaxEdges = 0
	result, err := analyze(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Nodes) > 1 || len(result.Edges) != 0 || len(result.Limitations) == 0 {
		t.Fatal(result)
	}
}

func TestBrokenPeerSuppressesPackageBindings(t *testing.T) {
	for _, bad := range []string{"package app; func Broken( {", "package other; func Other(){}"} {
		r, err := analyze(input(map[string]string{"good.go": "package app; func A(){};func B(){A()}", "broken.go": bad}))
		if err != nil {
			t.Fatal(err)
		}
		if len(calls(r)) != 0 {
			t.Fatal("broken package emitted L2", calls(r))
		}
	}
}
func TestCycleAndRepositoryIsolation(t *testing.T) {
	r, err := analyze(input(map[string]string{"a/a.go": "package a;import \"example.test/app/b\";func A(){b.B()}", "b/b.go": "package b;import \"example.test/app/a\";func B(){a.A()}"}))
	if err != nil {
		t.Fatal(err)
	}
	if len(calls(r)) != 0 {
		t.Fatal("cycle bindings", calls(r))
	}
	isolated := input(map[string]string{"app.go": "package app;import \"example.test/other\";func A(){other.Target()}"})
	isolated.Files = append(isolated.Files, &source{ID: "other/x.go", Repo: "other", Path: "x.go", Text: "package other;func Target(){}"})
	isolated.Modules = append(isolated.Modules, module{Repository: "other", Root: ".", ImportPath: "example.test/other"})
	r, err = analyze(isolated)
	if err != nil || len(calls(r)) != 0 {
		t.Fatal(r, err)
	}
}
func TestPromotedMethodAndExternalTestPackage(t *testing.T) {
	r := input(map[string]string{"app.go": "package app;type Base struct{};func(Base)Method(){};type Outer struct{Base};func Use(o Outer){o.Method()}", "outside_test.go": "package app_test;import \"example.test/app\";func Check(){app.Use(app.Outer{})}"})
	r.IncludeTests = true
	value, err := analyze(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(calls(value)) != 2 {
		t.Fatalf("calls=%v gaps=%v", calls(value), value.Unresolved)
	}
}
func TestNestedModuleAndLanguageMode(t *testing.T) {
	r := input(map[string]string{"nested/lib.go": "package nested;func Target(){}", "app.go": "package app;import \"example.test/nested\";func Use(){nested.Target()}"})
	r.Modules = append(r.Modules, module{Repository: "root", Root: "nested", ImportPath: "example.test/nested"})
	value, err := analyze(r)
	if err != nil || len(calls(value)) != 0 {
		t.Fatal(value, err)
	}
	limited := input(map[string]string{"app.go": "package app;func Seq(yield func(int)bool){};func Use(){for range Seq{}}"})
	limited.LanguageVersion = "1.22"
	value, err = analyze(limited)
	if err != nil {
		t.Fatal(err)
	}
	if value.Files[0].BindingErrors == 0 {
		t.Fatal("language mode ignored")
	}
}
func TestBadPathsAndDuplicateKeys(t *testing.T) {
	for _, name := range []string{"../bad.go", "/bad.go", "x\\bad.go", "C:/bad.go"} {
		r := input(map[string]string{name: "package app"})
		if _, err := analyze(r); err == nil {
			t.Fatal("path accepted", name)
		}
	}
	for _, text := range []string{`{"a":1,"a":2}`, `{"a":{"x":1,"x":2}}`, `[{},{}] {}`, `{"\u0061":1,"a":2}`} {
		if err := uniqueJSON([]byte(text)); err == nil {
			t.Fatal("json accepted", text)
		}
	}
}
func TestBuildTagsAndTruncated(t *testing.T) {
	r := input(map[string]string{"x.go": "//go:build special && windows && amd64\n\npackage app;func A(){};func B(){A()}"})
	r.Tags = []string{"special"}
	value, err := analyze(r)
	if err != nil || len(calls(value)) != 1 {
		t.Fatal(value, err)
	}
	r = input(map[string]string{"x.go": "package app;func A(){};func B(){A()}"})
	r.Files[0].Truncated = true
	value, err = analyze(r)
	if err != nil || len(calls(value)) != 0 {
		t.Fatal(value, err)
	}
}

func TestExplicitReplacementAndDispatchReference(t *testing.T) {
	r := input(map[string]string{"nested/lib.go": "package lib;func Target(){}", "app.go": "package app;import alias \"old.test/lib\";type Api interface{Run()};func Use(a Api){alias.Target();a.Run()}"})
	r.Modules = append(r.Modules, module{Repository: "root", Root: "nested", ImportPath: "new.test/lib"})
	r.Replacements = []replacement{{Repository: "root", ImportPath: "old.test/lib", ModuleRoot: "nested", SourceRoot: "."}}
	value, err := analyze(r)
	if err != nil || len(calls(value)) != 2 {
		t.Fatal(value, err)
	}
	possible := 0
	for _, e := range value.Edges {
		if e.Kind == "references" && byKey(value, e.To).Name == "Run" {
			if e.Resolution != "possible-dispatch" {
				t.Fatal("interface reference mislabeled")
			}
			possible++
		}
	}
	if possible != 1 {
		t.Fatal("interface reference missing")
	}
	r.Replacements[0].ModuleRoot = "outside"
	if _, err := analyze(r); err == nil {
		t.Fatal("unlisted replacement accepted")
	}
}

func TestReplacementDoesNotCrossModuleScope(t *testing.T) {
	r := input(map[string]string{"app.go": "package app;import \"old.test/lib\";func Use(){lib.Target()}", "nested/lib.go": "package lib;func Target(){}", "other/app.go": "package other;import \"old.test/lib\";func Use(){lib.Target()}"})
	r.Modules = append(r.Modules, module{Repository: "root", Root: "nested", ImportPath: "new.test/lib"}, module{Repository: "root", Root: "other", ImportPath: "other.test/module"})
	r.Replacements = []replacement{{Repository: "root", ImportPath: "old.test/lib", ModuleRoot: "nested", SourceRoot: "."}}
	value, err := analyze(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(calls(value)) != 1 || calls(value)[0].FileID != "root/app.go" {
		t.Fatal("replacement crossed scope", calls(value))
	}
}
