#!/bin/sh
set -eu

refuse() {
  printf 'pony was not installed: %s\n' "$1" >&2
  exit 1
}

has() {
  command -v "$1" > /dev/null 2>&1
}

target_for_this_machine() {
  system="$(uname -s)"
  processor="$(uname -m)"
  case "$system $processor" in
    "Darwin arm64" | "Darwin aarch64") echo aarch64-apple-darwin ;;
    "Darwin x86_64") echo x86_64-apple-darwin ;;
    "Linux x86_64" | "Linux amd64") echo x86_64-unknown-linux-musl ;;
    "Linux aarch64" | "Linux arm64") echo aarch64-unknown-linux-musl ;;
    *) refuse "there is no build for $system on $processor. The builds are for macOS and Linux, on arm64 and x86_64." ;;
  esac
}

download() {
  if has curl; then
    curl -fsSL "$1" -o "$2" || refuse "could not download $1"
  elif has wget; then
    wget -q "$1" -O "$2" || refuse "could not download $1"
  else
    refuse "this needs curl or wget to download with, and found neither."
  fi
}

sha256_of() {
  if has sha256sum; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif has shasum; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    refuse "this needs sha256sum or shasum to check the download with, and found neither."
  fi
}

install_pony() {
  releases="https://github.com/fellowship-dev/prancing-pony/releases"
  version="${PONY_VERSION:-}"
  version="${version#v}"
  bin_dir="${PONY_BIN_DIR:-${HOME:?HOME is not set, so say where pony goes with PONY_BIN_DIR}/.local/bin}"
  if [ -n "${PONY_DOWNLOAD_BASE:-}" ]; then
    base="${PONY_DOWNLOAD_BASE%/}"
  elif [ -n "$version" ]; then
    base="$releases/download/v$version"
  else
    base="$releases/latest/download"
  fi

  has tar || refuse "this needs tar to unpack with, and did not find it."
  target="$(target_for_this_machine)"
  sha256_of /dev/null > /dev/null

  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM

  download "$base/SHA256SUMS" "$work/SHA256SUMS"
  listed="$(awk -v ending="-$target.tar.gz" -v wanted="$version" '
    {
      name = $2
      sub(/^\*/, "", name)
      starts = index(name, "pony-") == 1
      ends = length(name) > length(ending) && substr(name, length(name) - length(ending) + 1) == ending
      named = wanted == "" || name == "pony-" wanted ending
      if (starts && ends && named) { print $1 " " name; exit }
    }' "$work/SHA256SUMS")"
  [ -n "$listed" ] || refuse "the release at $base lists no build for this machine ($target)${version:+ at version $version}."
  expected="${listed%% *}"
  archive="${listed#* }"
  case "$archive" in
    */* | *[!A-Za-z0-9._-]*) refuse "SHA256SUMS at $base names a file this will not fetch: $archive" ;;
  esac

  download "$base/$archive" "$work/$archive"
  found="$(sha256_of "$work/$archive")"
  [ "$found" = "$expected" ] || refuse "$archive does not match SHA256SUMS. It should be $expected and is $found. Nothing was unpacked."

  mkdir "$work/unpacked"
  tar -xzf "$work/$archive" -C "$work/unpacked" pony || refuse "$archive could not be unpacked."
  [ -f "$work/unpacked/pony" ] || refuse "$archive holds no pony."

  mkdir -p "$bin_dir"
  cp "$work/unpacked/pony" "$bin_dir/.pony.$$"
  chmod 755 "$bin_dir/.pony.$$"
  mv -f "$bin_dir/.pony.$$" "$bin_dir/pony"

  release="${archive#pony-}"
  release="${release%-"$target".tar.gz}"
  printf 'pony %s is at %s/pony\n' "$release" "$bin_dir"
  case ":${PATH:-}:" in
    *":$bin_dir:"*) printf '%s is on your PATH. Try: pony doctor\n' "$bin_dir" ;;
    *) printf '%s is not on your PATH. Add this line to your shell profile, then open a new shell:\n  export PATH="%s:$PATH"\n' "$bin_dir" "$bin_dir" ;;
  esac
}

install_pony
