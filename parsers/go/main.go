// 固定Go语义助手：代码仅作为stdin中的数据。不会import业务模块、运行init或读取module cache。
// go/types的Importer只访问本次内存包；不使用默认Importer，不运行go list/build/generate。
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/build"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const providerID = "go-types-semantic"
const providerVersion = "go-types-semantic-v1"
const maxFrame = 32000000

type source struct {
	ID          string `json:"id"`
	Repo        string `json:"repo"`
	Path        string `json:"path"`
	Text        string `json:"text"`
	Truncated   bool   `json:"truncated,omitempty"`
	tree        *ast.File
	fileNode    string
	packageNode string
	coverage    *coverage
	offsets     []int32
	scopes      []int
}
type module struct {
	Repository string `json:"repository"`
	Root       string `json:"root"`
	ImportPath string `json:"importPath"`
}
type replacement struct {
	Repository string `json:"repository"`
	ImportPath string `json:"importPath"`
	ModuleRoot string `json:"moduleRoot"`
	SourceRoot string `json:"sourceRoot"`
}
type request struct {
	Version         int           `json:"version"`
	RequestID       string        `json:"requestId"`
	Action          string        `json:"action"`
	LanguageVersion string        `json:"languageVersion,omitempty"`
	GOOS            string        `json:"goos,omitempty"`
	GOARCH          string        `json:"goarch,omitempty"`
	Tags            []string      `json:"tags,omitempty"`
	IncludeTests    bool          `json:"includeTests,omitempty"`
	Files           []*source     `json:"files,omitempty"`
	Modules         []module      `json:"modules,omitempty"`
	Replacements    []replacement `json:"replacements,omitempty"`
	MaxNodes        int           `json:"maxNodes,omitempty"`
	MaxEdges        int           `json:"maxEdges,omitempty"`
}
type node struct {
	Key           string  `json:"key"`
	Kind          string  `json:"kind"`
	Name          string  `json:"name"`
	QualifiedName string  `json:"qualifiedName"`
	Signature     string  `json:"signature"`
	Parent        *string `json:"parent"`
	FileID        string  `json:"fileId"`
	Start         int     `json:"start"`
	End           int     `json:"end"`
}
type edge struct {
	Kind       string `json:"kind"`
	From       string `json:"from"`
	To         string `json:"to"`
	FileID     string `json:"fileId"`
	Start      int    `json:"start"`
	End        int    `json:"end"`
	Resolution string `json:"resolution"`
}
type unresolved struct {
	FileID string `json:"fileId"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
	Reason string `json:"reason"`
}
type coverage struct {
	FileID        string   `json:"fileId"`
	SyntaxErrors  int      `json:"syntaxErrors"`
	BindingErrors int      `json:"bindingErrors"`
	Omissions     []string `json:"omissions"`
}
type result struct {
	Nodes       []node       `json:"nodes"`
	Edges       []edge       `json:"edges"`
	Unresolved  []unresolved `json:"unresolved"`
	Files       []*coverage  `json:"files"`
	Limitations []string     `json:"limitations"`
}
type pkg struct {
	key, repo, importPath, name string
	sources                     []*source
	trees                       []*ast.File
	info                        *types.Info
	typed                       *types.Package
	state                       int
	bad                         bool
}
type analyzer struct {
	req         request
	fset        *token.FileSet
	output      result
	packages    map[string]*pkg
	imports     map[string][]*pkg
	definitions map[*ast.Ident]string
	objects     map[types.Object]string
	limits      map[string]bool
	edges       map[string]bool
}

func validPath(p string) bool {
	return p != "" && p != "." && !strings.ContainsAny(p, "\\:\x00\r\n") && !strings.HasPrefix(p, "/") && path.Clean(p) == p && p != ".." && !strings.HasPrefix(p, "../")
}

// JSON Decoder本身接受重复键，因此先用Token递归扫描；重复键/过深/第二个根值都拒绝。
func uniqueJSON(data []byte) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var value func(int) error
	value = func(depth int) error {
		if depth > 32 {
			return errors.New("json-depth")
		}
		t, err := d.Token()
		if err != nil {
			return err
		}
		if delim, ok := t.(json.Delim); ok {
			switch delim {
			case '{':
				seen := map[string]bool{}
				for d.More() {
					k, e := d.Token()
					if e != nil {
						return e
					}
					key, ok := k.(string)
					if !ok || seen[key] {
						return errors.New("json-key")
					}
					seen[key] = true
					if e = value(depth + 1); e != nil {
						return e
					}
				}
				end, e := d.Token()
				if e != nil || end != json.Delim('}') {
					return errors.New("json-object")
				}
			case '[':
				for d.More() {
					if e := value(depth + 1); e != nil {
						return e
					}
				}
				end, e := d.Token()
				if e != nil || end != json.Delim(']') {
					return errors.New("json-array")
				}
			default:
				return errors.New("json-delimiter")
			}
		}
		return nil
	}
	if err := value(0); err != nil {
		return err
	}
	if _, err := d.Token(); err != io.EOF {
		return errors.New("json-trailing")
	}
	return nil
}
func decode(reader io.Reader) (request, error) {
	var r request
	data, err := io.ReadAll(io.LimitReader(reader, maxFrame+1))
	if err != nil || len(data) > maxFrame || len(data) < 10 {
		return r, errors.New("frame-size")
	}
	for _, b := range data[:8] {
		if !(b >= '0' && b <= '9' || b >= 'a' && b <= 'f') {
			return r, errors.New("frame-header")
		}
	}
	n, err := strconv.ParseUint(string(data[:8]), 16, 32)
	if err != nil || data[8] != '\n' || int(n) != len(data)-9 || !utf8.Valid(data[9:]) {
		return r, errors.New("frame-invalid")
	}
	if err = uniqueJSON(data[9:]); err != nil {
		return r, err
	}
	d := json.NewDecoder(bytes.NewReader(data[9:]))
	d.DisallowUnknownFields()
	if err = d.Decode(&r); err != nil {
		return r, errors.New("request-fields")
	}
	if r.Version != 1 || len(r.RequestID) != 36 || r.Action != "probe" && r.Action != "analyze" {
		return r, errors.New("request-identity")
	}
	return r, nil
}

// token.Pos是字节位置；先回到源文件字节offset，再数UTF-16单元，emoji占两个单元。
func (a *analyzer) offsets(s *source, start, end token.Pos) (int, int) {
	tf := a.fset.File(start)
	if tf == nil || a.fset.File(end) != tf {
		return 0, 0
	}
	left, right := tf.Offset(start), tf.Offset(end)
	if left < 0 || right < left || right > len(s.Text) || s.offsets[left] < 0 || s.offsets[right] < 0 {
		panic("invalid-source-offset")
	}
	return int(s.offsets[left]), int(s.offsets[right])
}
func (a *analyzer) addNode(s *source, kind, name, qualified, signature string, parent *string, start, end int) string {
	if len(a.output.Nodes) >= a.req.MaxNodes {
		a.limits["node-budget"] = true
		return ""
	}
	key := fmt.Sprintf("n%d", len(a.output.Nodes))
	a.output.Nodes = append(a.output.Nodes, node{key, kind, name, qualified, signature, parent, s.ID, start, end})
	if kind == "function" || kind == "method" || kind == "type" {
		s.scopes = append(s.scopes, len(a.output.Nodes)-1)
	}
	if parent != nil {
		a.addEdge(s, "declares", *parent, key, start, end, "syntax-reference")
	}
	return key
}
func (a *analyzer) addEdge(s *source, kind, from, to string, start, end int, resolution string) {
	if from == "" || to == "" {
		return
	}
	e := edge{kind, from, to, s.ID, start, end, resolution}
	b, _ := json.Marshal(e)
	identity := string(b)
	if a.edges[identity] {
		return
	}
	a.edges[identity] = true
	if len(a.output.Edges) >= a.req.MaxEdges {
		a.limits["edge-budget"] = true
		return
	}
	a.output.Edges = append(a.output.Edges, e)
}
func (a *analyzer) missing(s *source, n ast.Node, reason string) {
	if len(a.output.Unresolved) >= max(100, a.req.MaxEdges) {
		a.limits["unresolved-budget"] = true
		return
	}
	start, end := a.offsets(s, n.Pos(), n.End())
	a.output.Unresolved = append(a.output.Unresolved, unresolved{s.ID, start, end, reason})
	s.coverage.BindingErrors++
}
func (a *analyzer) owner(s *source, start, end int) string {
	best := s.packageNode
	span := int(s.offsets[len(s.Text)]) + 1
	for _, index := range s.scopes {
		n := a.output.Nodes[index]
		if n.Start <= start && n.End >= end && n.End-n.Start < span {
			best = n.Key
			span = n.End - n.Start
		}
	}
	if best == "" {
		best = s.fileNode
	}
	return best
}
func (a *analyzer) packagePath(s *source) string {
	root := ""
	name := ""
	found := false
	for _, m := range a.req.Modules {
		if m.Repository != s.Repo {
			continue
		}
		prefix := m.Root
		if prefix == "." {
			prefix = ""
		}
		if prefix != "" && !strings.HasPrefix(s.Path, prefix+"/") {
			continue
		}
		if !found || len(prefix) > len(root) {
			root, name, found = prefix, m.ImportPath, true
		}
	}
	if !found {
		return "@unmapped/" + path.Dir(s.Path)
	}
	relative := strings.TrimPrefix(path.Dir(s.Path), root)
	relative = strings.TrimPrefix(relative, "/")
	if relative == "." {
		relative = ""
	}
	if relative == "" {
		return name
	}
	return name + "/" + relative
}
func (a *analyzer) collect(s *source) {
	length := int(s.offsets[len(s.Text)])
	s.fileNode = a.addNode(s, "file", s.Path, s.ID, s.ID, nil, 0, length)
	if s.fileNode == "" {
		return
	}
	s.packageNode = a.addNode(s, "module", s.tree.Name.Name, a.packagePath(s), s.tree.Name.Name, &s.fileNode, 0, length)
	ast.Inspect(s.tree, func(n ast.Node) bool {
		if n == nil {
			return true
		}
		start, end := a.offsets(s, n.Pos(), n.End())
		owner := a.owner(s, start, end)
		if owner == "" {
			return true
		}
		var ident *ast.Ident
		kind, qualified, signature := "", "", ""
		switch d := n.(type) {
		case *ast.FuncDecl:
			ident = d.Name
			kind = "function"
			qualified = a.packagePath(s) + "." + d.Name.Name
			if d.Recv != nil {
				kind = "method"
				l, r := a.offsets(s, d.Recv.Pos(), d.Recv.End())
				qualified = a.packagePath(s) + "." + utf16Slice(s.Text, l, r) + "." + d.Name.Name
			}
			signature = qualified
		case *ast.TypeSpec:
			ident = d.Name
			kind = "type"
			qualified = a.packagePath(s) + "." + d.Name.Name
			signature = qualified
		case *ast.Field:
			// 只为类型内部的字段/接口方法创建声明。参数也在Field中，但不能误当类型成员。
			if owner == s.packageNode {
				return true
			}
			idx := 0
			fmt.Sscanf(owner, "n%d", &idx)
			if a.output.Nodes[idx].Kind != "type" {
				return true
			}
			for _, id := range d.Names {
				fieldKind := "field"
				if _, ok := d.Type.(*ast.FuncType); ok {
					fieldKind = "method"
				}
				key := a.addNode(s, fieldKind, id.Name, a.output.Nodes[idx].QualifiedName+"."+id.Name, id.Name, &owner, start, end)
				if key != "" {
					a.definitions[id] = key
				}
			}
			return true
		case *ast.FuncLit:
			name := fmt.Sprintf("<closure@%d>", start)
			a.addNode(s, "function", name, a.packagePath(s)+"."+name, name, &owner, start, end)
			return true
		case *ast.ValueSpec:
			for _, id := range d.Names {
				l, r := a.offsets(s, id.Pos(), id.End())
				key := a.addNode(s, "field", id.Name, a.packagePath(s)+"."+id.Name, id.Name, &owner, l, r)
				if key != "" {
					a.definitions[id] = key
				}
			}
			return true
		}
		if ident != nil {
			key := a.addNode(s, kind, ident.Name, qualified, signature, &owner, start, end)
			if key != "" {
				a.definitions[ident] = key
			}
		}
		return true
	})
}
func utf16Slice(text string, start, end int) string {
	return string(utf16.Decode(utf16.Encode([]rune(text))[start:end]))
}

// 每次Importer只能看当前仓库的输入包；没有磁盘/网络fallback，循环依赖返回错误。
type importer struct {
	a     *analyzer
	owner *pkg
}

// replace仅重定向到已登记模块根；每次解析选择最长显式前缀，不从宿主文件系统寻找目标。
func (a *analyzer) packageChoices(owner *pkg, name string) []*pkg {
	repo := owner.repo
	moduleRoot := "."
	for _, m := range a.req.Modules {
		if m.Repository == repo && (m.Root == "." || strings.HasPrefix(owner.sources[0].Path, m.Root+"/")) && (moduleRoot == "." || len(m.Root) > len(moduleRoot)) {
			moduleRoot = m.Root
		}
	}
	match := ""
	target := ""
	for _, r := range a.req.Replacements {
		if r.Repository != repo || r.SourceRoot != moduleRoot || !(name == r.ImportPath || strings.HasPrefix(name, r.ImportPath+"/")) || len(r.ImportPath) <= len(match) {
			continue
		}
		for _, m := range a.req.Modules {
			if m.Repository == repo && m.Root == r.ModuleRoot {
				match = r.ImportPath
				target = m.ImportPath + strings.TrimPrefix(name, r.ImportPath)
			}
		}
	}
	if match != "" {
		name = target
	}
	choices := a.imports[repo+"|"+name]
	if match != "" {
		return choices
	}
	// 同仓库的嵌套go.mod仍是独立模块；没有显式replace时不能因为源码恰好存在就当依赖已准备。
	filtered := []*pkg{}
	for _, candidate := range choices {
		root := "."
		for _, m := range a.req.Modules {
			if m.Repository == repo && (m.Root == "." || strings.HasPrefix(candidate.sources[0].Path, m.Root+"/")) && (root == "." || len(m.Root) > len(root)) {
				root = m.Root
			}
		}
		if root == moduleRoot {
			filtered = append(filtered, candidate)
		}
	}
	return filtered
}
func (i importer) Import(name string) (*types.Package, error) {
	if name == "C" {
		return nil, errors.New("cgo-unsupported")
	}
	choices := i.a.packageChoices(i.owner, name)
	if len(choices) != 1 {
		return nil, errors.New("dependency-missing-or-ambiguous")
	}
	p := choices[0]
	if p.state == 1 {
		return nil, errors.New("import-cycle")
	}
	i.a.check(p)
	if p.bad || p.typed == nil {
		return nil, errors.New("dependency-invalid")
	}
	return p.typed, nil
}
func (a *analyzer) check(p *pkg) {
	if p.state == 2 {
		return
	}
	if p.state == 1 {
		p.bad = true
		return
	}
	p.state = 1
	p.info = &types.Info{Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}, Instances: map[*ast.Ident]types.Instance{}, Types: map[ast.Expr]types.TypeAndValue{}}
	cfg := types.Config{Importer: importer{a, p}, GoVersion: "go" + a.req.LanguageVersion, Sizes: types.SizesFor("gc", a.req.GOARCH), Error: func(_ error) { p.bad = true }}
	var err error
	p.typed, err = cfg.Check(p.importPath, a.fset, p.trees, p.info)
	if err != nil {
		p.bad = true
	}
	p.state = 2
	for id, obj := range p.info.Defs {
		if obj == nil {
			continue
		}
		if key, ok := a.definitions[id]; ok {
			a.objects[obj] = key
			index := 0
			fmt.Sscanf(key, "n%d", &index)
			a.output.Nodes[index].Signature = types.ObjectString(obj, func(pkg *types.Package) string { return pkg.Path() })
		}
	}
	if p.bad {
		for _, s := range p.sources {
			s.coverage.BindingErrors++
			s.coverage.Omissions = append(s.coverage.Omissions, "binding-diagnostic")
		}
	}
}
func unwrap(expr ast.Expr) ast.Expr {
	for {
		switch x := expr.(type) {
		case *ast.ParenExpr:
			expr = x.X
		case *ast.IndexExpr:
			expr = x.X
		case *ast.IndexListExpr:
			expr = x.X
		default:
			return expr
		}
	}
}
func (a *analyzer) connect(p *pkg) {
	for _, s := range p.sources {
		dispatch := map[*ast.Ident]bool{}
		for selector, selection := range p.info.Selections {
			receiver := selection.Recv()
			if ptr, ok := receiver.(*types.Pointer); ok {
				receiver = ptr.Elem()
			}
			if _, ok := receiver.Underlying().(*types.Interface); ok {
				dispatch[selector.Sel] = true
			}
		}
		ast.Inspect(s.tree, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			if tv, ok := p.info.Types[call.Fun]; ok && tv.IsType() {
				return true
			}
			if p.bad {
				a.missing(s, call, "binding-diagnostic")
				return true
			}
			callee := unwrap(call.Fun)
			var obj types.Object
			resolution := "static-binding"
			switch x := callee.(type) {
			case *ast.Ident:
				obj = p.info.Uses[x]
			case *ast.SelectorExpr:
				if selected := p.info.Selections[x]; selected != nil {
					obj = selected.Obj()
					receiver := selected.Recv()
					if ptr, ok := receiver.(*types.Pointer); ok {
						receiver = ptr.Elem()
					}
					if _, ok := receiver.Underlying().(*types.Interface); ok {
						resolution = "possible-dispatch"
					}
				} else {
					obj = p.info.Uses[x.Sel]
				}
			}
			function, ok := obj.(*types.Func)
			if !ok {
				a.missing(s, call, "dynamic-call")
				return true
			}
			target := a.objects[function.Origin()]
			if target == "" {
				target = a.objects[function]
			}
			if target == "" {
				a.missing(s, call, "external-target")
				return true
			}
			left, right := a.offsets(s, call.Pos(), call.End())
			a.addEdge(s, "calls", a.owner(s, left, right), target, left, right, resolution)
			return true
		})
		if p.bad {
			continue
		}
		for _, spec := range s.tree.Imports {
			name, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				continue
			}
			choices := a.packageChoices(p, name)
			if len(choices) == 1 && len(choices[0].sources) > 0 {
				l, r := a.offsets(s, spec.Pos(), spec.End())
				a.addEdge(s, "imports", s.packageNode, choices[0].sources[0].packageNode, l, r, "static-binding")
			}
		}
		// Uses的名字已经过go/types唯一绑定。只关联有本轮声明节点的对象；不从同名字符串猜目标。
		ast.Inspect(s.tree, func(n ast.Node) bool {
			id, ok := n.(*ast.Ident)
			if !ok {
				return true
			}
			obj := p.info.Uses[id]
			if fn, ok := obj.(*types.Func); ok {
				obj = fn.Origin()
			}
			target := a.objects[obj]
			if target == "" {
				return true
			}
			l, r := a.offsets(s, id.Pos(), id.End())
			resolution := "static-binding"
			if dispatch[id] {
				resolution = "possible-dispatch"
			}
			a.addEdge(s, "references", a.owner(s, l, r), target, l, r, resolution)
			return true
		})
	}
}
func analyze(req request) (result, error) {
	empty := result{Nodes: []node{}, Edges: []edge{}, Unresolved: []unresolved{}, Files: []*coverage{}, Limitations: []string{}}
	if req.LanguageVersion != "1.22" && req.LanguageVersion != "1.23" || !strings.Contains("|windows|linux|darwin|freebsd|openbsd|netbsd|android|ios|js|wasip1|aix|illumos|solaris|plan9|dragonfly|", "|"+req.GOOS+"|") || types.SizesFor("gc", req.GOARCH) == nil || req.MaxNodes < 0 || req.MaxNodes > 100000 || req.MaxEdges < 0 || req.MaxEdges > 200000 || len(req.Files) > 2000 || len(req.Tags) > 64 {
		return empty, errors.New("analysis-config")
	}
	a := &analyzer{req: req, fset: token.NewFileSet(), output: empty, packages: map[string]*pkg{}, imports: map[string][]*pkg{}, definitions: map[*ast.Ident]string{}, objects: map[types.Object]string{}, limits: map[string]bool{}, edges: map[string]bool{}}
	virtual := map[string]*source{}
	for _, s := range req.Files {
		if s == nil || !validPath(s.Path) || !strings.HasSuffix(s.Path, ".go") || !validPath(s.Repo) || s.ID != s.Repo+"/"+s.Path || virtual[s.ID] != nil || !utf8.ValidString(s.Text) {
			return empty, errors.New("source-invalid")
		}
		virtual[s.ID] = s
		s.coverage = &coverage{FileID: s.ID, Omissions: []string{}}
		a.output.Files = append(a.output.Files, s.coverage)
		// 一次建表，避免每个调用点都重新扫描整个UTF-8文件。
		s.offsets = make([]int32, len(s.Text)+1)
		for i := range s.offsets {
			s.offsets[i] = -1
		}
		var units int32
		for index, r := range s.Text {
			s.offsets[index] = units
			if r > 0xffff {
				units += 2
			} else {
				units++
			}
		}
		s.offsets[len(s.Text)] = units
	}
	for _, m := range req.Modules {
		if !validPath(m.Repository) || m.Root != "." && !validPath(m.Root) || !validPath(m.ImportPath) {
			return empty, errors.New("module-invalid")
		}
	}
	seenReplacements := map[string]bool{}
	for _, r := range req.Replacements {
		if !validPath(r.Repository) || !validPath(r.ImportPath) || r.ModuleRoot != "." && !validPath(r.ModuleRoot) || r.SourceRoot != "." && !validPath(r.SourceRoot) || seenReplacements[r.Repository+"|"+r.SourceRoot+"|"+r.ImportPath] {
			return empty, errors.New("replacement-invalid")
		}
		seenReplacements[r.Repository+"|"+r.SourceRoot+"|"+r.ImportPath] = true
		found := false
		for _, m := range req.Modules {
			if m.Repository == r.Repository && m.Root == r.ModuleRoot {
				found = true
			}
		}
		if !found {
			return empty, errors.New("replacement-target-unlisted")
		}
	}
	ctx := build.Context{GOOS: req.GOOS, GOARCH: req.GOARCH, Compiler: "gc", BuildTags: req.Tags, CgoEnabled: false}
	minor := 22
	if req.LanguageVersion == "1.23" {
		minor = 23
	}
	for n := 1; n <= minor; n++ {
		ctx.ReleaseTags = append(ctx.ReleaseTags, fmt.Sprintf("go1.%d", n))
	}
	ctx.OpenFile = func(name string) (io.ReadCloser, error) {
		s := virtual[filepath.ToSlash(name)]
		if s == nil {
			return nil, errors.New("unlisted-source")
		}
		return io.NopCloser(strings.NewReader(s.Text)), nil
	}
	badDirectories := map[string]bool{}
	names := map[string]string{}
	for _, s := range req.Files {
		selected, err := ctx.MatchFile(path.Dir(s.ID), path.Base(s.ID))
		if err != nil {
			s.coverage.SyntaxErrors++
			continue
		}
		if !selected || !req.IncludeTests && strings.HasSuffix(s.Path, "_test.go") {
			s.coverage.Omissions = append(s.coverage.Omissions, "platform-excluded")
			continue
		}
		directory := s.Repo + "|" + path.Dir(s.Path)
		tree, err := parser.ParseFile(a.fset, s.ID, s.Text, parser.ParseComments|parser.AllErrors|parser.SkipObjectResolution)
		if err != nil {
			s.coverage.SyntaxErrors++
			badDirectories[directory] = true
			continue
		}
		s.tree = tree
		externalTest := strings.HasSuffix(tree.Name.Name, "_test") && strings.HasSuffix(s.Path, "_test.go")
		if !externalTest {
			if old := names[directory]; old != "" && old != tree.Name.Name {
				badDirectories[directory] = true
			}
			names[directory] = tree.Name.Name
		}
		key := s.Repo + "|" + path.Dir(s.Path) + "|" + tree.Name.Name
		p := a.packages[key]
		if p == nil {
			importPath := a.packagePath(s)
			if externalTest {
				importPath += "_test"
			}
			p = &pkg{key: key, repo: s.Repo, importPath: importPath, name: tree.Name.Name}
			a.packages[key] = p
			a.imports[p.repo+"|"+p.importPath] = append(a.imports[p.repo+"|"+p.importPath], p)
		}
		p.sources = append(p.sources, s)
		p.trees = append(p.trees, tree)
		if s.Truncated {
			p.bad = true
			s.coverage.Omissions = append(s.coverage.Omissions, "source-truncated")
		}
		for _, imp := range tree.Imports {
			if imp.Path.Value == `"C"` {
				p.bad = true
				s.coverage.Omissions = append(s.coverage.Omissions, "cgo-unsupported")
			}
		}
		a.collect(s)
	}
	keys := make([]string, 0, len(a.packages))
	for k, p := range a.packages {
		if badDirectories[p.repo+"|"+path.Dir(p.sources[0].Path)] {
			p.bad = true
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		a.check(a.packages[k])
	}
	for _, k := range keys {
		a.connect(a.packages[k])
	}
	for name := range a.limits {
		a.output.Limitations = append(a.output.Limitations, name)
	}
	sort.Strings(a.output.Limitations)
	return a.output, nil
}
func run(reader io.Reader, writer io.Writer) error {
	r, err := decode(reader)
	if err != nil {
		return err
	}
	var output any
	if r.Action == "probe" {
		output = map[string]any{"parser": "go/parser+go/types", "runtimeSupported": strings.HasPrefix(runtime.Version(), "go1.23.") || strings.HasPrefix(runtime.Version(), "go1.22.")}
	} else {
		output, err = analyze(r)
		if err != nil {
			return err
		}
	}
	response := map[string]any{"version": 1, "requestId": r.RequestID, "providerId": providerID, "providerVersion": providerVersion, "runtimeVersion": runtime.Version(), "error": nil, "result": output}
	body, err := json.Marshal(response)
	if err != nil || len(body)+9 > maxFrame {
		return errors.New("output-budget")
	}
	_, err = fmt.Fprintf(writer, "%08x\n%s", len(body), body)
	return err
}
func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "go-semantic-request-failed")
		os.Exit(2)
	}
}
