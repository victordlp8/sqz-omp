set shell := ["sh", "-eu", "-c"]
set windows-shell := ["cmd.exe", "/c"]

# List available recipes
default:
    @just --list

# Type-check with TypeScript without emitting files
typecheck:
    bun run typecheck

# Compile TypeScript output to dist/
build:
    bun run build

# Run unit and integration tests
test:
    bun test

# Run all verification checks
check: typecheck build test

# Build and pack a release tarball into .release/
pack: check
    bun scripts/release.ts pack

# Tag and publish a GitHub Release; retries resume a matching local tag.
publish version="":
    bun scripts/release.ts publish "{{version}}"
