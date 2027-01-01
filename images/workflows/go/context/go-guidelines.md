# Go workflow

Installed: Go 1.27 (`go`, `gofmt`), `gopls`, `golangci-lint` v2, `dlv`, `goyacc`, `stringer`, a C compiler for cgo and `-race`, and the ANTLR 4.13 tool (`antlr4`, `grun`) with a Java runtime.

This sandbox is used to develop a Snowflake SQL grammar library in Go.

- `GOTOOLCHAIN=local` is set, so Go never downloads another toolchain. If `go.mod` asks for a newer Go than 1.27, tell the user instead of changing the `go` or `toolchain` line.
- Verify with `gofmt -l .` (it must print nothing), `go vet ./...`, `go test -race ./...` and `golangci-lint run` (it reads `.golangci.yml` when the repo has one). Run `go mod tidy` after changing imports and commit `go.sum`.
- Generated parser code is regenerated, never edited by hand. Use the repo's `go generate ./...` directives or Makefile targets. Without them: `antlr4 -Dlanguage=Go -visitor -package <pkg> -o <dir> *.g4` for ANTLR grammars, or `goyacc -o parser.go grammar.y` for yacc grammars. Commit the grammar and the generated code in the same commit, and keep the generator version the one the repo uses.
- The Go ANTLR runtime is `github.com/antlr4-go/antlr/v4`. Its version must match the tool's major.minor (4.13).
- Test the grammar with table-driven tests of real Snowflake SQL: valid statements that must parse, and invalid ones that must fail with a useful position. Cover case-insensitive keywords, quoted and unquoted identifiers, comments, semi-structured paths (`col:a.b[0]::string`) and Snowflake-specific statements. Keep SQL samples under `testdata/` and use golden files for parse trees or ASTs when the repo does.
- Add fuzz tests (`func FuzzParse(f *testing.F)`) for the lexer and parser, seeded from `testdata/`. Run one for a bounded time, e.g. `go test -run='^$' -fuzz=FuzzParse -fuzztime=60s ./<pkg>`, and commit any failing inputs found under `testdata/fuzz/`.
- Watch performance on large scripts with `go test -bench=. -benchmem ./...`. ANTLR grammars are prone to slow ambiguity: profile with `-cpuprofile` before rewriting rules.
- Never commit binaries, coverage profiles or `*.test` files.
