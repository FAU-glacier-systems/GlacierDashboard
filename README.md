# Glacier Dashboard: Alps (RGI region 11)

Interactive 3D map of glacier evolution (2000–2100) for the 409 glaciers of the European Alps with at least 1 km²
(RGI 7.0 region 11-01, 74 % of the Alpine glacier area), modelled with FROST and IGM under four scenarios
(SSP1-2.6, SSP2-4.5, SSP3-7.0, SSP5-8.5; the mean climate of the ISIMIP3b models of each SSP). In English or
German, following the browser's language (`/en` and `/de` choose one).

Live at https://www.glacier-evolution.nat.fau.de. This branch is what runs on that server.

## Layout

| Path | Contents |
|---|---|
| `code/glacier_dashboard_3d.py` | the app that is served: full-window 3D map, exposes `server` for gunicorn |
| `code/dash3d/` | its parts: glacier list and settings, glacier store, terrain tiles, colour scales, data API, layout, callbacks |
| `code/assets3d/` | its map code (`map3d.js`), stylesheet and the self-hosted MapLibre GL JS |
| `code/legal.py` | Impressum, Datenschutz, Barrierefreiheit |
| `code/assets/` | logos, favicon, base CSS |
| `deploy/` | systemd unit, gunicorn and nginx config, and how to operate the server ([deploy/README.md](deploy/README.md)) |
| `tools/build_glacier_store.py` | builds the full data store from the model output |
| `tools/pack_glacier_store.py` | packs it for the server (compressed, about a tenth of the size) |
| `tools/compress_netcdf.py` | lossless NetCDF recompression (about 5× smaller, bit-exact verified) |
| `tools/smoke_test.py` | headless-browser check of the main functions (search, peaks, labels, German, legal pages) |
| `tools/usage_stats.py` | visits, devices, countries and selected glaciers from the anonymised log |
| `tools/nginx_sat_ranges.py` | writes the nginx list of satellite tiles the server fetches (`deploy/nginx-sat-tiles.conf`) |
| `tools/build_peaks.py` | builds the peak list for the search from OpenStreetMap (notable peaks within 3 km of a glacier) |
| `data/glacier_location_and_name/` | glacier lists: names, countries, coordinates (`glaciers_frost_alps_1km2.csv` is served; `glaciers_region11_alps.csv` was the 380 glaciers of the RCP run) |
| `data/peaks/` | the peak lists (© OpenStreetMap contributors, ODbL): name, summit, glacier looked at (`peaks_alps1km2.json` is served) |

Not in git (too large, kept on the server):

- The model output: per glacier `<RGI-ID>_Projection_CORDEX_output_2D.nc` (2020–2100, one `experiment` per
  scenario; the name stays "CORDEX" whatever the climate) and `<RGI-ID>_Projection_output_W5E5_const.nc`
  (2000–2020). The whole-Alps run (December 2026, 10 GB) is in `incoming/alps_1km2/`, the earlier RCP run in
  `data/glacier_model_data/`.
- `data/glacier_store_full/`: built from those files by `tools/build_glacier_store.py` (409 glaciers: 4.3 GB, 3 minutes).
  Per glacier, cropped to the glacier: bedrock once, ice thickness per scenario and year, and the other
  properties quantised to one byte, all uncompressed. `series.npz` caches volume and area, `warming.npz` the
  scenarios' warming (from the temperature of every cell).
- `data/glacier_store/`: what the server reads, packed from the full store by `tools/pack_glacier_store.py`
  (0.5 GB, a few minutes, every slice checked): one compressed slice per variable, scenario and year, the
  properties kept only on and just around the ice. Small enough to stay in memory. The server reads the
  unpacked form too, so the full store can be served directly in an emergency (`GLACIER_STORE_DIR`).
- `data/glacier_store_rcp380/` (and `_full`): the store of the earlier RCP run (380 glaciers), kept for going back.
- `data/geo/`: DB-IP's free country database for `tools/usage_stats.py` (CC BY 4.0).

## How the 3D app works

- **Terrain**: open AWS Terrain Tiles, cleaned of their spikes (bad pixels along seams in the source data), with
  the model bedrock merged in around every glacier. It does not
  change over time, so tiles are built once and cached (`~/.cache/glacier3d`, then nginx).
- **Ice**: `map3d.js` draws every glacier in view as its own 3D surface (bedrock + thickness) in a WebGL
  layer, coloured by the chosen property. A year step is one request (`/api3d/frames`) for all glaciers
  in view, a few tens of KB.
- Year, scenario and property changes are handled in the browser; the server only sends data.

## New model output

The scenarios (names and number) come from the files' `experiment` dimension and are stored with the data; the
glacier list, the store and the peak list can be chosen with `GLACIERS_CSV`, `GLACIER_STORE_DIR` and `PEAKS_JSON`,
so a new run can be built and checked on a second instance before it replaces the live one.

1. Build into new folders, with the new run's glacier list:
   `python tools/build_glacier_store.py --nc-dir <dir> --csv <list.csv> --out data/glacier_store_new_full`,
   then `GLACIERS_CSV=<list.csv> python -I tools/pack_glacier_store.py data/glacier_store_new_full data/glacier_store_new`.
2. If the bedrock changed: raise `TERRAIN_VERSION` in `code/dash3d/terrain.py` (new tile URLs; set
   `PREVIOUS_TERRAIN_VERSION = None`, nothing may be taken over), and give the second instance its own
   `GLACIER3D_CACHE_DIR` so it does not mix its tiles into the live ones.
3. Rebuild the peak list for the new glaciers and terrain:
   `GLACIER_STORE_DIR=… GLACIERS_CSV=… PEAKS_JSON=data/peaks/<new>.json python tools/build_peaks.py`.
4. Check it on a second instance (`DASH_PORT=8061`, the variables above, and
   `SAT_URL=https://www.glacier-evolution.nat.fau.de/sat/{z}/{y}/{x}` for the satellite image), and with
   `python tools/smoke_test.py --url http://127.0.0.1:8061`.
5. Switch: rename the store folders (`data/glacier_store` → old, the new one → `data/glacier_store`, the same for
   `_full`), point the defaults in `code/dash3d/config.py` at the new glacier and peak lists, and restart the
   service (see deploy/README.md). The ice requests carry a fingerprint of the data (`dv=`, `store.DATA_VERSION`),
   so nothing old comes from nginx's or a browser's cache, and open pages are asked to reload.

## Run locally

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python tools/build_glacier_store.py              # once, needs the NetCDF files
python -I tools/pack_glacier_store.py data/glacier_store_full data/glacier_store
cd code && DASH_PORT=8060 python glacier_dashboard_3d.py      # http://127.0.0.1:8060
```

## Links to a view

The address bar always reflects the current view, so it can be bookmarked or shared, e.g.
`/?glacier=RGI2000-v7.0-G-11-01522&scenario=ssp5_8_5&property=thk&year=2060`.
`glacier=all` shows all glaciers; `property` is one of `thk`, `velsurf_mag`, `smb`, `mean_temp`;
`view=lon,lat,zoom,bearing,pitch` is the camera; without it the map flies to the glacier. `/` is in the
browser's language, `/en` and `/de` in English or German. Links from the RCP run (`scenario=rcp_…`) open the
default scenario, SSP2-4.5.

The link preview (Mastodon, Slack, messengers) uses `code/assets/preview.jpg` (1200 × 630, a screenshot of the
map; its URL carries a hash of the file, so a new one is fetched again) and the page description in
`code/dash3d/layout.py`; set `SITE_URL` if the site moves to another address.
