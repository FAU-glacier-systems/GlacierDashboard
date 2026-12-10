"""Paths, the glacier list and names, properties, scenarios and years, and the page template."""
import datetime
import json
import os
import sys
from pathlib import Path
from urllib.parse import parse_qs

import pandas as pd

CODE_DIR = Path(__file__).resolve().parent.parent           # .../dashboard/code
DATA_DIR = CODE_DIR.parent / "data"
# the data set: the glacier list, the store and the peaks; another set (e.g. a new model run checked on a second
# instance before it goes live) through the environment
GLACIERS_CSV = Path(os.environ.get("GLACIERS_CSV", DATA_DIR / "glacier_location_and_name" / "glaciers_frost_alps_1km2.csv"))
STORE_DIR = Path(os.environ.get("GLACIER_STORE_DIR", DATA_DIR / "glacier_store"))
PEAKS_JSON = Path(os.environ.get("PEAKS_JSON", DATA_DIR / "peaks" / "peaks_alps1km2.json"))   # tools/build_peaks.py


def log(*a):
    print("[alps-dashboard]", *a, file=sys.stdout, flush=True)


# the dashboard in English at /, in German at /de
LANGS = ("en", "de")

# property labels per language, in menu order; the unit in brackets (map3d.js splits it off for the hover label)
VAR_LABELS = {
    "en": {
        "thk": "Thickness (m)",
        "velsurf_mag": "Velocity (m/year)",
        "smb": "Surface Mass Balance (m/year)",
        "mean_temp": "Mean Temperature (°C)",
    },
    "de": {
        "thk": "Eisdicke (m)",
        "velsurf_mag": "Fließgeschwindigkeit (m/Jahr)",
        "smb": "Oberflächenmassenbilanz (m/Jahr)",
        "mean_temp": "Mitteltemperatur (°C)",
    },
}
DEFAULT_VAR = "thk"


YEARS = list(range(2000, 2101))     # model years (annual steps)


def default_year():
    """The current year (within the model years): what a visitor sees without a year in the link."""
    return min(max(datetime.date.today().year, YEARS[0]), YEARS[-1])


DEFAULT_YEAR = default_year()       # at startup, for the layout; set_year picks the current one on every visit

# The glacier list: the CSV, limited to the glaciers in the store (tools/build_glacier_store.py)
GLACIERS_DF = pd.read_csv(GLACIERS_CSV, encoding="utf-8-sig")
GLACIERS_DF = GLACIERS_DF[[(STORE_DIR / r / "meta.json").is_file() for r in GLACIERS_DF.rgi_id]].copy()
if GLACIERS_DF.empty:
    raise RuntimeError(f"No glaciers from {GLACIERS_CSV.name} found in {STORE_DIR}")
ALL_RGIS = set(GLACIERS_DF.rgi_id)
GLACIER_NAMES = {r: n.strip() for r, n in zip(GLACIERS_DF.rgi_id, GLACIERS_DF.glac_name.fillna("")) if n.strip()}


def scenario_label(key):
    """rcp_4_5 -> "RCP 4.5", ssp2_4_5 -> "SSP2-4.5"."""
    head, *rest = key.split("_")
    if head.startswith("ssp") and len(rest) == 2:
        return f"SSP{head[3:]}-{rest[0]}.{rest[1]}"
    return f"{head.upper()} {'.'.join(rest)}"


# the scenarios as the store holds them (meta.json, the projection file's order): RCP 2.6/4.5/8.5 in the first
# runs, SSP1-2.6/2-4.5/3-7.0/5-8.5 since the whole-Alps run; the middle-of-the-road one by default
SCENARIOS = json.loads((STORE_DIR / GLACIERS_DF.rgi_id.iloc[0] / "meta.json").read_text())["scenarios"]
SCENARIO_LABELS = {k: scenario_label(k) for k in SCENARIOS}
SCENARIO_TO_IDX = {k: i for i, k in enumerate(SCENARIO_LABELS)}
DEFAULT_SCENARIO = next((k for k in ("rcp_4_5", "ssp2_4_5") if k in SCENARIO_LABELS), SCENARIOS[len(SCENARIOS) // 2])

# notable peaks near the glaciers, for the search and the labels; none if the file is missing
try:
    PEAKS = [p for p in json.loads(PEAKS_JSON.read_text(encoding="utf-8"))["peaks"] if p["glacier"] in ALL_RGIS]
except FileNotFoundError:
    log("no peak list at", PEAKS_JSON, "- the search shows glaciers only")
    PEAKS = []

# cities labelled on the map for orientation (map3d.js): (English name, German name, lon, lat)
CITIES = [
    ("Zürich", "Zürich", 8.5417, 47.3769), ("Bern", "Bern", 7.4474, 46.9480), ("Lucerne", "Luzern", 8.3093, 47.0502),
    ("Geneva", "Genf", 6.1432, 46.2044), ("Lausanne", "Lausanne", 6.6323, 46.5197), ("Sion", "Sitten", 7.3606, 46.2331),
    ("Brig", "Brig", 7.9876, 46.3159), ("Zermatt", "Zermatt", 7.7491, 46.0207),
    ("Interlaken", "Interlaken", 7.8632, 46.6863), ("Chur", "Chur", 9.5329, 46.8499),
    ("St. Moritz", "St. Moritz", 9.8355, 46.4908), ("Innsbruck", "Innsbruck", 11.4041, 47.2692),
    ("Salzburg", "Salzburg", 13.0550, 47.8095), ("Lienz", "Lienz", 12.7696, 46.8297),
    ("Bolzano / Bozen", "Bozen / Bolzano", 11.3548, 46.4983), ("Merano / Meran", "Meran / Merano", 11.1594, 46.6713),
    ("Bressanone / Brixen", "Brixen / Bressanone", 11.6560, 46.7150), ("Trento", "Trient", 11.1217, 46.0748),
    ("Sondrio", "Sondrio", 9.8782, 46.1699), ("Milan", "Mailand", 9.1900, 45.4642), ("Turin", "Turin", 7.6869, 45.0703),
    ("Aosta", "Aosta", 7.3201, 45.7370), ("Chamonix", "Chamonix", 6.8694, 45.9237), ("Annecy", "Annecy", 6.1294, 45.8992),
    ("Grenoble", "Grenoble", 5.7245, 45.1885),
]

# How much warmer 2000-2019 was than pre-industrial times (1871-1900): the climate model's warming (store.py, against
# 2000-2019) plus this is the warming since then. From MeteoSwiss's area-mean temperature of Switzerland (CHTM 1.4,
# doi:10.18751/Climate/Timeseries/CHTM/1.4, annual means): 2000-2019 minus 1871-1900 = +2.08 °C (Alpine high
# region "NorthHigh": +2.05 °C).
PREINDUSTRIAL_OFFSET = 2.08

# Global warming per scenario (the scenario button): global surface temperature against 1850-1900, the IPCC's
# assessed best estimates (AR6 WG1, Summary for Policymakers, doi:10.1017/9781009157896.001): observed 0.99 °C in
# 2001-2020 and 1.09 °C in 2011-2020 (A.1.2; so about 0.89 °C in 2001-2010), and per SSP the 20-year means of
# Table SPM.1 for 2021-2040, 2041-2060 and 2081-2100. Placed at the periods' middles and interpolated linearly
# between them, the first and last segment carried on to 2000 and 2100.
_GLOBAL_OBSERVED = [(2005.5, 0.89), (2015.5, 1.09)]
_GLOBAL_AR6 = {"ssp1_2_6": (1.5, 1.7, 1.8), "ssp2_4_5": (1.5, 2.0, 2.7),
               "ssp3_7_0": (1.5, 2.1, 3.6), "ssp5_8_5": (1.6, 2.4, 4.4)}


def _global_series(key):
    pts = _GLOBAL_OBSERVED + list(zip((2030.5, 2050.5, 2090.5), _GLOBAL_AR6[key]))
    out = []
    for y in YEARS:
        k = 0 if y < pts[1][0] else len(pts) - 2 if y >= pts[-2][0] else next(i for i in range(len(pts) - 1) if pts[i][0] <= y < pts[i + 1][0])
        (y0, a), (y1, b) = pts[k], pts[k + 1]
        out.append(round(a + (b - a) * (y - y0) / (y1 - y0), 2))
    return out


# per scenario and year, in the store's order; None for scenarios without them (RCPs): the button then shows the
# Alpine warming as before
GLOBAL_WARMING = [_global_series(k) for k in SCENARIOS] if all(k in _GLOBAL_AR6 for k in SCENARIOS) else None

# glacier shown on page load: the Great Aletsch Glacier
DEFAULT_RGI = "RGI2000-v7.0-G-11-02596"
if DEFAULT_RGI not in ALL_RGIS:
    DEFAULT_RGI = min(ALL_RGIS)


def url_params(search):
    """Query string -> {key: first value}."""
    return {k: v[0] for k, v in parse_qs((search or "").lstrip("?")).items() if v}


# Styling lives in assets/style.css and assets3d/style3d.css; light or dark as the visitor's system is set
# (data-theme on <html>, set by the script below; the same as on the legal pages, legal.THEME_SCRIPT).
INDEX_STRING = """<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
{%metas%}
<script>(function(){var d=document.documentElement,m=window.matchMedia&&matchMedia('(prefers-color-scheme: light)'),s=function(){d.dataset.theme=m&&m.matches?'light':'dark'};s();if(m&&m.addEventListener)m.addEventListener('change',s)})();</script>
<title>{%title%}</title>
{%favicon%}
<link rel="icon" type="image/png" sizes="512x512" href="/assets/icon-512.png">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
{%css%}
</head>
<body>
{%app_entry%}
<footer>{%config%}{%scripts%}{%renderer%}</footer>
</body>
</html>"""

# the logos in the bottom right corner, each cropped to what it draws (style3d.css gives them one height)
LOGO_IGM = "logo_igm_tight.svg"  # from github.com/instructed-glacier-model/igm (logo/), its viewBox cropped to the drawing
LOGO_FAU = "logo_fau.png"        # the letters only, cropped from Friedrich-Alexander-Universität_..._Logo_07.2022.svg.png
LOGO_EU = "logo_eu.svg"          # the EU emblem, drawn to its official geometry (3:2, 12 stars on a circle of 1/3 height)
LOGO_ERC = "logo_erc.png"        # the ERC emblem from LOGO_ERC-FLAG_EU-no text.png: black made transparent, without the
                                 # line "European Research Council" below it (unreadable at this size)
