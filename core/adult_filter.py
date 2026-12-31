"""Single source of truth for Savitar's adult-content filter (Python side).

``extension/shared.js`` carries the same lists for the browser side. The two are
compared by ``tests/test_adult_filter.py``, so change both together.

Only the hostname is inspected. Words in a path or query string (a news article
about censorship, for example) never block a page.
"""

from __future__ import annotations

import re
from urllib.parse import urlparse

ADULT_DOMAINS = (
    "beeg.com", "bangbros.com", "cam4.com", "camsoda.com", "cliphunter.com",
    "daftsex.com", "drtuber.com", "empflix.com", "erome.com", "fansly.com",
    "fapello.com", "heavy-r.com", "jerkmate.com", "motherless.com",
    "myfreecams.com", "naughtyamerica.com", "nuvid.com", "realitykings.com",
    "spankwire.com", "sunporno.com", "thisvid.com", "thumbzilla.com",
    "tnaflix.com", "tube8.com", "tubegalore.com", "txxx.com", "youjizz.com",
)

ADULT_TLDS = ("xxx", "porn", "sex", "adult")

# Regular expressions tested against the hostname. They must stay valid in both
# Python and JavaScript. Exclusions: Pornic / Pornichet (French towns),
# XXXLutz (furniture chain); whole-word matching keeps "denudesign" allowed.
ADULT_HOST_PATTERNS = (
    r"porn(?!ic)",
    r"xxx(?!l)",
    r"hentai",
    r"xvideos",
    r"xnxx",
    r"xhamster",
    r"spankbang",
    r"redtube",
    r"brazzers",
    r"chaturbate",
    r"onlyfans",
    r"stripchat",
    r"bongacams",
    r"livejasmin",
    r"rule34",
    r"hanime\.",
    r"missav",
    r"javhd",
    r"(^|[^a-z])nudes?([^a-z]|$)",
    r"(^|[^a-z])erotica?([^a-z]|$)",
)

_HOST_RE = re.compile("|".join(ADULT_HOST_PATTERNS))


def is_adult_url(raw_url: str) -> bool:
    """True when the URL's host is a known or self-declared adult site."""
    if not raw_url or not isinstance(raw_url, str):
        return False
    candidate = raw_url.strip().lower()
    try:
        host = urlparse(candidate).hostname or ""
        if not host and "://" not in candidate:
            # A link pasted without a scheme: "example.com/video"
            host = urlparse("//" + candidate).hostname or ""
    except ValueError:
        return False
    host = host.strip(".")
    if not host:
        return False
    if any(host == d or host.endswith("." + d) for d in ADULT_DOMAINS):
        return True
    if host.rsplit(".", 1)[-1] in ADULT_TLDS and "." in host:
        return True
    return bool(_HOST_RE.search(host))
