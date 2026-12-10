"""Flask routes for map3d.js: its static files, terrain tiles, the bedrock and ice of the glaciers in view, and the
peak list for the search."""
import gzip
import hashlib
import json
import os
import time

import numpy as np
from flask import Blueprint, Response, abort, request, send_from_directory
from werkzeug.security import safe_join

from . import config

from .colours import VAR_STYLE
from .store import DATA_VERSION, GLACIER_IDS, GLACIERS
from .terrain import DEM_MAXZOOM, TERRAIN_VERSION, coarse_terrain, merged_terrain, tile_served

ASSETS3D_DIR = config.CODE_DIR / "assets3d"
MAPLIBRE = "vendor/maplibre-gl-6.18.0"

bp = Blueprint("api3d", __name__)


# The peaks for the search (config.PEAKS), loaded by map3d.js only when the search is first used, so the page
# itself does not grow: [id, name, elevation (m, or null), its other names (" / ", or ""), camera [lon, lat, m],
# point looked at [lon, lat, m], name of the glacier looked at, label score (0: no label on the map)]. Gzipped once; the URL holds a hash of the list,
# so browsers and nginx may keep it for a week.
_PEAKS = gzip.compress(json.dumps(
    [[p["id"], p["name"], p["ele"], " / ".join(p["alt"]), [round(v, 4) for v in p["cam"][:2]] + [p["cam"][2]],
      [round(v, 4) for v in p["look"][:2]] + [p["look"][2]], config.GLACIER_NAMES.get(p["glacier"], ""),
      p["score"] if p["label"] else 0]
     for p in config.PEAKS], ensure_ascii=False, separators=(",", ":")).encode(), compresslevel=9, mtime=0)
PEAKS_URL = f"/api3d/peaks/{hashlib.sha1(_PEAKS).hexdigest()[:10]}.json"

# The version of what is deployed: a hash of the code, assets and peak list, the same in every worker. A page
# carries the one it was built with (layout.py); map3d.js compares it with /api3d/version and asks the visitor to
# reload once a restart brought new code, instead of failing on callbacks that no longer exist.
_h = hashlib.sha1(_PEAKS + DATA_VERSION.encode())         # new data: a new version too
for _f in sorted(p for p in config.CODE_DIR.rglob("*") if p.suffix in (".py", ".js", ".css") and p.is_file()):
    _h.update(str(_f.relative_to(config.CODE_DIR)).encode() + _f.read_bytes())
BUILD = _h.hexdigest()[:12]
STARTED = time.time()


def _ids_arg():
    """ids=K:stride,K:stride,... -> [(rgi, stride)]. K is the glacier's index in GLACIER_IDS (keeps the URL
    short enough for nginx with hundreds of glaciers in view); the stride (1, 2, 4, 8) is the level of detail."""
    out = []
    for item in request.args.get("ids", "").split(","):
        k, _, s = item.partition(":")
        if not k.isdigit() or int(k) >= len(GLACIER_IDS) or s not in ("1", "2", "4", "8"):
            abort(400)
        out.append((GLACIER_IDS[int(k)], int(s)))
    if not out or len(out) > 400:
        abort(400)
    return out


def _binary(chunks, level=3):
    data = gzip.compress(b"".join(chunks), compresslevel=level)
    return Response(data, mimetype="application/octet-stream",
                    headers={"Content-Encoding": "gzip", "Cache-Control": "public, max-age=86400"})


@bp.route("/static3d/<path:name>")
def static3d(name):
    # fixed per URL: MapLibre's path holds its version, our files are asked for with the build (?v=). A file
    # changed since this process started is not what that build was made from: browsers keep it a minute only.
    path = safe_join(str(ASSETS3D_DIR), name)                 # None for a path leaving the folder
    fixed = name.startswith("vendor/") or (request.args.get("v") == BUILD and path is not None
                                            and os.path.isfile(path) and os.path.getmtime(path) < STARTED)
    return send_from_directory(ASSETS3D_DIR, name, max_age=31536000 if fixed else 60)


@bp.route("/api3d/terrain/<version>/<int:z>/<int:x>/<int:y>.webp")
def api_terrain(version, z, x, y):
    if version != TERRAIN_VERSION or not (0 <= z <= DEM_MAXZOOM and 0 <= x < 2 ** z and 0 <= y < 2 ** z):
        abort(404)
    # outside the Alps: coarse terrain only, so the whole world is never fetched and stored (terrain.py)
    data = merged_terrain(z, x, y) if tile_served(z, x, y) else coarse_terrain(z, x, y)
    return Response(data, mimetype="image/webp", headers={"Cache-Control": "public, max-age=604800"})


@bp.route("/api3d/version")
def api_version():
    return Response(BUILD, mimetype="text/plain", headers={"Cache-Control": "no-store"})   # not cached by nginx


@bp.route("/api3d/peaks/<version>.json")
def api_peaks(version):
    if f"/api3d/peaks/{version}.json" != PEAKS_URL:
        abort(404)
    return Response(_PEAKS, mimetype="application/json",
                    headers={"Content-Encoding": "gzip", "Cache-Control": "public, max-age=604800"})


@bp.route("/api3d/beds")
def api_beds():
    """Bedrock of several glaciers (every stride-th cell), concatenated in the order asked.

    enc=d16 (map3d.js): per glacier the heights in decimetres as uint16 differences from the cell before (row
    after row, the first from 0, modulo 2**16), which gzip packs to about 55% of float32: the most of a first
    visit after the terrain. 5 cm at most off, never visible. Without it float32, for pages from before."""
    ids = _ids_arg()
    if request.args.get("enc") != "d16":
        return _binary([np.ascontiguousarray(GLACIERS[i].topg[::s, ::s], dtype="<f4").tobytes() for i, s in ids])
    chunks = []
    for i, s in ids:
        dm = np.clip(np.round(np.asarray(GLACIERS[i].topg[::s, ::s], np.float64).ravel() * 10), 0, 65535)
        chunks.append((np.diff(dm.astype(np.int64), prepend=0) & 0xFFFF).astype("<u2").tobytes())
    return _binary(chunks, level=6)                       # kept by nginx: compressed once per URL


@bp.route("/api3d/frames")
def api_frames():
    """Ice of several glaciers for one scenario/year: per glacier thickness (uint16, dm) and, unless the
    property is the thickness, the quantised property (uint8, padded to an even length)."""
    ids = _ids_arg()
    scenario, var = request.args.get("scenario"), request.args.get("var")
    try:
        year = int(request.args.get("year", ""))
    except ValueError:
        abort(400)
    if scenario not in config.SCENARIO_TO_IDX or var not in VAR_STYLE or not config.YEARS[0] <= year <= config.YEARS[-1]:
        abort(400)
    si, yi = config.SCENARIO_TO_IDX[scenario], year - config.YEARS[0]
    chunks = []
    for i, s in ids:
        g = GLACIERS[i]
        chunks.append(np.ascontiguousarray(g.slice("thk", si, yi)[::s, ::s], dtype="<u2").tobytes())
        if var != "thk":
            p = np.ascontiguousarray(g.slice(var, si, yi)[::s, ::s]).tobytes()
            chunks.append(p + (b"\0" if len(p) % 2 else b""))
    return _binary(chunks)
