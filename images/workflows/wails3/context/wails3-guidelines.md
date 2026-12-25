# Wails v3 workflow

Installed: Go, `wails3`, Node.js 22, `npm`, `pnpm`, GTK 4 and WebKitGTK 6.0 headers.

- Check the toolchain with `wails3 doctor`. Use Wails **v3** APIs and docs only; v2 APIs differ.
- Follow the project's `Taskfile.yml`: `wails3 build`, `wails3 task <name>`.
- After changing exported Go service methods, run `wails3 generate bindings`. Never edit generated bindings.
- Verify Go code with `go build ./... && go vet ./... && go test ./...`, and the frontend with its own build and test scripts.
- Use the package manager whose lockfile is in the repo.
- There is no display here, so the desktop window cannot be opened. Test logic in Go and the frontend, and tell the user which UI behaviour they need to check locally.
- Only Linux builds are native. macOS builds need a Mac.
