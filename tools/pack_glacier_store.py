"""Pack the glacier store (tools/build_glacier_store.py) into a compact form for the server: 7.5 GB -> about 0.8 GB,
small enough to stay in memory.

    python -I tools/pack_glacier_store.py data/glacier_store data/glacier_store_packed

Per glacier, the yearly arrays (thk.npy and the quantised properties) become one file frames.bin of separately
zlib-compressed slices, one per variable, scenario and year, with their offsets and lengths in frames_index.npy;
meta.json gets "packed": the variables in the index order. topg.npy and weight.npy are copied as they are.
dash3d/store.py reads both forms (Glacier.slice).

The properties are kept only on the ice and up to PROP_MARGIN cells around it (the map shows them only there and
takes the colour just off the ice from its neighbours); elsewhere they become 255, "no value". Most of the
saving comes from that and from the zeros of the thickness outside the ice (83% of the cells).
The warming of the scenarios is an average of the temperature over every cell, so series.npz and warming.npz are
copied from the full store (computed there first if missing), never recomputed from the packed one.
Every slice is unpacked again and compared with the original before a glacier is written."""
import json
import shutil
import sys
import zlib
from pathlib import Path

import numpy as np

PROP_MARGIN = 2              # cells kept around the ice for the properties
ICE_MIN_DM = 1               # thickness (dm) that counts as ice for that mask: any
LEVEL = 6                    # zlib level: 6 is within a few % of 9 and much faster to build


def dilate(mask, r):
    out = mask.copy()
    ny, nx = mask.shape
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dx or dy:
                src = mask[max(0, -dy):ny - max(0, dy), max(0, -dx):nx - max(0, dx)]
                out[max(0, dy):ny - max(0, -dy), max(0, dx):nx - max(0, -dx)] |= src
    return out


def pack_glacier(src, dst):
    meta = json.loads((src / "meta.json").read_text())
    props = sorted(meta["quant"])                       # e.g. mean_temp, smb, velsurf_mag
    names = ["thk"] + props
    thk = np.load(src / "thk.npy", mmap_mode="r")
    arrays = {"thk": thk, **{p: np.load(src / f"{p}.npy", mmap_mode="r") for p in props}}
    ns, ny_years = thk.shape[:2]
    index = np.zeros((len(names), ns, ny_years, 2), np.int64)
    dst.mkdir(parents=True, exist_ok=True)
    raw_total = 0
    with open(dst / "frames.bin.tmp", "wb") as out:
        pos = 0
        for si in range(ns):
            for yi in range(ny_years):
                t = np.ascontiguousarray(thk[si, yi])
                keep = dilate(t >= ICE_MIN_DM, PROP_MARGIN)
                for vi, name in enumerate(names):
                    a = t if name == "thk" else np.where(keep, arrays[name][si, yi], 255).astype(np.uint8)
                    a = np.ascontiguousarray(a, dtype="<u2" if name == "thk" else np.uint8)
                    blob = zlib.compress(a.tobytes(), LEVEL)
                    back = np.frombuffer(zlib.decompress(blob), a.dtype).reshape(a.shape)
                    if not np.array_equal(back, a) or (name == "thk" and not np.array_equal(back, thk[si, yi])):
                        raise RuntimeError(f"{src.name} {name} {si} {yi}: unpacked slice differs")
                    if name != "thk" and not np.array_equal(back[keep], np.asarray(arrays[name][si, yi])[keep]):
                        raise RuntimeError(f"{src.name} {name} {si} {yi}: values on the ice differ")
                    out.write(blob)
                    index[vi, si, yi] = pos, len(blob)
                    pos += len(blob)
                    raw_total += a.nbytes
    (dst / "frames.bin.tmp").replace(dst / "frames.bin")
    np.save(dst / "frames_index.npy", index)
    for f in ("topg.npy", "weight.npy"):
        shutil.copy2(src / f, dst / f)
    meta["packed"] = names
    (dst / "meta.json").write_text(json.dumps(meta))
    return raw_total, pos


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    # the series and warming caches come from the full store: make sure they exist there first
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "code"))
    import os
    os.environ["GLACIER_STORE_DIR"] = str(src.resolve())
    from dash3d import store                             # computes and caches them if missing
    if not (src / "series.npz").is_file() or not (src / "warming.npz").is_file():
        sys.exit("series.npz / warming.npz missing in the source store (not writable?)")
    dst.mkdir(parents=True, exist_ok=True)
    raw = packed = 0
    for k, r in enumerate(store.GLACIER_IDS, 1):
        a, b = pack_glacier(src / r, dst / r)
        raw, packed = raw + a, packed + b
        if k % 50 == 0 or k == len(store.GLACIER_IDS):
            print(f"{k}/{len(store.GLACIER_IDS)} glaciers, {raw / 1e9:.2f} GB -> {packed / 1e9:.2f} GB", flush=True)
    for f in ("series.npz", "warming.npz"):
        shutil.copy2(src / f, dst / f)
    print("done:", dst)


if __name__ == "__main__":
    main()
