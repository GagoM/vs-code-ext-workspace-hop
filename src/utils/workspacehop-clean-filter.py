#!/usr/bin/env python3
"""
WorkspaceHop git clean filter.

Reads .vscode/settings.json from stdin and writes it to stdout without the
colour keys WorkspaceHop manages, so git never sees per-window colours while
the working copy keeps them. Git runs this whenever it compares or stages the
file; the path is passed as the first argument (%f).

The one rule: never make the file look different for any reason other than a
real edit. A cleaned file that differs from the index by even one space shows
up as a modification with no visible diff, and git then refuses to checkout,
stash or rebase. So:

 1. No managed key in the file -> output the input bytes untouched.
 2. Otherwise cut the keys out of the text. The JSON is never re-serialized,
    so indentation, one-line arrays, comments, line endings, BOM and the
    trailing newline all survive.
 3. If what remains matches the version in git's index apart from whitespace
    and managed keys, output the index version itself. This covers files
    whose spacing VS Code changed while writing, and repositories where
    somebody committed the colours.

Anything unexpected (invalid JSON, encoding) passes through unchanged so git
is never blocked.
"""
import json
import re
import subprocess
import sys

COLORS_KEY = "workbench.colorCustomizations"

MANAGED_KEYS = frozenset([
    "titleBar.activeBackground",
    "titleBar.inactiveBackground",
    "titleBar.activeForeground",
    "titleBar.inactiveForeground",
    "activityBar.background",
    "activityBar.foreground",
    "activityBar.inactiveForeground",
    "statusBar.background",
    "statusBarItem.warningBackground",
])

# JSON with comments, as VS Code writes and accepts it.
TOKEN = re.compile(
    r'(?P<space>\s+)'
    r'|(?P<comment>//[^\n]*|/\*.*?\*/)'
    r'|(?P<string>"(?:[^"\\\n]|\\.)*")'
    r'|(?P<punct>[{}\[\]:,])'
    r'|(?P<scalar>[^\s{}\[\]:,"/]+)',
    re.DOTALL,
)


class Member:
    """One `"name": value` pair; start/end are offsets into the text."""

    def __init__(self, name, start, value, end):
        self.name = name
        self.start = start
        self.value = value  # index of the value's first token
        self.end = end


def tokenize(text):
    """Return [(kind, text, start, end)], raising ValueError on bad input."""
    tokens = []
    pos = 0
    while pos < len(text):
        m = TOKEN.match(text, pos)
        if not m:
            raise ValueError("unexpected character")
        tokens.append((m.lastgroup, m.group(), m.start(), m.end()))
        pos = m.end()
    return tokens


def significant(tokens):
    return [t for t in tokens if t[0] not in ("space", "comment")]


def skip_value(tokens, i):
    """Return the index just past the value that starts at token i."""
    if tokens[i][1] not in ("{", "["):
        if tokens[i][0] not in ("string", "scalar"):
            raise ValueError("expected a value")
        return i + 1
    depth = 0
    while True:
        if tokens[i][1] in ("{", "["):
            depth += 1
        elif tokens[i][1] in ("}", "]"):
            depth -= 1
        i += 1
        if depth == 0:
            return i


def members(tokens, i):
    """Return the members of the object that opens at token i."""
    if tokens[i][1] != "{":
        raise ValueError("expected an object")
    i += 1
    found = []
    while tokens[i][1] != "}":
        if tokens[i][0] != "string" or tokens[i + 1][1] != ":":
            raise ValueError("expected a property")
        end = skip_value(tokens, i + 2)
        found.append(Member(json.loads(tokens[i][1]), tokens[i][2], i + 2, tokens[end - 1][3]))
        i = end
        if tokens[i][1] == ",":
            i += 1
        elif tokens[i][1] != "}":
            raise ValueError("expected a comma")
    return found


def cuts_for(text, tokens, siblings, drop):
    """Return the (start, end) ranges that remove the members in `drop`."""
    cuts = []
    kept_before = False
    for i, member in enumerate(siblings):
        if member not in drop:
            kept_before = True
            continue
        after = next((t for t in tokens if t[2] >= member.end and t[0] not in ("space", "comment")), None)
        comma_after = after if after and after[1] == "," else None

        if not kept_before:
            # Nothing stays before it: also take the comma and space after it.
            if i + 1 < len(siblings):
                end = siblings[i + 1].start
            else:
                end = comma_after[3] if comma_after else member.end
            cuts.append((member.start, end))
            continue

        # VS Code inserts a property as `,<newline>"name": value` right after
        # the previous value. Cutting the same range undoes that exactly.
        previous = siblings[i - 1]
        between = [t for t in tokens if previous.end <= t[2] < member.start]
        if not any(t[0] == "comment" for t in between):
            cuts.append((previous.end, member.end))
            continue

        # A comment in between describes the previous property, so keep it and
        # remove only one comma: the one after this member, or if this is the
        # last member, the one before it.
        comma_before = next(t for t in between if t[1] == ",")
        start = max(len(text[:member.start].rstrip()), comma_before[3])
        if comma_after:
            cuts.append((start, comma_after[3]))
        else:
            cuts.append((comma_before[2], comma_before[3]))
            cuts.append((start, member.end))
    return cuts


def apply_cuts(text, cuts):
    """Remove the given ranges, which may touch or overlap."""
    out = []
    pos = 0
    for start, end in sorted(cuts):
        if start > pos:
            out.append(text[pos:start])
        pos = max(pos, end)
    out.append(text[pos:])
    return "".join(out)


def strip_colors(text):
    """Cut managed keys out of the text.

    Returns (new_text, removed). An empty colour object is dropped too, but
    does not count as removed.
    """
    all_tokens = tokenize(text)
    tokens = significant(all_tokens)
    if not tokens:
        return text, False
    cuts = []
    removed = False
    try:
        top = members(tokens, 0)
        drop = []
        for member in top:
            if member.name != COLORS_KEY or tokens[member.value][1] != "{":
                continue
            colors = members(tokens, member.value)
            managed = [c for c in colors if c.name in MANAGED_KEYS]
            removed = removed or bool(managed)
            if len(managed) == len(colors):
                drop.append(member)
            else:
                cuts += cuts_for(text, all_tokens, colors, managed)
        cuts += cuts_for(text, all_tokens, top, drop)
    except IndexError:
        raise ValueError("unexpected end of file")

    return apply_cuts(text, cuts), removed


def fingerprint(text):
    """The text's content without whitespace, for comparing two versions."""
    return [t[1].rstrip() for t in tokenize(text) if t[0] != "space"]


def index_version(path):
    """Return the bytes git has in its index for `path`, or None."""
    try:
        result = subprocess.run(
            ["git", "cat-file", "blob", ":" + path],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout if result.returncode == 0 else None


def clean(raw, path):
    try:
        text = raw.decode("utf-8")
        bom = "\ufeff" if text.startswith("\ufeff") else ""
        stripped, removed = strip_colors(text[len(bom):])
    except ValueError:
        return raw
    if not removed:
        return raw

    committed = index_version(path)
    if committed is not None:
        try:
            base, _ = strip_colors(committed.decode("utf-8-sig"))
            if fingerprint(base) == fingerprint(stripped):
                return committed
        except ValueError:
            pass
    return (bom + stripped).encode("utf-8")


def main():
    # Raw bytes on both ends: text mode would translate line endings on Windows.
    path = sys.argv[1] if len(sys.argv) > 1 else ".vscode/settings.json"
    sys.stdout.buffer.write(clean(sys.stdin.buffer.read(), path))


if __name__ == "__main__":
    main()
