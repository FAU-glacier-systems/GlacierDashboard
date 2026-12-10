"""Usage statistics from the anonymised nginx log (/var/log/nginx/stats/access-anon.log*, kept one year; the IPs
in it are already shortened, nginx-logs.conf). Prints visits per week, devices, browsers, countries, where visitors
came from, and which glaciers were selected.

    python tools/usage_stats.py [--since 2026-11-01] [--log-dir /var/log/nginx/stats]

Needs read access to the log folder (group adm). A visit is one shortened IP + browser on one day that loaded the
map script and ran the app; known bots, scanners and headless test browsers are left out.

Countries: offline lookup in DB-IP's free country database (CC BY 4.0, "IP Geolocation by DB-IP",
https://db-ip.com), data/geo/dbip-country-lite.csv.gz; nothing is sent anywhere. Get or update it with
    curl -L -o data/geo/dbip-country-lite.csv.gz https://download.db-ip.com/free/dbip-country-lite-YYYY-MM.csv.gz
Glaciers: map3d.js asks for /hit?g=<RGI id>&how=start|pick on each selection (nginx-site.conf), "start" for the
glacier a page opened with (a link), "pick" for one chosen on the map or in the search."""
import argparse
import bisect
import collections
import contextlib
import datetime as dt
import gzip
import io
import ipaddress
import os
import re
import sys
from pathlib import Path
from urllib.parse import parse_qs, unquote

ROOT = Path(__file__).resolve().parent.parent
GEO = ROOT / "data" / "geo" / "dbip-country-lite.csv.gz"
LINE = re.compile(r'(\S+) - - \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d{3}) (\d+) "([^"]*)" "([^"]*)"')
BOT = re.compile(r"bot|crawl|spider|slurp|HeadlessChrome|python|curl|wget|Go-http|zgrab|scan|facebookexternalhit|"
                 r"WhatsApp|Telegram|Slack|Discord|preview|monitor|uptime|censys|inspect|evidence|lightpanda|"
                 # a renderer on Google Cloud (34.x, the Netherlands) that runs the page as "Chrome on Linux aarch64"
                 r"Linux aarch64", re.I)


def read_log(folder, since):
    rows = []
    for f in sorted(os.listdir(folder)):
        if not f.startswith("access-anon.log"):
            continue
        opener = gzip.open if f.endswith(".gz") else open
        with opener(os.path.join(folder, f), "rt", errors="replace") as fh:
            for line in fh:
                m = LINE.match(line)
                if not m:
                    continue
                ip, ts, meth, path, status, size, ref, ua = m.groups()
                t = dt.datetime.strptime(ts.split()[0], "%d/%b/%Y:%H:%M:%S")
                if since and t.date() < since:
                    continue
                rows.append((ip, t, meth, path, ref, ua))
    rows.sort(key=lambda r: r[1])
    return rows


class Countries:
    """IP -> ISO country code from the DB-IP lite CSV (start, end, country)."""

    def __init__(self, path):
        self.tables = {4: ([], [], []), 6: ([], [], [])}
        if not path.is_file():
            self.ok = False
            return
        self.ok = True
        with gzip.open(path, "rt") as fh:
            for line in fh:
                a, b, cc = line.rstrip().split(",")
                lo, hi = ipaddress.ip_address(a), ipaddress.ip_address(b)
                starts, ends, ccs = self.tables[lo.version]
                starts.append(int(lo)); ends.append(int(hi)); ccs.append(cc)

    def __call__(self, ip):
        try:
            a = ipaddress.ip_address(ip)
        except ValueError:
            return "??"
        starts, ends, ccs = self.tables[a.version]
        i = bisect.bisect_right(starts, int(a)) - 1
        return ccs[i] if i >= 0 and int(a) <= ends[i] else "??"


def glacier_names():
    sys.path.insert(0, str(ROOT / "code"))
    with contextlib.redirect_stdout(io.StringIO()):          # dash3d logs to stdout while loading
        from dash3d import config
    return config.GLACIER_NAMES


def device(ua):
    if re.search(r"iPhone|Android.*Mobile|Mobile Safari", ua):
        return "phone"
    return "tablet" if re.search(r"iPad|Android", ua) else "desktop"


def browser(ua):
    for name, pat in (("Edge", "Edg/"), ("Firefox", "Firefox/"), ("Samsung", "SamsungBrowser"), ("Chrome", "Chrome/|CriOS"),
                      ("Safari", "Safari/")):
        if re.search(pat, ua):
            return name
    return "other"


def system(ua):
    for name, pat in (("iOS", "iPhone|iPad"), ("Android", "Android"), ("Windows", "Windows"), ("macOS", "Mac OS X"),
                      ("Linux", "Linux")):
        if re.search(pat, ua):
            return name
    return "other"


def share(counter, total, n=None):
    return ", ".join(f"{k} {v} ({100 * v / total:.0f}%)" for k, v in counter.most_common(n))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--since", type=dt.date.fromisoformat, help="first day (YYYY-MM-DD)")
    ap.add_argument("--log-dir", default="/var/log/nginx/stats")
    args = ap.parse_args()
    rows = read_log(args.log_dir, args.since)
    if not rows:
        sys.exit("no log lines")

    # a visit loaded the map script AND ran the app (Dash callbacks, at least one on every page start): crawlers in
    # data centres posing as Chrome fetch the script but never run it (a third of the "visits" without this)
    ran = {(ip, ua, t.date()) for ip, t, meth, path, ref, ua in rows if path.startswith("/_dash-update-component")}
    visits = {}                                     # (ip, ua, day) -> first time
    for ip, t, meth, path, ref, ua in rows:
        k = (ip, ua, t.date())
        if "/static3d/map3d.js" in path and not BOT.search(ua) and k in ran:
            visits.setdefault(k, t)
    if not visits:
        sys.exit("no visits")
    first_page = {}
    for ip, t, meth, path, ref, ua in rows:
        k = (ip, ua, t.date())
        if k in visits and k not in first_page and meth == "GET" and (path == "/" or path.startswith("/?")):
            first_page[k] = (path, ref)
    n = len(visits)

    print(f"Log {rows[0][1].date()} to {rows[-1][1].date()}: {len(rows)} lines")
    print(f"Visits: {n}, distinct visitors (shortened IP + browser): {len({(k[0], k[1]) for k in visits})}")
    weeks = collections.Counter(f"{d.isocalendar()[0]}-W{d.isocalendar()[1]:02d}" for d in (k[2] for k in visits))
    print("Per week: " + "  ".join(f"{w}: {c}" for w, c in sorted(weeks.items())))
    days = collections.Counter(k[2] for k in visits)
    print("Busiest days: " + ", ".join(f"{d}: {c}" for d, c in days.most_common(5)))
    print()
    print("Devices:  " + share(collections.Counter(device(k[1]) for k in visits), n))
    print("Browsers: " + share(collections.Counter(browser(k[1]) for k in visits), n))
    print("Systems:  " + share(collections.Counter(system(k[1]) for k in visits), n))

    cc = Countries(GEO)
    if cc.ok:
        # ZZ: private addresses (10.x, 192.168.x): from inside a local network, not the internet
        countries = collections.Counter(cc(k[0]).replace("ZZ", "local network") for k in visits)
        print("Countries (IP Geolocation by DB-IP): " + share(countries, n, 15))
    else:
        print(f"Countries: no database at {GEO} (see the docstring)")

    refs = collections.Counter()
    for path, ref in first_page.values():
        host = re.sub(r"^https?://([^/]+).*", r"\1", ref) if ref not in ("-", "") else "none (typed, bookmark, QR, app)"
        refs[host.removeprefix("www.")] += 1
    print("Came from: " + ", ".join(f"{h} {c}" for h, c in refs.most_common(8)))
    print()

    names = glacier_names()
    hits = {"start": collections.Counter(), "pick": collections.Counter()}
    hit_visitors = collections.defaultdict(set)
    for ip, t, meth, path, ref, ua in rows:
        if not path.startswith("/hit?") or BOT.search(ua):
            continue
        q = parse_qs(path.split("?", 1)[1])
        g, how = unquote(q.get("g", [""])[0]), q.get("how", ["pick"])[0]
        if not g.startswith("RGI"):
            continue
        hits["pick" if how != "start" else "start"][g] += 1
        hit_visitors[g].add((ip, ua, t.date()))
    if not any(hits.values()):
        print("Glaciers: no selections logged yet (/hit, since the map started reporting them)")
    else:
        picks = hits["pick"]
        print(f"Glaciers picked on the map or in the search: {sum(picks.values())} times, "
              f"{len(picks)} different glaciers; opened from a link: {sum(hits['start'].values())}")
        for g, c in (picks + hits["start"]).most_common(20):
            print(f"  {c:5d}  {names.get(g) or '(unnamed)':32s} {g}  "
                  f"picked {picks[g]}, from a link {hits['start'][g]}, by {len(hit_visitors[g])} visits")


if __name__ == "__main__":
    main()
