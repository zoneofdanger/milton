#!/usr/bin/env bash
# Build both images as a release does (linux/amd64, from the repository root), without
# pushing or loading them, from a copy of the tracked files with fictional local-only
# files planted in it. Fails when a build fails, or when:
# - a planted file, or any hidden, key, pem, test, node_modules or dist path, is in a
#   build context, even as an empty name-only entry;
# - with every file allowed above the ignore file's "# Never" lines, such a path still
#   gets in (so each of those lines is tested, not just stated);
# - a hidden, key, pem or test path is among an image's application files, or a planted
#   file's text is anywhere in an image;
# - the built CSS keeps a url() the build could not resolve or version, or a theme file
#   the build copies is missing from the image (an ignore file left it out).
set -euo pipefail
# Byte-wise matching: grep then reads binary image files as text, whatever the locale.
export LC_ALL=C

root="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# Interrupted: stop at once (the EXIT trap still removes the temporary copy).
trap 'exit 130' INT TERM
mkdir "$work/repo" "$work/list"
cd "$root"
git ls-files | tar -cf - -T - | tar -xf - -C "$work/repo"
git ls-files packages/theme/public >"$work/theme-public"
cd "$work/repo"

# Stand-ins for an operator's local files. Fictional: none holds a secret.
marker=FICTIONAL_PLANTED_BY_CHECK_IMAGES
planted=(
  # Env, key and other secret-shaped files, in and beside the directories the ignore
  # files name, and in a new place.
  .env
  new-place/.dev.vars
  new-place/secrets.json
  server/.dev.vars
  server/src/.dev.vars
  server/src/.env.local
  server/src/fictional.key
  server/src/TOKEN.KEY
  server/src/secrets.json
  server/scripts/.env
  apps/auth/.dev.vars
  apps/auth/src/.dev.vars
  apps/auth/src/fictional.pem
  apps/auth/src/credentials.json
  apps/auth/scripts/.dev.vars.local
  packages/theme/.env.production
  packages/theme/public/secrets.json
  packages/theme/public/credentials.json
  packages/theme/public/id_rsa
  packages/theme/public/cert.p12
  packages/theme/public/cert.pfx
  packages/theme/public/data.sqlite
  packages/theme/public/env.production
  packages/theme/public/fonts/.DS_Store
  packages/theme/public/fonts/Thumbs.db
  packages/theme/public/fonts/CERT.PEM
  packages/theme/public/fonts/TOKEN.KEY
  packages/theme/public/fonts/fictional.key
  packages/forwarded-client/.dev.vars
  packages/runtime/.dev.vars
  packages/voice/.dev.vars
  packages/voice/src/secrets.json
  # Files of a kind a line names, which only a "# Never" line keeps out: hidden, a test,
  # or under a hidden, key, pem, node_modules or dist directory.
  packages/forwarded-client/.local.ts
  packages/forwarded-client/fictional.test.ts
  packages/runtime/src/.local.ts
  packages/runtime/src/fictional.test.ts
  packages/voice/src/.local.ts
  packages/voice/src/fictional.test.ts
  packages/voice/src/fictional.key
  packages/voice/voice.local.ts
)
for tree in server/src apps/auth/src packages/runtime/src packages/voice/src; do
  for dir in .secrets fictional-dir.key FICTIONAL-DIR.PEM node_modules/pkg dist; do
    planted+=("$tree/$dir/leak.ts")
  done
done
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
# A path with any hidden, key, pem, node_modules or dist component, or a test file.
leaks() { grep -Ei '(^|/)(\.[^/]+|node_modules|dist|[^/]*\.(key|pem))(/|$)|\.test\.ts$' || true; }
# The same in an image's application files, where dist/ holds the built bundles.
image_leaks() { grep -Ei '(^|/)(\.[^/]+|[^/]*\.(key|pem))(/|$)|\.test\.ts$' || true; }

# context <name> <ignore file>: lists the build context that ignore file leaves, using a
# Dockerfile that copies its whole context, beside the ignore file it reads.
context() {
  printf 'FROM scratch\nCOPY . /\n' >"$work/list/$1.Dockerfile"
  cp "$2" "$work/list/$1.Dockerfile.dockerignore"
  docker buildx build -q -f "$work/list/$1.Dockerfile" \
    --output "type=tar,dest=$work/$1-context.tar" . >/dev/null
  tar -tf "$work/$1-context.tar" | grep -v '/$' | sort >"$work/$1-context"
}

# check <name> <Dockerfile> <ignore file> <image app directory> <theme dir copied>=<to>
check() {
  local name=$1 dockerfile=$2 ignore=$3 appdir=$4 copied=$5 before=$failures found
  context "$name" "$ignore"
  found="$(grep -xFf "$work/planted" "$work/$name-context"; leaks <"$work/$name-context")"
  [ -z "$found" ] || fail "$name build context holds: $(sort -u <<<"$found" | tr '\n' ' ')"

  # Everything allowed above the "# Never" lines: those lines alone must keep these out.
  grep -q '^# Never' "$ignore" || fail "$ignore has no '# Never' line"
  sed '/^# Never/i\
!**
' "$ignore" >"$work/$name-open.dockerignore"
  context "$name-open" "$work/$name-open.dockerignore"
  found="$(leaks <"$work/$name-open-context")"
  [ -z "$found" ] || fail "$name: with everything else allowed, the '# Never' lines let in: $(tr '\n' ' ' <<<"$found")"

  docker buildx build --platform linux/amd64 -f "$dockerfile" \
    --output "type=tar,dest=$work/$name-image.tar" . ||
    {
      fail "$name image did not build"
      return
    }
  tar -tf "$work/$name-image.tar" | { grep "^$appdir/[^/]" || true; } | grep -v "/$" >"$work/$name-files" || true
  found="$(image_leaks <"$work/$name-files")"
  [ -z "$found" ] || fail "$name image holds: $(tr '\n' ' ' <<<"$found")"
  local copies
  copies="$(tar -xOf "$work/$name-image.tar" | grep -ac "$marker" || true)"
  [ "$copies" = 0 ] || fail "$name image holds a planted file's text ($copies lines)"

  # Built CSS: each url() is a data: URI or a root-relative URL the build versioned.
  local sheet
  for sheet in $(grep '\.css$' "$work/$name-files"); do
    found="$(tar -xOf "$work/$name-image.tar" "$sheet" | grep -o 'url([^)]*)' |
      grep -Ev "^url\([[:space:]]*[\"']?(data:|/[^\"'()?#[:space:]]*\?v=)" || true)"
    [ -z "$found" ] || fail "$name $sheet has url()s the build left unresolved: $(tr '\n' ' ' <<<"$found")"
  done
  # Each tracked theme file the build copies whole is in the image.
  local from=${copied%%=*} to=${copied#*=}
  found="$(grep "^$from" "$work/theme-public" | sed "s#^$from#$to#" | grep -vxFf "$work/$name-files" || true)"
  [ -z "$found" ] || fail "$name image is missing: $(tr '\n' ' ' <<<"$found")"

  [ "$failures" != "$before" ] ||
    echo "$name: image built; context $(wc -l <"$work/$name-context" | tr -d ' ') files, no planted or hidden file in it or the image"
}

check server server/Dockerfile .dockerignore repo \
  packages/theme/public/=repo/server/public/
check auth apps/auth/Dockerfile apps/auth/Dockerfile.dockerignore app \
  packages/theme/public/fonts/=app/public/fonts/

if [ "$failures" != 0 ]; then exit 1; fi
echo "PASS images: both build, and no planted local file reaches a build context or an image."
