#!/bin/sh
# What `.githooks/pre-commit` and `.githooks/pre-push` judge, and what they refuse.
# Every case is a REAL `git commit` or `git push` in a throwaway repo, because what is
# being pinned is what GIT hands a hook: the refs on stdin, the index of a pathspec
# commit, the locks it holds. `deno` is stubbed, so no check really runs; the stub says
# which directory it ran in and fails where `src/state` says "broken".
#
# Run: `deno task test:pre-push` (also run by the pre-push hook itself).
# `sh scripts/test-pre-push.sh <dir>` runs the cases against another copy of the hooks.
set -eu

ROOT="$(git rev-parse --show-toplevel)"
HOOKS="${1:-$ROOT/.githooks}"
[ -f "$HOOKS/pre-push" ] || { echo "✗ hooks not found: $HOOKS"; exit 1; }
REAL_DENO="$(command -v deno)"
# This runs inside a real push. None of its git environment may reach the fixture, and
# nor may the flags that tell a hook it is already inside its worktree.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)
unset CFS_GATE_COMMIT_ACTIVE CFS_GATE_PUSH_ACTIVE CFS_GATE_HOOK_DIR
# A landing's, whose gate runs this; and the session's, which the commit guard reads.
unset CFS_LAND_TOKEN CFS_LAND_PRETEST CFS_MAIN_COMMIT CLAUDECODE

TD="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TD"' EXIT
trap 'exit 1' INT TERM
mkdir -p "$TD/bin" "$TD/tmp" "$TD/ws"
# Its own TMPDIR, so that the slots here are never the ones real hooks use.
export TMPDIR="$TD/tmp" TD
cat >"$TD/bin/deno" <<'STUB'
#!/bin/sh
echo "$PWD|$*" >>"$TD/calls"
# `commit-msg` runs in the checkout by design, so it is not part of what is judged.
case "$*" in *check-commit-msg*) exit 0 ;; esac
if [ -f "$TD/during" ]; then mv "$TD/during" "$TD/during.now" && sh "$TD/during.now"; fi
if grep -q broken src/state; then echo "stub: src/state is broken"; exit 1; fi
case "$*" in *generate-api-docs*) cp src/api API.md && cp src/api API.json ;; esac
STUB
chmod +x "$TD/bin/deno"
export PATH="$TD/bin:$PATH"

# Named `core`, as the slots and the inbound audit take the repo's name from it.
REPO="$TD/ws/core"
git init -q -b main "$REPO"
cd "$REPO"
git config user.email t@t
git config user.name t
git config commit.gpgsign false
git config core.hooksPath "$REPO/.githooks"
mkdir src extra
cp -R "$HOOKS" .githooks
echo good >src/state
echo v1 | tee src/api API.md >API.json
echo x >extra/x
echo '.claude/worktrees/' >.gitignore
git add -A
git commit -q --no-verify -m base
BASE="$(git rev-parse HEAD)"

FAILS=0
eq() {
  if [ "$2" = "$3" ]; then echo "  ✓ $1"; else
    echo "  ✗ $1"; echo "      want: [$2]"; echo "      got:  [$3]"; FAILS=$((FAILS + 1))
    sed 's/^/      | /' "$TD/out"
  fi
}
back_to() { git reset -q --hard "$1"; git clean -qfd; }
quick() { echo "$1" >>f; git add f; git commit -q --no-verify -m "$1"; } # not a case: no hook
remote_is() { rm -rf "$TD/remote"; git clone -q --bare "$REPO" "$TD/remote"; } # the remote = HEAD now
at() { git -C "$TD/remote" rev-parse -q --verify "refs/heads/$1" || echo none; }
# judged <command…>: sets EXIT, and RAN to where the checks ran: `gate`, `checkout` or `no`.
judged() {
  rm -f "$TD/calls"
  touch "$TD/calls"
  EXIT=0
  "$@" >"$TD/out" 2>&1 </dev/null || EXIT=$?
  RAN=no
  _in="$(sed -n 's/|task .*//p' "$TD/calls" | sort -u)"
  case "$_in" in
  '') ;;
  "$TD"/tmp/cfs-gate-core-[0-3]) RAN=gate ;;
  *) RAN=checkout ;;
  esac
}
push() { judged git push "$@"; }

echo "pre-push: the refs"
remote_is
quick mine
MINE="$(git rev-parse HEAD)"
push "$TD/remote" main
eq "a fast-forward ⇒ tested, and it lands" "0 gate $MINE" "$EXIT $RAN $(at main)"
push "$TD/remote" main
eq "nothing to send ⇒ refused, not tested" "1 no" "$EXIT $RAN"
push "$TD/remote" main:new
eq "a new branch ⇒ tested, and it lands" "0 gate $MINE" "$EXIT $RAN $(at new)"
push "$TD/remote" :new
eq "a deletion ⇒ allowed, not tested" "0 no none" "$EXIT $RAN $(at new)"

back_to "$BASE"
quick peer
PEER="$(git rev-parse HEAD)"
remote_is
back_to "$MINE"
push "$TD/remote" main
eq "behind, and the clone HAS the remote's commit ⇒ refused, not tested" "1 no $PEER" "$EXIT $RAN $(at main)"
push --force "$TD/remote" main
eq "  …but forced ⇒ tested, and it lands" "0 gate $MINE" "$EXIT $RAN $(at main)"

back_to "$BASE"
remote_is
git -C "$TD/remote" update-ref refs/heads/main "$(git -C "$TD/remote" -c user.name=t -c user.email=t@t \
  commit-tree 'main^{tree}' -p main -m "only on the remote")"
back_to "$MINE"
push "$TD/remote" main
eq "behind, and the clone LACKS it ⇒ refused, not tested" "1 no" "$EXIT $RAN"

judged sh .githooks/pre-push origin "$TD/remote"
eq "run with no stdin ⇒ refused, never a pass" "1 no" "$EXIT $RAN"

back_to "$BASE"
remote_is
quick one
git branch -f other
quick two
push "$TD/remote" main other
eq "two commits in one push ⇒ refused, not tested" "1 no none" "$EXIT $RAN $(at other)"
git tag -f -a -m t same >/dev/null
push "$TD/remote" main same
eq "a branch and a tag on one commit ⇒ tested, and they land" "0 gate" "$EXIT $RAN"

echo "pre-push: the subject"
back_to "$BASE"
remote_is
quick good
GOOD="$(git rev-parse HEAD)"
echo broken >src/state
push "$TD/remote" main
eq "good commit, broken checkout ⇒ passes" "0 gate $GOOD" "$EXIT $RAN $(at main)"
git commit -qam bad --no-verify
BAD="$(git rev-parse HEAD)"
echo good >src/state
push "$TD/remote" main
eq "broken commit, its fix uncommitted ⇒ refused" "1 gate $GOOD" "$EXIT $RAN $(at main)"
back_to "$GOOD"
push "$TD/remote" "$BAD:refs/heads/x"
eq "a broken sha that is not checked out ⇒ refused" "1 gate none" "$EXIT $RAN $(at x)"

back_to "$BASE"
remote_is
quick tested
echo "git -C '$REPO' commit -q --no-verify --allow-empty -m late" >"$TD/during"
push "$TD/remote" main
eq "the branch moves during the checks ⇒ refused" "1 gate $BASE" "$EXIT $RAN $(at main)"

back_to "$BASE"
remote_is
git worktree add -q -b wt .claude/worktrees/wt
cd .claude/worktrees/wt
quick linked
push "$TD/remote" wt
eq "from a linked worktree ⇒ tested, in the main repo's slot" "0 gate $(git rev-parse HEAD)" "$EXIT $RAN $(at wt)"
echo v2 >src/api
judged git commit -qm linked -- src/api
eq "  …and a commit there gets its API docs" "0 gate v2" "$EXIT $RAN $(git show HEAD:API.md)"
cd "$REPO"

echo "pre-commit: the subject"
back_to "$BASE"
echo broken >src/state
echo v2 >src/api
echo peer >peer
git add peer
judged git commit -qm good -- src/api
eq "good commit, broken checkout ⇒ passes, with its API docs" "0 gate v2 v2" \
  "$EXIT $RAN $(git show HEAD:API.md) $(git show HEAD:API.json)"
eq "  …a peer's staged file stays out of it, and staged" "src/api A  peer" \
  "$(git show --name-only --format= HEAD | grep -v API) $(git status --short peer)"
eq "  …and the docs are left clean" "" "$(git status --short API.md API.json)"

back_to "$BASE"
echo broken >src/state
git add src/state
echo good >src/state
judged git commit -qm bad
eq "broken commit, its fix unstaged ⇒ refused" "1 gate $BASE" "$EXIT $RAN $(git rev-parse HEAD)"

back_to "$BASE"
echo v3 >src/api
git add src/api
cat >"$TD/during" <<EOF
git -C '$REPO' update-ref HEAD "\$(git -C '$REPO' commit-tree 'HEAD^{tree}' -p HEAD -m late)"
EOF
judged git commit -qm mine
eq "HEAD moves during the checks ⇒ refused, and no docs staged" "1 gate src/api" \
  "$EXIT $RAN $(git diff --cached --name-only)"

back_to "$BASE"
quick first
judged git commit -q --amend -m amended
eq "an amend ⇒ passes" "0 gate amended" "$EXIT $RAN $(git log -1 --format=%s)"
back_to "$BASE"
git checkout -q -b side
quick ours
git checkout -q main
quick theirs
git merge -q side >/dev/null 2>&1 || true
echo merged >f
git add f
judged git commit -qm merged
eq "a conflicted merge, finished ⇒ passes" "0 gate 2" "$EXIT $RAN $(git show -s --format=%p HEAD | wc -w | tr -d ' ')"
back_to "$BASE"
git rm -rq extra
judged git commit -qm "drop extra"
eq "a commit that deletes a top-level directory ⇒ passes" "0 gate" "$EXIT $RAN"

echo "the committed hook is the one that runs"
back_to "$BASE"
for h in pre-commit pre-push; do
  grep -v 'deno task' "$REPO/.githooks/$h" >"$TD/h" || true
  sed 's/^  deno publish.*/  true || {/' "$TD/h" >".githooks/$h"
done
echo y >g
git add g
judged git commit -qm g -- g
eq "checks removed from the checkout's pre-commit ⇒ still run" "0 gate" "$EXIT $RAN"
remote_is
judged git push "$TD/remote" main:y
eq "checks removed from the checkout's pre-push ⇒ still run" "0 gate" "$EXIT $RAN"
back_to "$BASE"
rm -rf .githooks/lib
echo y >g
git add g
judged git commit -qm g -- g
eq "the library is missing ⇒ the commit is refused, nothing runs" "1 no" "$((EXIT > 0)) $RAN"
git branch -f z "$MINE"
judged git push "$TD/remote" z
eq "  …and so is the push" "1 no none" "$((EXIT > 0)) $RAN $(at z)"
back_to "$BASE"

echo "a push by hand respects cfs-land's lock"
back_to "$BASE"
remote_is
git -C "$TD/remote" update-ref refs/heads/beta "$BASE"
quick locked
LOCKED="$(git rev-parse HEAD)"
# fd 7 holds the lock the way a landing's fd 9 does: a new open of the file conflicts.
exec 7>>.git/cfs-land.lock
if command -v flock >/dev/null 2>&1; then flock -n 7; else lockf -s -t 0 7; fi
printf 'theirs\npid 1\n' >.git/cfs-land.holder
push "$TD/remote" HEAD:beta
eq "lock held by another ⇒ refused, not tested" "1 no $BASE" "$EXIT $RAN $(at beta)"
eq "  …naming cfs-land" "1" "$(grep -c 'cfs-land <sha>' "$TD/out")"
export CFS_LAND_TOKEN=stale
push "$TD/remote" HEAD:beta
eq "  …and so is another landing's token" "1 no" "$EXIT $RAN"
unset CFS_LAND_TOKEN
push "$TD/remote" HEAD:unrelated
eq "lock held, but the push is not to beta ⇒ tested, and it lands" "0 gate $LOCKED" "$EXIT $RAN $(at unrelated)"
export CFS_LAND_PRETEST=1
push "$TD/remote" HEAD:beta
eq "CFS_LAND_PRETEST on a real push ⇒ refused" "1 no $BASE" "$EXIT $RAN $(at beta)"
unset CFS_LAND_PRETEST
export CFS_LAND_TOKEN=theirs
push "$TD/remote" HEAD:beta
eq "lock held by us ⇒ tested, and it lands" "0 gate $LOCKED" "$EXIT $RAN $(at beta)"
unset CFS_LAND_TOKEN
exec 7>&-
rm -f .git/cfs-land.holder
quick freed
push "$TD/remote" HEAD:beta
eq "lock free, its file left behind ⇒ tested, and it lands" "0 gate $(git rev-parse HEAD)" "$EXIT $RAN $(at beta)"
rm -f .git/cfs-land.lock

echo "the commit guard"
back_to "$BASE"
export CLAUDECODE=1
echo y >g
git add g
judged git commit -qm g
eq "code in the main checkout ⇒ refused, not checked" "1 no $BASE" "$EXIT $RAN $(git rev-parse HEAD)"
export CFS_MAIN_COMMIT=1
judged git commit -qm g
unset CFS_MAIN_COMMIT
eq "  …CFS_MAIN_COMMIT=1 ⇒ allowed" "0 gate" "$EXIT $RAN"
echo doc >n.md
git add n.md
judged git commit -qm doc
eq "markdown only ⇒ allowed" "0 gate" "$EXIT $RAN"
git worktree add -q -b guard .claude/worktrees/guard
cd .claude/worktrees/guard
echo z >h
git add h
judged git commit -qm h
eq "code in a linked worktree ⇒ allowed" "0 gate" "$EXIT $RAN"
cd "$REPO"
unset CLAUDECODE
back_to "$BASE"

eq "no gate worktree or lock is left behind" "" "$(ls "$TD/tmp")"

echo "the gate library"
if [ -f .githooks/lib/gate-subject.sh ]; then
  . ./.githooks/lib/gate-subject.sh
  says() { if "$@" >"$TD/out" 2>&1; then echo yes; else echo no; fi; }
  DIR="$(gate_subject_dir "$BASE")"
  eq "a whole worktree is accepted" yes "$(says gate_subject_verify "$DIR" "$REPO")"
  eq "one that belongs to another repo is refused" no "$(says gate_subject_verify "$DIR" /elsewhere)"
  git config core.sparseCheckout true
  eq "a sparse one is refused" no "$(says gate_subject_verify "$DIR" "$REPO")"
  git config --unset core.sparseCheckout
  eq "a slot with a live owner ⇒ the next one" "$TD/tmp/s-1" \
    "$(mkdir "$TD/tmp/s-0.lock" && echo $$ >"$TD/tmp/s-0.lock/pid" && gate_subject_claim_slot "$TD/tmp/s")"
  sleep 0 & DEAD=$!
  wait "$DEAD"
  echo "$DEAD" >"$TD/tmp/s-0.lock/pid"
  eq "a slot with a dead owner ⇒ reclaimed" "$TD/tmp/s-0 $$" \
    "$(gate_subject_claim_slot "$TD/tmp/s") $(cat "$TD/tmp/s-0.lock/pid")"
  rm -rf "$TD/tmp/s-0.lock" && mkdir "$TD/tmp/s-0.lock"
  eq "a slot still being claimed ⇒ left alone" "$TD/tmp/s-2" "$(gate_subject_claim_slot "$TD/tmp/s")"
  echo 1 >"$DIR.lock/pid"
  gate_subject_cleanup "$DIR"
  eq "a slot a peer now holds is not cleaned up" yes "$(says test -d "$DIR")"
  echo $$ >"$DIR.lock/pid"
  gate_subject_cleanup "$DIR"
  eq "  …and one's own is" no "$(says test -e "$DIR")"
else
  eq "the library exists" yes no
fi

# core#162, with the real audit and the real deno: whose files does it look in when it
# runs from a linked worktree? `\140` is a backtick, spelled so because this repo's own
# citation audit reads this file.
echo "inbound citations, from a linked worktree"
back_to "$BASE"
for n in 1 2 3 4 5; do echo x >"src/f$n.ts"; done
git add -A
git commit -q --no-verify -m files
git worktree add -q -b cut .claude/worktrees/cut
echo x >src/f6.ts
git add -A
git commit -q --no-verify -m "after the cut"
git update-ref refs/remotes/origin/HEAD HEAD
for s in manager templates; do
  mkdir "$TD/ws/$s"
  for n in 1 2 3 4 5 6; do printf 'See \140core/src/f%s.ts\140.\n' "$n"; done >"$TD/ws/$s/CLAUDE.md"
done
cd .claude/worktrees/cut
inbound() {
  judged "$REAL_DENO" run --no-lock --allow-read --allow-run=git "$ROOT/scripts/audit-inbound-citations.ts"
}
inbound
eq "a branch that is only behind ⇒ passes" "0 1" "$EXIT $(grep -c '12 citation(s).*0 broken' "$TD/out")"
rm src/f3.ts
inbound
eq "a branch that deleted a cited file ⇒ exit 2, naming it" "2 CLAUDE.md:3  core/src/f3.ts" \
  "$EXIT $(grep -o 'CLAUDE.md:.*' "$TD/out" | sort -u)"

[ "$FAILS" -eq 0 ] || { echo "✗ $FAILS hook case(s) failed"; exit 1; }
