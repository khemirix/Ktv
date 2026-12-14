# Rollback: Tunisia Movies implementation

This document records the exact pre-implementation state of the Khemirix TV
repository and how to restore it. It was created **before** any Tunisia Movies
code or data was added.

## Baseline state

| Item | Value |
|---|---|
| Repository | `khemirix/Ktv` |
| Remote | `https://github.com/khemirix/Ktv.git` |
| Original branch | `main-ktv` |
| Original HEAD commit | `0b12542457d610dca81a38ed0ed21b4212879f33` |
| Original HEAD subject | `fix: pass release year to resolver search API` |
| Working tree at checkpoint | Clean (no uncommitted or untracked files) |
| Checkpoint branch | `checkpoint/before-tunisia-movies` |
| Checkpoint tag | `before-tunisia-movies` |
| Checkpoint commit | `0b12542457d610dca81a38ed0ed21b4212879f33` (the original `main-ktv` HEAD) |

The checkpoint branch was created from the original HEAD without changing any
code. This rollback document is the only commit added on top of that baseline,
so the branch tip is the baseline commit plus this document. The
`before-tunisia-movies` tag points at the baseline commit itself.

## What the checkpoint contains

- The complete `main-ktv` tree at `0b12542457d610dca81a38ed0ed21b4212879f33`:
  website, Movies, Series, Live TV, player stack, Live TV proxy, tests, and
  documentation.
- The `index1.html` file exactly as it was (it must never be modified).
- No Tunisia data file, no Tunisia JavaScript, and no Tunisia player changes.
- This rollback document on the checkpoint branch tip.

The Tunisia implementation is intentionally **not** part of the checkpoint.

## Restore the exact pre-implementation state

Fetch the checkpoint first:

```powershell
git fetch origin
git switch main-ktv
git log --oneline -5
```

Identify the Tunisia implementation commit(s) on `main-ktv` (the commit(s)
that add `data/tunisia-movies.json`, `js/tunisia.js`, and the Tunisia report).
Then use `git revert` — this preserves history and is safe for a shared branch:

```powershell
# Replace <impl-sha> with the Tunisia implementation commit hash.
git revert <impl-sha>
git push origin main-ktv
```

If the implementation was split across several commits, revert them newest
first or use a range:

```powershell
git revert --no-commit <oldest-impl-sha>^..<newest-impl-sha>
git commit -m "revert: Tunisia Movies implementation"
git push origin main-ktv
```

### Restore only `index.html`

If only the website shell must be recovered:

```powershell
git restore --source=0b12542457d610dca81a38ed0ed21b4212879f33 -- index.html
```

Or write a copy without touching the working tree:

```powershell
git show 0b12542457d610dca81a38ed0ed21b4212879f33:index.html > index.html.restored
```

### Restore the whole tree from the checkpoint branch

To inspect or recover the baseline in a separate branch (recommended; it does
not disturb unrelated work on `main-ktv`):

```powershell
git switch -c restore/before-tunisia origin/checkpoint/before-tunisia-movies
```

The baseline code is also available directly at the tag:

```powershell
git switch --detach before-tunisia-movies
```

Use `git switch main-ktv` to return afterwards.

### Recover individual files without deleting unrelated work

Restore a tracked file from the baseline:

```powershell
git restore --source=0b12542457d610dca81a38ed0ed21b4212879f33 -- path/to/file
```

Remove only the files added by the Tunisia implementation:

```powershell
git rm data/tunisia-movies.json js/tunisia.js TUNISIA_MOVIES_IMPLEMENTATION_REPORT.md
git commit -m "chore: remove Tunisia Movies additions"
```

Do **not** run `git clean -fdx`, `git reset --hard`, or force-push as a routine
rollback. Those commands can delete unrelated user work or rewrite shared
history. `git revert` and targeted `git restore` are the intended mechanisms.

## Notes

- The Live TV player, Live TV API/proxy, deployment configuration, Movies and
  Series playback, and `index1.html` are not part of the Tunisia change. If a
  rollback is needed, they should be untouched by the revert.
- The supplied movie list remains in the repository only if it was committed by
  the Tunisia implementation. Removing that commit (via revert) removes it from
  the branch tip while keeping it recoverable in Git history.
- The authoritative checkpoint is the remote branch and tag listed above. Verify
  them with:

```powershell
git ls-remote --heads origin checkpoint/before-tunisia-movies
git ls-remote --tags origin before-tunisia-movies
```
