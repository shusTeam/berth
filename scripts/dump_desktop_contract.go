//go:build ignore

package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/build"
	"go/format"
	"go/parser"
	"go/printer"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

type ParamInfo struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type MethodInfo struct {
	Name       string      `json:"name"`
	File       string      `json:"file"`
	Line       int         `json:"line,omitempty"`
	BuildTags  string      `json:"build_tags,omitempty"`
	Platforms  []string    `json:"platforms"`
	ParamCount int         `json:"param_count"`
	Params     []ParamInfo `json:"params"`
	Results    []string    `json:"results"`
}

type FieldInfo struct {
	JSONName string `json:"json_name"`
	GoName   string `json:"go_name"`
	Type     string `json:"type"`
	Optional bool   `json:"optional"`
	IsSlice  bool   `json:"is_slice"`
	Package  string `json:"package"`
}

type StructInfo struct {
	ID     string      `json:"id"`
	Fields []FieldInfo `json:"fields"`
}

type ContractManifest struct {
	Methods []MethodInfo          `json:"methods"`
	IPC     []IPCMethod           `json:"ipc_methods"`
	Structs map[string]StructInfo `json:"structs"`
}

type IPCMethod struct {
	Name    string      `json:"name"`
	Params  []FieldInfo `json:"params"`
	Request string      `json:"request,omitempty"`
}

type rawStruct struct {
	pkg     string
	name    string
	fields  []*ast.Field
	imports map[string]string
}

func exprString(fset *token.FileSet, expr ast.Expr) string {
	var b strings.Builder
	_ = printer.Fprint(&b, fset, expr)
	return b.String()
}

func extractBuildTags(file *ast.File) string {
	var tags []string
	for _, cg := range file.Comments {
		for _, c := range cg.List {
			txt := strings.TrimSpace(c.Text)
			if strings.HasPrefix(txt, "//go:build ") {
				tags = append(tags, strings.TrimSpace(strings.TrimPrefix(txt, "//go:build ")))
			}
		}
	}
	return strings.Join(tags, " && ")
}

func fileActivePlatforms(path string) []string {
	dir := filepath.Dir(path)
	name := filepath.Base(path)
	targets := []struct {
		os   string
		arch string
	}{
		{os: "windows", arch: "amd64"},
		{os: "darwin", arch: "arm64"},
	}
	platforms := make([]string, 0, len(targets))
	for _, target := range targets {
		ctxt := build.Default
		ctxt.GOOS = target.os
		ctxt.GOARCH = target.arch
		ctxt.CgoEnabled = true
		ctxt.BuildTags = nil
		if ok, err := ctxt.MatchFile(dir, name); err == nil && ok {
			platforms = append(platforms, target.os)
		}
	}
	return platforms
}

func parseJSONTag(field *ast.Field) (name string, optional bool, skip bool) {
	if field.Tag == nil {
		return "", false, false
	}
	raw, err := strconv.Unquote(field.Tag.Value)
	if err != nil {
		return "", false, false
	}
	tag := reflect.StructTag(raw).Get("json")
	if tag == "-" {
		return "", false, true
	}
	parts := strings.Split(tag, ",")
	name = parts[0]
	for _, opt := range parts[1:] {
		if opt == "omitempty" || opt == "omitzero" {
			optional = true
		}
	}
	return name, optional, false
}

func isSliceExpr(expr ast.Expr) bool {
	if se, ok := expr.(*ast.StarExpr); ok {
		return isSliceExpr(se.X)
	}
	_, ok := expr.(*ast.ArrayType)
	return ok
}

func resolveEmbeddedTarget(curPkg string, imports map[string]string, expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return resolveEmbeddedTarget(curPkg, imports, t.X)
	case *ast.Ident:
		return curPkg + "." + t.Name
	case *ast.SelectorExpr:
		if pkgIdent, ok := t.X.(*ast.Ident); ok {
			if fullPkg, ok := imports[pkgIdent.Name]; ok {
				return fullPkg + "." + t.Sel.Name
			}
			return pkgIdent.Name + "." + t.Sel.Name
		}
	}
	return ""
}

func flattenStructFields(
	fset *token.FileSet,
	structs map[string]rawStruct,
	id string,
	visited map[string]bool,
) []FieldInfo {
	if visited[id] {
		return nil
	}
	visited[id] = true
	defer delete(visited, id)
	rs, ok := structs[id]
	if !ok {
		return nil
	}
	var out []FieldInfo
	seen := map[string]bool{}
	for _, field := range rs.fields {
		jname, optional, skip := parseJSONTag(field)
		if skip {
			continue
		}
		// 匿名嵌入结构体且未显式命名 json tag：展开其内部字段
		if len(field.Names) == 0 && (jname == "") {
			target := resolveEmbeddedTarget(rs.pkg, rs.imports, field.Type)
			if target != "" {
				for _, sub := range flattenStructFields(fset, structs, target, visited) {
					if !seen[sub.JSONName] {
						seen[sub.JSONName] = true
						out = append(out, sub)
					}
				}
			}
			continue
		}
		if len(field.Names) == 0 {
			// 匿名但带显式 json tag（极少见）
			if !seen[jname] {
				seen[jname] = true
				out = append(out, FieldInfo{
					JSONName: jname,
					GoName:   exprString(fset, field.Type),
					Type:     exprString(fset, field.Type),
					Optional: optional,
					IsSlice:  isSliceExpr(field.Type),
					Package:  rs.pkg,
				})
			}
			continue
		}
		for _, ident := range field.Names {
			if !ident.IsExported() {
				continue
			}
			key := jname
			if key == "" {
				key = ident.Name
			}
			if !seen[key] {
				seen[key] = true
				out = append(out, FieldInfo{
					JSONName: key,
					GoName:   ident.Name,
					Type:     exprString(fset, field.Type),
					Optional: optional,
					IsSlice:  isSliceExpr(field.Type),
					Package:  rs.pkg,
				})
			}
		}
	}
	return out
}

func hasJSONFields(fields []*ast.Field) bool {
	for _, field := range fields {
		if field.Tag != nil && strings.Contains(field.Tag.Value, "json:") {
			return true
		}
	}
	return false
}

func readIPCRegistrations(node *ast.FuncDecl, methods map[string]string) {
	for _, stmt := range node.Body.List {
		expr, ok := stmt.(*ast.ExprStmt)
		if !ok {
			continue
		}
		call, ok := expr.X.(*ast.CallExpr)
		if !ok {
			continue
		}
		fn, ok := call.Fun.(*ast.Ident)
		if !ok || fn.Name != "registerRPC" {
			continue
		}
		for _, item := range call.Args[0].(*ast.CompositeLit).Elts {
			pair := item.(*ast.KeyValueExpr)
			name, err := strconv.Unquote(pair.Key.(*ast.BasicLit).Value)
			if err != nil || methods[name] != "" {
				panic("invalid or duplicate IPC registration: " + name)
			}
			methods[name] = pair.Value.(*ast.SelectorExpr).Sel.Name
		}
	}
}

func readIPCRequest(node *ast.FuncDecl, source rawStruct) rawStruct {
	vars := map[string]ast.Expr{}
	ast.Inspect(node.Body, func(n ast.Node) bool {
		switch item := n.(type) {
		case *ast.ValueSpec:
			for _, name := range item.Names {
				vars[name.Name] = item.Type
			}
		case *ast.CallExpr:
			if len(item.Args) != 2 || source.name != "" || source.fields != nil {
				break
			}
			raw, ok := item.Args[0].(*ast.Ident)
			if !ok || raw.Name != "raw" {
				break
			}
			var decode bool
			switch fn := item.Fun.(type) {
			case *ast.Ident:
				decode = fn.Name == "dec"
			case *ast.SelectorExpr:
				pkg, ok := fn.X.(*ast.Ident)
				decode = ok && pkg.Name == "json" && fn.Sel.Name == "Unmarshal"
			}
			addr, ok := item.Args[1].(*ast.UnaryExpr)
			if !decode || !ok || addr.Op != token.AND {
				break
			}
			v, ok := addr.X.(*ast.Ident)
			if !ok {
				break
			}
			if st, ok := vars[v.Name].(*ast.StructType); ok {
				source.fields = st.Fields.List
			} else {
				source.name = resolveEmbeddedTarget(source.pkg, source.imports, vars[v.Name])
			}
		}
		return true
	})
	return source
}

func collectTypeRoots(expr ast.Expr, pkg string, imports map[string]string, roots map[string]bool) {
	ast.Inspect(expr, func(node ast.Node) bool {
		switch t := node.(type) {
		case *ast.Ident:
			roots[pkg+"."+t.Name] = true
		case *ast.SelectorExpr:
			roots[resolveEmbeddedTarget(pkg, imports, t)] = true
			return false
		}
		return true
	})
}

func writeFile(path string, data []byte) {
	if err := os.WriteFile(path, data, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func renderCLI(manifest ContractManifest) []byte {
	desktop := append([]MethodInfo(nil), manifest.Methods...)
	for i := range desktop {
		desktop[i].Line = 0
	}
	metadata := struct {
		Version int          `json:"version"`
		IPC     []IPCMethod  `json:"ipc_methods"`
		Desktop []MethodInfo `json:"desktop_methods"`
	}{1, manifest.IPC, desktop}
	encoded, err := json.Marshal(metadata)
	if err != nil {
		panic(err)
	}
	var out strings.Builder
	out.WriteString("// Code generated by scripts/dump_desktop_contract.go; DO NOT EDIT.\n\npackage cli\n\nconst cliMethodSchema =\n")
	// Keep the generated Go readable and small by writing one method per line.
	for i, part := range strings.Split(strings.ReplaceAll(string(encoded), "},{\"name\":", "},\n{\"name\":"), "\n") {
		if i > 0 {
			out.WriteString(" +\n")
		}
		out.WriteString(strconv.Quote(part))
	}
	formatted, err := format.Source([]byte(out.String() + "\n"))
	if err != nil {
		panic(err)
	}
	return formatted
}

type tsGenerator struct {
	fset    *token.FileSet
	sources map[string]rawStruct
	structs map[string]rawStruct
	aliases map[string]ast.Expr
	roots   map[string]bool
}

func tsName(id string) string {
	replacer := strings.NewReplacer("/", "_", ".", "_", "-", "_")
	return replacer.Replace(strings.TrimPrefix(id, "internal/"))
}

func (g tsGenerator) wireType(source rawStruct, expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return g.wireType(source, t.X) + " | null"
	case *ast.ArrayType:
		if t.Len == nil {
			if elem, ok := t.Elt.(*ast.Ident); ok && elem.Name == "byte" {
				return "string | null"
			}
			return "Array<" + g.wireType(source, t.Elt) + "> | null"
		}
		return "Array<" + g.wireType(source, t.Elt) + ">"
	case *ast.MapType:
		return "Record<string, " + g.wireType(source, t.Value) + "> | null"
	case *ast.StructType:
		return g.inlineStruct(source, t.Fields.List)
	case *ast.Ident, *ast.SelectorExpr:
		id := resolveEmbeddedTarget(source.pkg, source.imports, expr)
		if _, ok := g.sources[id]; ok {
			g.roots[id] = true
			return tsName(id)
		}
		switch exprString(g.fset, expr) {
		case "string", "time.Time", "netip.Addr", "net.IP":
			return "string"
		case "bool":
			return "boolean"
		case "byte", "rune", "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "float32", "float64", "time.Duration":
			return "number"
		}
	}
	return "unknown"
}

func (g tsGenerator) inlineStruct(source rawStruct, fields []*ast.Field) string {
	var entries []string
	for _, field := range fields {
		name, optional, skip := parseJSONTag(field)
		if skip {
			continue
		}
		for _, ident := range field.Names {
			if !ident.IsExported() {
				continue
			}
			key := name
			if key == "" {
				key = ident.Name
			}
			marker := ""
			if optional {
				marker = "?"
			}
			entries = append(entries, strconv.Quote(key)+marker+": "+g.wireType(source, field.Type))
		}
	}
	return "{ " + strings.Join(entries, "; ") + " }"
}

func (g tsGenerator) declaration(id string) string {
	source := g.sources[id]
	if expr, ok := g.aliases[id]; ok {
		return "export type " + tsName(id) + " = " + g.wireType(source, expr) + ";\n"
	}
	var out strings.Builder
	fmt.Fprintf(&out, "export interface %s {\n", tsName(id))
	for _, field := range flattenStructFields(g.fset, g.structs, id, map[string]bool{}) {
		owner := g.fieldSource(id, field, map[string]bool{})
		expr, err := parser.ParseExpr(field.Type)
		if err != nil {
			panic(err)
		}
		marker := ""
		if field.Optional {
			marker = "?"
		}
		fmt.Fprintf(&out, "  %q%s: %s;\n", field.JSONName, marker, g.wireType(owner, expr))
	}
	out.WriteString("}\n")
	return out.String()
}

func (g tsGenerator) fieldSource(id string, field FieldInfo, visited map[string]bool) rawStruct {
	source := g.sources[id]
	if visited[id] {
		return rawStruct{}
	}
	visited[id] = true
	for _, raw := range g.structs[id].fields {
		for _, name := range raw.Names {
			if source.pkg == field.Package && name.Name == field.GoName {
				return source
			}
		}
		name, _, skip := parseJSONTag(raw)
		if len(raw.Names) != 0 || skip {
			continue
		}
		if name == field.JSONName && source.pkg == field.Package {
			return source
		}
		if embedded := resolveEmbeddedTarget(source.pkg, source.imports, raw.Type); name == "" && embedded != "" {
			if found := g.fieldSource(embedded, field, visited); found.pkg != "" {
				return found
			}
		}
	}
	return rawStruct{}
}

func renderTypeScript(fset *token.FileSet, manifest ContractManifest, sources, structs map[string]rawStruct, aliases map[string]ast.Expr, roots map[string]bool) []byte {
	g := tsGenerator{fset, sources, structs, aliases, roots}
	declarations := map[string]string{}
	for {
		count := len(roots)
		for id := range roots {
			if _, ok := sources[id]; ok && declarations[id] == "" {
				declarations[id] = g.declaration(id)
			}
		}
		if len(roots) == count {
			break
		}
	}
	ids := make([]string, 0, len(declarations))
	for id := range declarations {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var out strings.Builder
	out.WriteString("// Code generated by scripts/dump_desktop_contract.go; DO NOT EDIT.\n\n")
	for _, id := range ids {
		out.WriteString(declarations[id] + "\n")
	}
	out.WriteString("export interface IPCRequests {\n")
	for _, method := range manifest.IPC {
		typ := "null"
		if method.Request != "" {
			typ = tsName(method.Request)
		}
		fmt.Fprintf(&out, "  %q: %s;\n", method.Name, typ)
	}
	out.WriteString("}\n\nexport interface DesktopSignatures {\n")
	last := ""
	for _, method := range manifest.Methods {
		if last != method.Name {
			fmt.Fprintf(&out, "  %q: { params: [%s]; results: [%s] };\n", method.Name, quotedGoParams(method.Params), quotedStrings(method.Results))
			last = method.Name
		}
	}
	out.WriteString("}\n\nexport type DesktopMethod = keyof DesktopSignatures;\n")
	return []byte(out.String())
}

func quotedGoParams(params []ParamInfo) string {
	labels := make([]string, 0, len(params))
	for _, param := range params {
		labels = append(labels, param.Name+" "+param.Type)
	}
	return quotedStrings(labels)
}

func quotedStrings(values []string) string {
	quotes := make([]string, 0, len(values))
	for _, value := range values {
		quotes = append(quotes, strconv.Quote(value))
	}
	return strings.Join(quotes, ", ")
}

func main() {
	outPath := flag.String("out", "", "optional output JSON file path")
	typesPath := flag.String("types", "", "optional output TypeScript file path")
	cliPath := flag.String("cli", "", "optional output Go file for berth schema")
	flag.Parse()

	root, err := os.Getwd()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	internalDir := filepath.Join(root, "internal")
	fset := token.NewFileSet()
	rawStructs := map[string]rawStruct{}
	sources := map[string]rawStruct{}
	aliases := map[string]ast.Expr{}
	var ipcMethods []IPCMethod
	ipcRequests := map[string]rawStruct{}
	ipcHandlers := map[string]string{}
	typeRoots := map[string]bool{}
	var methods []MethodInfo

	err = filepath.WalkDir(internalDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		pkgRel := filepath.ToSlash(filepath.Dir(rel))
		if strings.HasPrefix(pkgRel, "internal/sandbox") {
			return nil
		}

		file, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
		if err != nil {
			return fmt.Errorf("parse %s: %w", relSlash, err)
		}
		buildTags := extractBuildTags(file)
		platforms := fileActivePlatforms(path)
		imports := map[string]string{}
		for _, imp := range file.Imports {
			impPath, uErr := strconv.Unquote(imp.Path.Value)
			if uErr != nil {
				continue
			}
			impRel := strings.TrimPrefix(impPath, "berth/")
			alias := filepath.Base(impRel)
			if imp.Name != nil && imp.Name.Name != "_" && imp.Name.Name != "." {
				alias = imp.Name.Name
			}
			imports[alias] = impRel
		}

		for _, decl := range file.Decls {
			switch node := decl.(type) {
			case *ast.GenDecl:
				if node.Tok != token.TYPE {
					continue
				}
				for _, spec := range node.Specs {
					ts, ok := spec.(*ast.TypeSpec)
					if !ok {
						continue
					}
					id := pkgRel + "." + ts.Name.Name
					source := rawStruct{pkg: pkgRel, name: ts.Name.Name, imports: imports}
					sources[id] = source
					st, ok := ts.Type.(*ast.StructType)
					if !ok {
						aliases[id] = ts.Type
						continue
					}
					source.fields = st.Fields.List
					rawStructs[id] = source
					if ts.Name.IsExported() && hasJSONFields(source.fields) {
						typeRoots[id] = true
					}
				}
			case *ast.FuncDecl:
				if pkgRel == "internal/core" && len(platforms) > 0 && strings.HasPrefix(d.Name(), "rpc_") {
					if node.Name.Name == "init" {
						readIPCRegistrations(node, ipcHandlers)
					} else if strings.HasPrefix(node.Name.Name, "rpc") {
						ipcRequests[node.Name.Name] = readIPCRequest(node, rawStruct{pkg: pkgRel, imports: imports})
					}
				}
				if pkgRel != "internal/desktop" || node.Recv == nil || !node.Name.IsExported() {
					continue
				}
				recvMatch := false
				for _, rf := range node.Recv.List {
					if exprString(fset, rf.Type) == "*Service" || exprString(fset, rf.Type) == "Service" {
						recvMatch = true
						break
					}
				}
				if !recvMatch {
					continue
				}
				var params []ParamInfo
				if node.Type.Params != nil {
					for _, pf := range node.Type.Params.List {
						collectTypeRoots(pf.Type, pkgRel, imports, typeRoots)
						tStr := exprString(fset, pf.Type)
						if len(pf.Names) == 0 {
							params = append(params, ParamInfo{Name: "_", Type: tStr})
							continue
						}
						for _, pn := range pf.Names {
							params = append(params, ParamInfo{Name: pn.Name, Type: tStr})
						}
					}
				}
				var results []string
				if node.Type.Results != nil {
					for _, rf := range node.Type.Results.List {
						collectTypeRoots(rf.Type, pkgRel, imports, typeRoots)
						tStr := exprString(fset, rf.Type)
						n := len(rf.Names)
						if n == 0 {
							n = 1
						}
						for i := 0; i < n; i++ {
							results = append(results, tStr)
						}
					}
				}
				pos := fset.Position(node.Pos())
				methods = append(methods, MethodInfo{
					Name:       node.Name.Name,
					File:       relSlash,
					Line:       pos.Line,
					BuildTags:  buildTags,
					Platforms:  platforms,
					ParamCount: len(params),
					Params:     params,
					Results:    results,
				})
			}
		}
		return nil
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	sort.Slice(methods, func(i, j int) bool {
		if methods[i].Name != methods[j].Name {
			return methods[i].Name < methods[j].Name
		}
		return methods[i].File < methods[j].File
	})

	structs := map[string]StructInfo{}
	for id, rs := range rawStructs {
		if !ast.IsExported(rs.name) {
			continue
		}
		fields := flattenStructFields(fset, rawStructs, id, map[string]bool{})
		structs[id] = StructInfo{ID: id, Fields: fields}
	}
	for name, handler := range ipcHandlers {
		request := ipcRequests[handler]
		method := IPCMethod{Name: name, Params: []FieldInfo{}}
		if request.name != "" {
			method.Request = request.name
			typeRoots[request.name] = true
			method.Params = append(method.Params, flattenStructFields(fset, rawStructs, request.name, map[string]bool{})...)
		} else if request.fields != nil {
			id := request.pkg + "." + handler + "Request"
			rawStructs[id], sources[id], typeRoots[id] = request, request, true
			method.Request = id
			method.Params = append(method.Params, flattenStructFields(fset, rawStructs, id, map[string]bool{})...)
		}
		ipcMethods = append(ipcMethods, method)
	}
	sort.Slice(ipcMethods, func(i, j int) bool { return ipcMethods[i].Name < ipcMethods[j].Name })

	manifest := ContractManifest{
		Methods: methods,
		IPC:     ipcMethods,
		Structs: structs,
	}
	if *typesPath != "" {
		writeFile(*typesPath, renderTypeScript(fset, manifest, sources, rawStructs, aliases, typeRoots))
	}
	if *cliPath != "" {
		writeFile(*cliPath, renderCLI(manifest))
	}
	if *outPath == "" && (*typesPath != "" || *cliPath != "") {
		return
	}
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	encoded = append(encoded, '\n')
	if *outPath != "" {
		if err := os.WriteFile(*outPath, encoded, 0o644); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	_, _ = os.Stdout.Write(encoded)
}
