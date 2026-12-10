"""Page metadata, the configuration handed to map3d.js, and the Dash layout, in English (/) and German (/de)."""
import os

from dash import Input, Output, callback, dcc, html

from . import config
import legal

from .api import BUILD, PEAKS_URL
from .colours import VAR_STYLE, colour_stops, var_config
from .store import ALPS_BOUNDS, DATA_VERSION, GLACIER_IDS, GLACIERS, SERIES, WARMING
from .terrain import DEM_MAXZOOM, TERRAIN_BOUNDS, TERRAIN_VERSION

# page description and the preview shown when a link is shared (Mastodon, Slack, LinkedIn, messengers)
SITE_URL = os.environ.get("SITE_URL", "https://www.glacier-evolution.nat.fau.de").rstrip("/")
PAGE_TITLE = "Alpine glacier evolution — RGI 11"
PAGE_TITLE_DE = "Entwicklung der Alpengletscher — RGI 11"
# the number of glaciers and scenarios from the store, the scenarios' names as "RCP 2.6, 4.5, 8.5" or
# "SSP1-2.6, SSP2-4.5, ..." (one family per run)
_NUM = {"en": {2: "two", 3: "three", 4: "four", 5: "five"}, "de": {2: "zwei", 3: "drei", 4: "vier", 5: "fünf"}}
_SC = list(config.SCENARIO_LABELS.values())
_SC_LIST = (_SC[0].split()[0] + " " + ", ".join(l.split()[-1] for l in _SC)) if all(l.startswith("RCP ") for l in _SC) \
    else ", ".join(_SC)
N_SC = {lang: _NUM[lang].get(len(_SC), str(len(_SC))) for lang in ("en", "de")}
PAGE_DESCRIPTION = (f"Interactive 3D map of {len(GLACIERS)} glaciers in the European Alps from 2000 to 2100 under {N_SC['en']} "
                    f"greenhouse gas scenarios ({_SC_LIST}): ice thickness, flow speed, mass balance and "
                    "temperature, modelled at FAU Erlangen-Nürnberg.")
PREVIEW_IMAGE = "preview.jpg"                     # 1200 x 630, in code/assets (a screenshot of the map)
# its URL carries a hash of the file: services that show link previews (messengers, Mastodon, LinkedIn) keep the
# image by URL, so a new screenshot gets a new URL and is fetched again
import hashlib as _hashlib
PREVIEW_URL = (f"{SITE_URL}/assets/{PREVIEW_IMAGE}?v="
               + _hashlib.sha1((config.CODE_DIR / "assets" / PREVIEW_IMAGE).read_bytes()).hexdigest()[:10])

META_TAGS = [
    {"name": "viewport", "content": "width=device-width, initial-scale=1"},
    {"name": "description", "content": PAGE_DESCRIPTION},
    {"property": "og:type", "content": "website"},
    {"property": "og:site_name", "content": "FAU glacier evolution"},
    {"property": "og:title", "content": "Alpine glacier evolution 2000–2100"},
    {"property": "og:description", "content": PAGE_DESCRIPTION},
    {"property": "og:url", "content": SITE_URL + "/"},
    {"property": "og:image", "content": PREVIEW_URL},
    {"property": "og:image:width", "content": "1200"},
    {"property": "og:image:height", "content": "630"},
    {"property": "og:image:alt", "content": "3D view of the Great Aletsch Glacier on the satellite image, coloured by ice thickness"},
    {"name": "twitter:card", "content": "summary_large_image"},
]


def glaciers_geojson():
    return {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [float(r.cenlon), float(r.cenlat)]},
        "properties": {"rgi": r.rgi_id, "name": config.GLACIER_NAMES.get(r.rgi_id, ""), "country": r.country},
    } for r in config.GLACIERS_DF.itertuples()]}


# the interface texts per language. Those used in the browser (clientside.py, map3d.js) go there in
# map_config ("t").
N = len(GLACIERS)
TEXTS = {
    "en": {
        "cbar_title": "Click to choose what the colours show",
        "search": "Search glaciers and peaks…",
        "show_all": "Show all glaciers",
        "title_tip": "Back to all glaciers", "default_tip": "To the Great Aletsch Glacier",
        "intro_head": f"{N} Alpine glaciers, modelled from 2000 to 2100",
        "intro": f" under {N_SC['en']} greenhouse gas scenarios. Press ▶ to watch them change; the scenario button shows "
                 "how much warmer the Alps get. Click a glacier or search for one (top) to fly there; click the colour "
                 "bar to show flow speed, mass balance or temperature. The model results are preliminary and may "
                 "still change.",
        "intro_ok": "Got it",
        "scenario": "Climate scenario", "scenario_tip": "Click to choose the greenhouse gas scenario",
        "play": " Play", "pause": " Pause", "play_tip": "Play or pause the years",
        "igm_tip": "Modelled with IGM, the Instructed Glacier Model",
        # in the browser
        "global_tip": "Global warming in {year} compared with 1850–1900 in this scenario: IPCC AR6 best estimate "
                      "(20-year means, interpolated)",
        "warming_tip": "Warming of the Alps around {year} (11-year average) compared with pre-industrial times "
                       "(1871–1900): climate model plus observed warming up to 2000–2019 (MeteoSwiss)",
        "largest": "Largest glaciers", "none": "Nothing found", "peak": "Peak", "glacier": "Glacier",
        "peak_tip": "Click to fly to this peak",
        "update": "A new version of this page is available.", "reload": "Reload",
        "in": "in", "of": "of", "gone": "gone", "decimal": ".",
        "no_webgl": "This 3D map needs WebGL, which this browser does not provide (switched off, or an old device).",
        "thickness": "Thickness", "compass": "Drag to rotate the map; click for the view from above (north up), click again to go back",
    },
    "de": {
        "cbar_title": "Klicken, um zu wählen, was die Farben zeigen",
        "search": "Gletscher und Gipfel suchen…",
        "show_all": "Alle Gletscher zeigen",
        "title_tip": "Zurück zu allen Gletschern", "default_tip": "Zum Großen Aletschgletscher",
        "intro_head": f"{N} Alpengletscher, modelliert von 2000 bis 2100",
        "intro": f" unter {N_SC['de']} Treibhausgas-Szenarien. Drücken Sie ▶, um ihre Entwicklung zu sehen; die Szenario-Taste "
                 "zeigt, wie viel wärmer die Alpen werden. Klicken Sie auf einen Gletscher oder suchen Sie ihn (oben), "
                 "um dorthin zu fliegen; klicken Sie auf die Farbskala, um Fließgeschwindigkeit, Massenbilanz oder "
                 "Temperatur zu zeigen. Die Modellergebnisse sind vorläufig und können sich noch ändern.",
        "intro_ok": "Verstanden",
        "scenario": "Klimaszenario", "scenario_tip": "Klicken, um das Treibhausgas-Szenario zu wählen",
        "play": " Start", "pause": " Pause", "play_tip": "Jahre abspielen oder anhalten",
        "igm_tip": "Modelliert mit IGM, dem Instructed Glacier Model",
        "global_tip": "Globale Erwärmung {year} gegenüber 1850–1900 in diesem Szenario: beste Schätzung des IPCC "
                      "(AR6; 20-Jahres-Mittel, interpoliert)",
        "warming_tip": "Erwärmung der Alpen um {year} (Mittel über 11 Jahre) gegenüber vorindustrieller Zeit "
                       "(1871–1900): Klimamodell plus beobachtete Erwärmung bis 2000–2019 (MeteoSchweiz)",
        "largest": "Größte Gletscher", "none": "Nichts gefunden", "peak": "Gipfel", "glacier": "Gletscher",
        "peak_tip": "Klicken, um zu diesem Gipfel zu fliegen",
        "update": "Eine neue Version dieser Seite ist verfügbar.", "reload": "Neu laden",
        "in": "im Jahr", "of": "von", "gone": "verschwunden", "decimal": ",",
        "no_webgl": "Diese 3D-Karte braucht WebGL, das dieser Browser nicht bietet (ausgeschaltet oder ein älteres Gerät).",
        "thickness": "Eisdicke", "compass": "Ziehen, um die Karte zu drehen; klicken für die Ansicht von oben (Norden oben), erneut klicken für zurück",
    },
}
BROWSER_TEXTS = ("largest", "none", "peak", "glacier", "peak_tip", "update", "reload", "title_tip", "default_tip", "no_webgl", "in", "of", "gone",
                 "decimal", "thickness", "play", "pause", "compass", "warming_tip", "global_tip")

# [rgi, name] of all glaciers, named ones first (alphabetically), then the unnamed ones by RGI ID
SEARCH_LIST = sorted(([r, config.GLACIER_NAMES.get(r, "")] for r in GLACIERS),
                     key=lambda e: (not e[1], e[1].lower(), e[0]))

# the warming averaged over the 11 years around each year (fewer at 2000 and 2100): single years jump by about
# half a degree with the model's weather, and the scenarios part from 2020, so a single year can rank them wrongly
WARMING_SMOOTH = [[round(float(row[max(k - 5, 0):k + 6].mean()) + config.PREINDUSTRIAL_OFFSET, 2) for k in range(len(row))]
                  for row in WARMING]

# the 5 largest glaciers by ice area this year (mean of the scenarios), offered by the empty search field
_area = SERIES["area"][:, :, config.YEARS.index(config.DEFAULT_YEAR)].mean(axis=1)
LARGEST = [GLACIER_IDS[k] for k in _area.argsort()[::-1][:5]]



def play_label(lang):
    """Play button: a drawn icon (style3d.css .play-icon, the same on every device: the ▶ ⏸ characters became an
    emoji on Android and tiny on desktops) and the word, hidden on phones; clientside.py swaps them for pause."""
    return [html.Span(className="play-icon is-play", **{"aria-hidden": "true"}),
            html.Span(TEXTS[lang]["play"].strip(), className="play-word")]


_MAP_CONFIG = {
    "alps_bounds": ALPS_BOUNDS,
    "dem_maxzoom": DEM_MAXZOOM,
    "terrain_url": f"/api3d/terrain/{TERRAIN_VERSION}/{{z}}/{{x}}/{{y}}.webp",
    # Esri World Imagery through nginx's cache on this server (deploy/nginx-site.conf), so visitors never contact Esri
    # (SAT_URL: another server's, e.g. the live site's for a second instance without nginx; it allows CORS)
    "sat_url": os.environ.get("SAT_URL", "/sat/{z}/{y}/{x}"),
    "hires_bounds": TERRAIN_BOUNDS,     # high-resolution satellite tiles only here (map3d.js satSources)
    "hit_url": "/hit",                  # glacier selections for the statistics log (nginx answers, map3d.js countGlacier)
    "glaciers": glaciers_geojson(),
    "meshes": {r: {**g.mesh_info(), "k": k} for k, (r, g) in enumerate(GLACIERS.items())},
    "scenario_labels": config.SCENARIO_LABELS,
    "search": SEARCH_LIST,
    "largest": LARGEST,
    # warming since 1871-1900 per scenario and year, in °C: the model's (store.py) plus the observed 2000-2019 offset
    "warming": WARMING_SMOOTH,
    "warming_base": config.PREINDUSTRIAL_OFFSET,   # 2000-2019: white in the climate stripes
    # global warming per scenario and year (config.py, IPCC AR6), shown on the scenario button; None for RCPs
    "global_warming": config.GLOBAL_WARMING,
    "default_rgi": config.DEFAULT_RGI,  # the glacier on page load; the button under the compass flies there
    "data_version": DATA_VERSION,      # in the ice requests' URLs: new data, new URLs (map3d.js dataArg)
    "version": BUILD,                  # map3d.js offers a reload when the server's differs (api.py)
    "peaks_url": PEAKS_URL if config.PEAKS else None,   # loaded when the search is first used (map3d.js)
    "years": [config.YEARS[0], config.YEARS[-1]],
}
MAP_CONFIG = {lang: {**_MAP_CONFIG, "lang": lang, "vars": {v: var_config(v, lang) for v in VAR_STYLE},
                     "cities": [[en if lang == "en" else de, lon, lat] for en, de, lon, lat in config.CITIES],
                     "t": {k: TEXTS[lang][k] for k in BROWSER_TEXTS}} for lang in config.LANGS}


def lang_of(path):
    """The page's language: /de German, /en English; / in the language the browser prefers (Accept-Language:
    German for a browser that puts German before English, else English). Both the HTML page (its title and lang
    attribute, glacier_dashboard_3d.py) and its content (render_page) are chosen here, from the same request
    headers."""
    p = (path or "").rstrip("/")
    if p.endswith("/de"):
        return "de"
    if p.endswith("/en"):
        return "en"
    from flask import has_request_context, request
    if has_request_context():
        return request.accept_languages.best_match(list(config.LANGS), default="en") or "en"
    return "en"


def make_layout(app):
    """The page is filled in by language (lang_of): the address (/de, /en) or the browser's."""
    pages = {lang: make_page(app, lang) for lang in config.LANGS}

    @callback(Output("page", "children"), Input("url", "pathname"))
    def render_page(path):
        return pages[lang_of(path)]

    return html.Div([dcc.Location(id="url", refresh=False), html.Div(id="page")])


def make_page(app, lang):
    T = TEXTS[lang]
    return html.Div(
        className="app3d",
        lang=lang,
        children=[
            dcc.Store(id="url_sync"),
            dcc.Store(id="selected_rgi"),
            dcc.Store(id="rgi_select"),        # a glacier picked in the search or on the map: {rgi, t}
            dcc.Store(id="glacier_hits"),      # the IDs (RGI or peak) shown in the search results
            dcc.Store(id="peaks_ready"),       # set by map3d.js once the peak list has loaded
            dcc.Store(id="property"),          # chosen by clicking the colour bar
            dcc.Store(id="scenario"),          # chosen with the scenario buttons
            dcc.Store(id="map_config", data=MAP_CONFIG[lang]),
            dcc.Interval(id="timelapse_interval", interval=250, disabled=True),

            html.Div(id="map3d"),

            # top: the panel with property (colour bar) and glacier search (one row where there is room, else
            # stacked), and right under it the note that the results are not final
            html.Div(className="top-stack", children=[
                html.Section(className="float title-card", children=[
                    # colour bar = property switch; its menu unfolds below it
                    html.Div(className="cbar-wrap", children=[
                        html.Div(id="cbar_btn", className="cbar-btn", n_clicks=0, role="button", tabIndex="0",
                                 title=T["cbar_title"],
                                 children=html.Div(id="colourbar", className="cbar")),
                        html.Div(id="prop_menu", className="prop-menu is-hidden", children=[
                            html.Button(id={"type": "prop_opt", "index": var}, n_clicks=0, className="prop-opt",
                                        children=[
                                html.Span(label, id={"type": "prop_label", "index": var}, className="prop-opt-label"),
                                html.Span(className="prop-opt-ramp", style={
                                    "background": f"linear-gradient(to right, {', '.join(colour_stops(var, 9))})"}),
                            ]) for var, label in config.VAR_LABELS[lang].items() if var in VAR_STYLE
                        ]),
                    ]),
                    # glacier search: the largest glaciers below the empty field, every match below a typed one
                    # (clientside.py fills them in)
                    html.Div(id="glacier_box", className="glacier-search", children=[
                        dcc.Input(id="glacier_search", type="text", inputMode="search", value="", placeholder=T["search"],
                                  autoComplete="off", spellCheck=False, n_submit=0, className="gs-input"),
                        # the selected glacier, laid out like a search result (name, RGI ID); hidden while editing
                        html.Div(className="gs-display", **{"aria-hidden": "true"}, children=[
                            html.Span(id="glacier_display_name", className="gs-name"),
                            html.Span(id="glacier_display_id", className="gs-id"),
                        ]),
                        html.Button("×", id="glacier_clear", n_clicks=0, className="gs-clear is-hidden",
                                    title=T["show_all"], **{"aria-label": T["show_all"]}),
                        html.Div(id="glacier_results", className="gs-results is-empty", role="listbox"),
                    ]),
                ]),
            ]),


            # bottom column, stacked from the bottom up: dock, first-visit hint.
            # The column lets clicks through to the map; only its cards take them.
            html.Div(className="bottom-stack", children=[
                # first-visit hint; map3d.js shows it unless the visitor closed it before
                html.Div(id="intro", className="float intro is-hidden", role="note", children=[
                    html.P(id="intro_text", children=[
                        html.Strong(T["intro_head"]), T["intro"],
                    ]),
                    html.Button(T["intro_ok"], id="intro_close", className="btn"),
                ]),

                # the temporal choices in one line: play, slider, scenario
                html.Div(className="float dock", children=[
                    html.Div(className="dock-view", children=[
                        # scenario switch like the colour bar: shows the chosen scenario and the selection's area in
                        # the displayed year; its menu (all scenarios) opens above it
                        html.Div(className="sc-wrap", children=[
                            html.Div(id="sc_menu", className="sc-menu is-hidden", role="listbox",
                                     **{"aria-label": T["scenario"]}, children=[
                                html.Button(id={"type": "sc_opt", "index": key}, n_clicks=0, className="sc-opt",
                                            children=[
                                    html.Span(label, className="sc-opt-label"),
                                    html.Span(id={"type": "sc_val", "index": key}, className="sc-opt-value"),
                                ]) for key, label in config.SCENARIO_LABELS.items()
                            ]),
                            html.Button(id="sc_btn", n_clicks=0, className="sc-btn",
                                        title=T["scenario_tip"]),
                        ]),
                    ]),
                    html.Div(className="dock-time", children=[
                        html.Button(play_label(lang), id="btn_timelapse", n_clicks=0, className="btn play-btn",
                                    title=T["play_tip"], **{"aria-label": T["play_tip"]}),
                        # the shown year in a speech bubble on the slider's dot: the slider's own tooltip, so it
                        # moves with the dot and drags like it (style3d.css); a double tap goes back to this year
                        # (map3d.js). year_label: the year for the callbacks (clientside.py), not shown
                        html.Div(className="year", children=[
                            html.Span(str(config.DEFAULT_YEAR), id="year_label", hidden=True),
                            dcc.Slider(
                                id="year_slider", min=min(config.YEARS), max=max(config.YEARS), step=1,
                                value=config.DEFAULT_YEAR,
                                marks={y: str(y) for y in range(min(config.YEARS), max(config.YEARS) + 1, 25)},
                                tooltip={"always_visible": True, "placement": "top"},
                                allow_direct_input=False, updatemode="drag"),
                        ]),
                    ]),
                ]),
            ]),

            html.Div(id="legal_corner", className="legal-corner", children=[legal.sources_link(lang), legal.legal_links(lang)]),
            html.Div(className="logo-corner", children=[
                # the EU emblem and the ERC are with the funding statement in the Impressum (legal.py)
                # the glacier model the runs were made with, linked to its site
                html.A(id="igm_link", href="https://igm-model.org", target="_blank", rel="noopener", className="logo-igm-link",
                       title=T["igm_tip"], children=html.Img(src=app.get_asset_url(config.LOGO_IGM), className="logo-igm",
                                                              alt=T["igm_tip"])),
                html.Img(src=app.get_asset_url(config.LOGO_FAU), className="logo-fau",
                         alt="Friedrich-Alexander-Universität Erlangen-Nürnberg"),
            ]),
        ],
    )
