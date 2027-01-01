#!/usr/bin/env python3
"""only_data.py DIR -- refuse the fetchers' output unless it is data and nothing else.

js/market-data.js and js/cape-data.js run as scripts in every visitor's browser. Each
must be comment lines, one assignment of plain JSON, and (CAPE) one fixed last line.
"""
import json
import os
import sys

LIMIT = 2 * 1024 * 1024
TAIL = ("if (typeof self !== 'undefined' && self.SWR_DATA) "
        "self.SWR_DATA.cape = self.SWR_CAPE.capeAnnual;\n")


def no_constant(name):
    raise ValueError("%s is not a number" % name)


def plain_json(text):
    value = json.loads(text, parse_constant=no_constant)
    if not isinstance(value, dict):
        raise ValueError("not an object")


def check(path, name=None, tail=""):
    with open(path, "rb") as fh:
        raw = fh.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError("too large")
    text = raw.decode("utf-8")
    if name is None:
        return plain_json(text)
    # JavaScript also ends a // comment at these three, Python's split("\n") doesn't.
    if any(c in text for c in "\r\u2028\u2029"):
        raise ValueError("unexpected line ending")
    while text.startswith("//"):
        text = text.partition("\n")[2]
    start, end = "self.%s = " % name, ";\n" + tail
    if not (text.startswith(start) and text.endswith(end)):
        raise ValueError("not a single assignment to self." + name)
    plain_json(text[len(start):-len(end)])


if __name__ == "__main__":
    for file, *how in (("js/market-data.js", "SWR_DATA"), ("js/cape-data.js", "SWR_CAPE", TAIL),
                       ("data/market-data.json",)):
        try:
            check(os.path.join(sys.argv[1], file), *how)
        except (ValueError, OSError, RecursionError) as e:
            sys.exit("FATAL: %s holds something other than data: %s" % (file, e))
