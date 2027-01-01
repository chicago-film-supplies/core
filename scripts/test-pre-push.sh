#!/bin/sh
# What `.githooks/pre-push` does with the refs git gives it. Every arm is a REAL
# `git push` to a throwaway bare repo, because what is being pinned is what GIT puts
# on the hook's stdin. `deno` is stubbed, so nothing below the ref check really runs.
#
# Run: `deno task test:pre-push` (also run by the hook itself).
set -eu

HOOK="$(git rev-parse --show-toplevel)/.githooks/pre-push"
[ -f "$HOOK" ] || { echo "✗ hook not found: $HOOK"; exit 1; }
# This runs inside a real push, whose git environment must not reach the fixture.
unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX

TD="$(mktemp -d)"
trap 'rm -rf "$TD"' EXIT
mkdir -p "$TD/bin" "$TD/hooks"
printf '#!/bin/sh\necho "$*" >>"%s/calls"\n' "$TD" >"$TD/bin/deno"
printf '#!/bin/sh\nexec sh "%s" "$@"\n' "$HOOK" >"$TD/hooks/pre-push"
chmod +x "$TD/bin/deno" "$TD/hooks/pre-push"

git init -q -b main "$TD/repo"
cd "$TD/repo"
git config user.email t@t
git config user.name t
git config commit.gpgsign false
git config core.hooksPath "$TD/hooks"
commit() { echo "$1" >>f; git add f; git commit -qm "$1"; }
commit base
BASE="$(git rev-parse HEAD)"

FAILS=0
eq() {
  if [ "$2" = "$3" ]; then echo "  ✓ $1"; else
    echo "  ✗ $1"; echo "      want: [$2]"; echo "      got:  [$3]"; FAILS=$((FAILS + 1))
  fi
}
remote_is() { rm -rf "$TD/remote"; git clone -q --bare "$TD/repo" "$TD/remote"; } # the remote = HEAD now
at() { git -C "$TD/remote" rev-parse -q --verify "refs/heads/$1" || echo none; }
# judged <command…> — sets EXIT, and RAN: whether the suite was started.
judged() {
  rm -f "$TD/calls"
  set +e
  PATH="$TD/bin:$PATH" "$@" >"$TD/out" 2>&1
  EXIT=$?
  set -e
  if grep -qx 'task test' "$TD/calls" 2>/dev/null; then RAN=ran; else RAN=no; fi
}
push() { judged git push "$@" </dev/null; }

echo "pre-push: the refs"
remote_is
commit mine
MINE="$(git rev-parse HEAD)"
push "$TD/remote" main
eq "a fast-forward ⇒ tested, and it lands" "0 ran $MINE" "$EXIT $RAN $(at main)"
push "$TD/remote" main
eq "nothing to send ⇒ refused, not tested" "1 no" "$EXIT $RAN"
push "$TD/remote" main:new
eq "a new branch ⇒ tested, and it lands" "0 ran $MINE" "$EXIT $RAN $(at new)"
push "$TD/remote" :new
eq "a deletion ⇒ allowed, not tested" "0 no none" "$EXIT $RAN $(at new)"

git reset -q --hard "$BASE"
commit peer
PEER="$(git rev-parse HEAD)"
remote_is
git reset -q --hard "$MINE"
push "$TD/remote" main
eq "behind, and the clone HAS the remote's commit ⇒ refused, not tested" "1 no $PEER" "$EXIT $RAN $(at main)"
push --force "$TD/remote" main
eq "  …but forced ⇒ tested, and it lands" "0 ran $MINE" "$EXIT $RAN $(at main)"

git reset -q --hard "$BASE"
remote_is
git -C "$TD/remote" update-ref refs/heads/main "$(git -C "$TD/remote" -c user.name=t -c user.email=t@t \
  commit-tree 'main^{tree}' -p main -m "only on the remote")"
git reset -q --hard "$MINE"
push "$TD/remote" main
eq "behind, and the clone LACKS it ⇒ refused, not tested" "1 no" "$EXIT $RAN"

judged sh "$HOOK" origin "$TD/remote" </dev/null
eq "run with no stdin ⇒ refused, never a pass" "1 no" "$EXIT $RAN"

[ "$FAILS" -eq 0 ] || { echo "✗ $FAILS pre-push case(s) failed"; exit 1; }
