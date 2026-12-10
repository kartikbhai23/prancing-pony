# Installing `pony` as one executable

Each release of the inn carries the Rust client built for four machines.
Nothing else is needed: no Node, no Rust, no library.

One line picks the build for your machine, checks it against the release's
`SHA256SUMS` and puts `pony` in `~/.local/bin`, without `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/fellowship-dev/prancing-pony/main/install.sh | sh
```

It is one short file; read it before you run it. `PONY_VERSION=0.3.0` before
`sh` picks a release other than the latest, and `PONY_BIN_DIR` another
folder. If the archive does not match, it says so and installs nothing.
Running it again updates the client. The lines further down do the same by
hand.

| Your machine | `target` |
|---|---|
| Linux, Intel or AMD, any distribution | `x86_64-unknown-linux-musl` |
| Linux, ARM, any distribution, from the release after 0.3.0 | `aarch64-unknown-linux-musl` |
| Mac, Apple silicon | `aarch64-apple-darwin` |
| Mac, Intel | `x86_64-apple-darwin` |

```bash
target=aarch64-apple-darwin
version="$(curl -fsSL https://api.github.com/repos/fellowship-dev/prancing-pony/releases/latest | sed -n 's/.*"tag_name": *"v\([^"]*\)".*/\1/p')"
from="https://github.com/fellowship-dev/prancing-pony/releases/download/v$version"
curl -fsSLO "$from/pony-$version-$target.tar.gz"
curl -fsSLO "$from/SHA256SUMS"
grep "pony-$version-$target.tar.gz" SHA256SUMS | shasum -a 256 -c -
mkdir -p ~/.local/bin
tar -xzf "pony-$version-$target.tar.gz" -C ~/.local/bin
pony doctor
```

The `shasum` line must answer `OK` before you unpack; on a Linux without
`shasum`, `sha256sum -c -` does the same. If `pony` is not found afterwards,
`~/.local/bin` is not on your `PATH`: add `export PATH="$HOME/.local/bin:$PATH"`
to your shell's profile. Running the same lines again updates the client.

## macOS and a downloaded executable

macOS marks a file that a browser downloaded as quarantined, and refuses to
run an executable so marked that Apple has not notarized: it says `pony`
"cannot be opened because the developer cannot be verified". `curl`, as
above, sets no such mark. If you downloaded the archive with a browser, clear
the mark from this one file after checking it against `SHA256SUMS`:

```bash
xattr -d com.apple.quarantine ~/.local/bin/pony
```

## What was tried

Each Linux executable is run by the client tests in the workflow that builds
it. The two Mac executables are built on Linux, where they cannot run; the
workflow checks only that each is a Mach-O executable for its processor.

- **Mac, Intel: tried** on December 9, 2026, from the trial build of this
  workflow. The archive matched `SHA256SUMS`; `hello`, `doctor`, `inbox`,
  `read`, `work` and `say` answered against the pilot for two seats, on the
  `pony.db` the Node client had written.
- **Mac, Apple silicon: not tried** yet.
- **Linux, ARM: not tried** yet. No release carries it so far.
- **`install.sh`: tried on Linux, Intel**, by CI on every change: it installs
  release 0.3.0 and the latest, and refuses an archive with one bit changed.
  On a Mac: **not tried** yet.
- `pony on`, the hooks and `pony watch` on a Mac: **not tried** yet.
