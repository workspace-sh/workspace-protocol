#!/bin/sh
# Build the operations' Node binding for this machine, into native/ or
# the folder named. An app's build runs this, so each machine it's built on
# has its own.
set -eu
# Made first, then named in full: `realpath -m` is GNU only, and a Mac builds this too.
dir=${1:-$(dirname "$0")/native}
mkdir -p "$dir"
out=$(cd "$dir" && pwd)
cd "$(dirname "$0")"
cargo build --release
platform=$(node -p 'process.platform + "-" + process.arch')
case "$(uname -s)" in Darwin) lib=libworkspace_ops_node.dylib ;; *) lib=libworkspace_ops_node.so ;; esac
cp "target/release/$lib" "$out/ops.$platform.node"
echo "$out/ops.$platform.node"
