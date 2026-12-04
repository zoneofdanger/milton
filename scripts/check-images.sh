#!/usr/bin/env bash
# Build both images as a release does (linux/amd64, from the repository root), without
# pushing or loading them, from a copy of the tracked files with fictional local-only
# files planted inside the directories the ignore files name. Fails when a build fails,
# or when a planted file, or any hidden, .key or .pem file, is in a build context or in
# a final image's application files, or a planted file's text is anywhere in an image.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/repo" "$work/list"
cd "$root"
git ls-files | tar -cf - -T - | tar -xf - -C "$work/repo"
cd "$work/repo"

# Stand-ins for an operator's local files. Fictional: none holds a secret.
marker=FICTIONAL_PLANTED_BY_CHECK_IMAGES
planted=(
  .env
  new-place/.dev.vars
  server/.dev.vars
  server/src/.dev.vars
  server/src/.env.local
  server/src/fictional.key
  server/scripts/.env
  apps/auth/.dev.vars
  apps/auth/src/.dev.vars
  apps/auth/src/fictional.pem
  apps/auth/scripts/.dev.vars.local
  packages/theme/.env.production
  packages/theme/public/fonts/.DS_Store
  packages/forwarded-client/.dev.vars
)
for file in "${planted[@]}"; do
  mkdir -p "$(dirname "$file")"
  echo "$marker=1" >"$file"
done
printf '%s\n' "${planted[@]}" >"$work/planted"

failures=0
fail() {
  echo "FAIL $*" >&2
  failures=$((failures + 1))
}
# Paths that must never be in a context or among an image's application files.
leaks() { grep -E '(^|/)\.[^/]+$|\.(key|pem)$' || true; }

# image name, Dockerfile, its ignore file, the image's application directory
check() {
  local name=$1 dockerfile=$2 ignore=$3 appdir=$4 before=$failures
  # A Dockerfile that copies its whole context lists it; beside it, the image's ignore
  # file (<Dockerfile>.dockerignore is the one the build reads).
  printf 'FROM scratch\nCOPY . /\n' >"$work/list/$name.Dockerfile"
  cp "$ignore" "$work/list/$name.Dockerfile.dockerignore"
  docker buildx build -q -f "$work/list/$name.Dockerfile" \
    --output "type=tar,dest=$work/$name-context.tar" . >/dev/null
  tar -tf "$work/$name-context.tar" | grep -v '/$' | sort >"$work/$name-context"
  local found
  found="$(grep -xFf "$work/planted" "$work/$name-context"; leaks <"$work/$name-context")"
  [ -z "$found" ] || fail "$name build context holds: $(sort -u <<<"$found" | tr '\n' ' ')"

  docker buildx build --platform linux/amd64 -f "$dockerfile" \
    --output "type=tar,dest=$work/$name-image.tar" . ||
    {
      fail "$name image did not build"
      return
    }
  found="$(tar -tf "$work/$name-image.tar" | { grep "^$appdir/" || true; } | leaks)"
  [ -z "$found" ] || fail "$name image holds: $(tr '\n' ' ' <<<"$found")"
  local copies
  copies="$(tar -xOf "$work/$name-image.tar" | grep -ac "$marker" || true)"
  [ "$copies" = 0 ] || fail "$name image holds a planted file's text ($copies lines)"
  [ "$failures" != "$before" ] ||
    echo "$name: image built; context $(wc -l <"$work/$name-context" | tr -d ' ') files, no planted or hidden file in it or the image"
}

check server server/Dockerfile .dockerignore repo
check auth apps/auth/Dockerfile apps/auth/Dockerfile.dockerignore app

if [ "$failures" != 0 ]; then exit 1; fi
echo "PASS images: both build, and no planted local file reaches a build context or an image."
