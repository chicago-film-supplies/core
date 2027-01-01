#!/bin/sh
# Materialize the SUBJECT of a hook (the commit being made, or the sha being pushed)
# as a throwaway worktree, so the checks read that and not the shared checkout
# (core#181). Several sessions share this checkout: reading it let a peer's unfinished
# file fail your commit, and your own uncommitted fix hide a broken one.
#
# Ported from `api-cloudrun/scripts/hooks/lib/gate-subject.sh`, which carries the
# history and the measurements. Sourced by hooks that run under `set -e`.

# `git commit` exports GIT_INDEX_FILE to its hooks. Anything run under it would read,
# or stage into, the real commit, so every child starts from this.
GATE_ENV_CLEAN="env -u GIT_INDEX_FILE -u GIT_DIR -u GIT_WORK_TREE \
  -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES \
  -u GIT_COMMON_DIR -u GIT_PREFIX"

# gate_subject_verify <worktree-dir> <main-repo>: is this a usable corpus?
# Both failures it looks for would otherwise pass silently.
gate_subject_verify() {
  # 1. The `.git` marker leads back to the main repo. The citation audits find the
  #    sibling repos through it, and a sibling they cannot find does not fail them.
  _marker="$(cat "$1/.git" 2>/dev/null)" || _marker=""
  _gitdir="${_marker#gitdir: }"
  if [ "${_gitdir%%/.git/worktrees/*}" != "$2" ]; then
    echo "✗ gate worktree: its .git marker resolves to '${_gitdir%%/.git/worktrees/*}', not '$2'." >&2
    return 1
  fi
  # 2. The whole tree arrived. The ratchets read a missing file as a deleted one.
  #    ⚠️ Listed from the SUBJECT, not the checkout's HEAD: a commit that deletes a
  #    top-level directory is complete without it.
  _sparse="$($GATE_ENV_CLEAN git -C "$1" config core.sparseCheckout 2>/dev/null)" || _sparse=""
  if [ "$_sparse" = true ]; then
    echo "✗ gate worktree is a SPARSE checkout, so the ratchets would be undefined." >&2
    return 1
  fi
  for _root in $($GATE_ENV_CLEAN git -C "$1" ls-tree --name-only -d HEAD); do
    if [ ! -d "$1/$_root" ]; then
      echo "✗ gate worktree is missing '$_root/', which its commit carries." >&2
      return 1
    fi
  done
}

# gate_subject_claim_slot <base>: print a worktree path claimed for this process.
#
# The path is one of four FIXED ones because Deno keys its check and lint caches on
# file paths: a new path every time is a cold check every time. The owner's pid is in
# `<slot>.lock/pid`. 🔴 The number in the name is NOT a pid; the workspace's session
# hook read it as one and killed live gates (core#181).
gate_subject_claim_slot() {
  for _n in 0 1 2 3; do
    _slot="$1-$_n"
    if ! mkdir "$_slot.lock" 2>/dev/null; then
      _owner="$(cat "$_slot.lock/pid" 2>/dev/null)" || _owner=""
      if [ -n "$_owner" ]; then
        if kill -0 "$_owner" 2>/dev/null; then continue; fi
      elif [ -z "$(find "$_slot.lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
        continue # no pid yet: a peer between its mkdir and its write
      fi
      # Reclaim by RENAME: only one of two hooks that saw the dead owner can win it.
      # The re-read puts back a lock that was replaced in between.
      _stale="$_slot.lock.stale.$$"
      mv "$_slot.lock" "$_stale" 2>/dev/null || continue
      _again="$(cat "$_stale/pid" 2>/dev/null)" || _again=""
      if [ "$_again" != "$_owner" ]; then
        mv "$_stale" "$_slot.lock" 2>/dev/null || rm -rf "$_stale"
        continue
      fi
      rm -rf "$_stale"
      mkdir "$_slot.lock" 2>/dev/null || continue
    fi
    echo "$$" >"$_slot.lock/pid" || { rm -rf "$_slot.lock"; return 1; }
    printf '%s\n' "$_slot"
    return 0
  done
  printf '%s\n' "$1-$$" # all four are live: slower, never shared
}

# gate_subject_dir <sha>: print the path of a fresh detached worktree at <sha>.
#
# Outside the repo, so that no scan of the checkout finds a second copy of it. Named
# after the MAIN repo, so that linked worktrees share the warm slots.
gate_subject_dir() {
  _top="$(git rev-parse --show-toplevel)" || return 1
  _common="$($GATE_ENV_CLEAN git -C "$_top" rev-parse --path-format=absolute --git-common-dir)" || return 1
  _main="$(dirname "$_common")"
  _tmp="${TMPDIR:-/tmp}"
  _dir="$(gate_subject_claim_slot "${_tmp%/}/cfs-gate-$(basename "$_main")")" || return 1
  rm -rf "$_dir"
  # A crashed hook leaves git's entry for the slot behind, and `add` refuses on it.
  $GATE_ENV_CLEAN git -C "$_top" worktree prune 2>/dev/null || true
  if ! $GATE_ENV_CLEAN git -C "$_top" worktree add --detach --quiet "$_dir" "$1" >&2 ||
    ! gate_subject_verify "$_dir" "$_main"; then
    gate_subject_cleanup "$_dir"
    return 1
  fi
  printf '%s\n' "$_dir"
}

# gate_subject_cleanup <dir>: remove the worktree, then release its slot.
# Only while the slot is this process's: after a release, a peer may hold it.
gate_subject_cleanup() {
  [ -n "$1" ] || return 0
  if [ "$1" = "${1%-$$}" ]; then
    _owner="$(cat "$1.lock/pid" 2>/dev/null)" || _owner=""
    [ "$_owner" = "$$" ] || return 0
  fi
  # `rm -rf` alone would leave the entry in `git worktree list`.
  $GATE_ENV_CLEAN git worktree remove --force "$1" 2>/dev/null || rm -rf "$1"
  $GATE_ENV_CLEAN git worktree prune 2>/dev/null || true
  rm -rf "$1.lock"
}

# gate_report_drift <hook-dir>: called inside the worktree, with the directory the
# running hook came from. The few lines that build the worktree run from a checkout,
# where a peer may be editing them, so say when they were not the committed ones.
# Reports, never blocks: that edit is often the fix.
gate_report_drift() {
  [ -d "$1" ] || return 0
  _drift=""
  for _f in pre-commit pre-push lib/gate-subject.sh; do
    [ -f "$1/$_f" ] && [ -f ".githooks/$_f" ] || continue
    cmp -s "$1/$_f" ".githooks/$_f" || _drift="$_drift $_f"
  done
  [ -z "$_drift" ] || echo "⚠️  The hook that started this differs from the one being judged:$_drift (in $1).
    The checks below are the committed ones. Only the part that set them up is not."
}
