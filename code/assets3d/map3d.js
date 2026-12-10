/* Full-window 3D glacier map (MapLibre GL).
   - terrain: static (DEM + model bedrock), served as terrarium tiles; never reloaded
   - ice: a custom WebGL layer draws every glacier in view as a 3D surface (bedrock + thickness) coloured by
     the chosen property; a year step fetches one small binary block for all glaciers in view
   - dots for the zoomed-out view
   Driven from Dash through window.Map3D.render(state, cfg). */
(function () {
  "use strict";

  const S = {
    map: null, loaded: false, cfg: null, state: null, appliedTheme: null, appliedVar: null, rgi: null,
    glaciers: new Map(),        // rgi -> GPU record
    pending: new Map(),         // rgi -> GPU record at a new level of detail, waiting for its ice (sync)
    visible: [],                // glaciers currently drawn
    frameReq: null,             // url of the frames request in flight
    frameShown: null,           // url of the frames currently drawn
    bedReq: new Set(),          // "stride|ids" bedrock requests in flight
    prefetch: new Map(),        // url -> Promise<ArrayBuffer>
    gl: null, prog: null, lut: null,
    firstFlyDone: false,
  };
  const origin = () => window.location.origin;
  const MAX_PITCH = 80;
  const DEFAULT_RGI = "RGI2000-v7.0-G-11-02596";     // Great Aletsch, for a page built before cfg.default_rgi
  const LIGHT = normalize([-0.55, -0.55, 0.65]);   // (east, north, up): the sun in the south-west, about 40° high
  // The terrain under the ice is a raster resampled from the model bedrock; the coarser the terrain tiles (the
  // further away), the more it smooths narrow valleys upwards. Lift the ice by about a tenth of the terrain
  // tile resolution so it is not hidden there; invisible at that distance.
  const lift = (zoom) => Math.min(Math.max(0.1 * 40075016 / 256 / 2 ** zoom * Math.cos(46.5 * Math.PI / 180), 0.5), 150);

  // the atmosphere: a halo around the globe when zoomed out, a light haze at the horizon close up
  const ATMOSPHERE = ["interpolate", ["linear"], ["zoom"], 0, 1, 6, 0.8, 9, 0.4];
  const LOOK = {
    dark: {
      background: "#202020",
      hillshade: { "hillshade-exaggeration": 0.6, "hillshade-shadow-color": "#000", "hillshade-highlight-color": "#a8a8a8",
                   "hillshade-accent-color": "#1a1a1a" },
      // a daytime sky over the satellite image (it was night-blue for the former dark hillshade): blue above, a
      // pale haze at the horizon; space around the globe stays black (stars layer, #map3d in style3d.css)
      sky: { "sky-color": "#6f9fd0", "horizon-color": "#d9e6f0", "fog-color": "#c9d6e0", "sky-horizon-blend": 0.7,
             "horizon-fog-blend": 0.5, "fog-ground-blend": 0.9, "atmosphere-blend": ATMOSPHERE },
    },
    light: {
      background: "#ececec",
      hillshade: { "hillshade-exaggeration": 0.5, "hillshade-shadow-color": "#6b6b6b", "hillshade-highlight-color": "#fff",
                   "hillshade-accent-color": "#8a8a8a" },
      sky: { "sky-color": "#bcd6ec", "horizon-color": "#eef3f7", "fog-color": "#f4f4f4", "sky-horizon-blend": 0.6,
             "horizon-fog-blend": 0.6, "fog-ground-blend": 0.85, "atmosphere-blend": ATMOSPHERE },
    },
  };

  // Space behind the globe: stars on a sphere fixed to the Earth, projected with the map's camera (centre, bearing,
  // tilt, field of view), so the sky turns with the globe, and the atmosphere's glow around the globe, from the
  // camera's real position (each pixel's ray: the closer it passes the Earth, the brighter; tilted, a blue haze
  // over the horizon). A WebGL layer drawn last at the far depth: the globe, the terrain and the ice cover it, it
  // shows only in empty space. Generated here (no image to load), the same on every visit (seeded). The stars
  // fade out between zoom 6 and 8, where the globe fills the screen anyway; the glow with the globe (zoom 9-10).
  const STARS_FADE = [6, 8];
  const STARS_N = 16000, MILKY_N = 9000, CLOUDS_N = 420;   // all sky: about a tenth is in view on a wide screen

  // per point: direction (x, y, z), brightness 0..1, kind (0 warm, 1 blue, 2 white star, 3 a cloud of the Milky Way)
  function makeSky() {
    let seed = 20261209;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    // the Milky Way: a great circle about this pole (tilted against the equator, as in the real sky)
    const pole = normalize([0.35, -0.55, 0.76]);
    const a = normalize([pole[1], -pole[0], 0]);
    const b = [pole[1] * a[2] - pole[2] * a[1], pole[2] * a[0] - pole[0] * a[2], pole[0] * a[1] - pole[1] * a[0]];
    const onBand = (spread) => {
      const t = 2 * Math.PI * rnd(), h = spread * gauss(), c = Math.cos(h), s = Math.sin(h);
      return [0, 1, 2].map((i) => c * (Math.cos(t) * a[i] + Math.sin(t) * b[i]) + s * pole[i]);
    };
    const n = STARS_N + MILKY_N + CLOUDS_N, v = new Float32Array(5 * n);
    for (let i = 0; i < n; i++) {
      let d, m, k;
      if (i < STARS_N) {                                 // uniform over the sphere; most faint, a few bright
        const z = 2 * rnd() - 1, t = 2 * Math.PI * rnd(), r = Math.sqrt(1 - z * z);
        d = [r * Math.cos(t), r * Math.sin(t), z]; m = rnd() ** 4;
      } else if (i < STARS_N + MILKY_N) { d = onBand(0.12); m = 0.25 * rnd() ** 2; }
      else { d = onBand(0.07); m = rnd(); }              // a cloud: m is its size
      const tint = rnd();
      k = i >= STARS_N + MILKY_N ? 3 : tint < 0.15 ? 0 : tint < 0.35 ? 1 : 2;
      v.set([d[0], d[1], d[2], m, k], 5 * i);
    }
    return v;
  }

  const STARS_VS = `#version 300 es
precision highp float;
in vec3 a_dir; in vec2 a_mk;
uniform vec3 u_R, u_U, u_F;
uniform vec2 u_half, u_c;          // half the drawing buffer; the centre of the view (device pixels, from bottom left)
uniform float u_f, u_dpr, u_diag, u_maxsize;
out float v_a, v_kind; out vec3 v_col;
void main() {
  float zf = dot(a_dir, u_F);
  if (zf < 0.15) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
  vec2 s = u_f * vec2(dot(a_dir, u_R), dot(a_dir, u_U)) / zf;
  gl_Position = vec4((s + u_c) / u_half - 1.0, 1.0, 1.0);   // the far depth: anything drawn covers it
  float m = a_mk.x, k = a_mk.y;
  v_kind = k;
  if (k > 2.5) { gl_PointSize = min((0.06 + 0.1 * m) * u_diag * 2.0, u_maxsize); v_a = 0.05; v_col = vec3(0.59, 0.63, 0.76); }
  else {
    gl_PointSize = (1.5 + 9.0 * m) * u_dpr;
    v_a = 0.3 + 0.7 * m;
    v_col = k < 0.5 ? vec3(1.0, 0.84, 0.67) : k < 1.5 ? vec3(0.71, 0.8, 1.0) : vec3(0.92, 0.94, 1.0);
  }
}`;
  const STARS_FS = `#version 300 es
precision mediump float;
in float v_a, v_kind; in vec3 v_col;
uniform float u_op;
out vec4 o;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  if (r > 1.0) discard;
  float g = (1.0 - r) * (1.0 - r);
  float a = v_kind > 2.5 ? v_a * g : v_a * (smoothstep(0.35, 0.0, r) + 0.3 * g);   // a core and a faint glow
  o = vec4(v_col * a, a) * u_op;                     // premultiplied, as MapLibre's canvas
}`;
  const GLOW_VS = `#version 300 es
in vec2 a_xy;
void main() { gl_Position = vec4(a_xy, 1.0, 1.0); }`;
  // the ray through this pixel from the camera C (Earth radii, Earth-fixed); h: how far above the surface it
  // passes at its closest (0 at the limb). A thin bright rim and a wide faint glow, light blue to deep blue.
  const GLOW_FS = `#version 300 es
precision highp float;
uniform vec3 u_C, u_R, u_U, u_F;
uniform vec2 u_c;
uniform float u_f, u_op;
out vec4 o;
void main() {
  vec3 d = normalize(u_F * u_f + u_R * (gl_FragCoord.x - u_c.x) + u_U * (gl_FragCoord.y - u_c.y));
  float t = max(-dot(u_C, d), 0.0);
  float h = max(length(u_C + t * d) - 1.0, 0.0);
  float a = 0.55 * exp(-h / 0.016) + 0.22 * exp(-h / 0.08);
  vec3 col = mix(vec3(0.14, 0.3, 0.8), vec3(0.66, 0.84, 1.0), exp(-h / 0.035));
  a = min(a, 1.0) * u_op;
  o = vec4(col * a, a);
}`;

  // MapLibre's camera (its transform): public as map.transform up to MapLibre 5, internal in 6 (vendored, fixed)
  const camTransform = (map) => map.transform || (map._camera && map._camera.transform) || null;

  const starsLayer = {
    id: "stars", type: "custom", renderingMode: "3d",
    onAdd(map, gl) {
      const sh = (type, src) => {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
      };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, STARS_VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, STARS_FS));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = (n) => gl.getUniformLocation(p, n);
      const sky = makeSky();
      this.n = sky.length / 5;
      this.buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
      gl.bufferData(gl.ARRAY_BUFFER, sky, gl.STATIC_DRAW);
      this.P = { p, a_dir: gl.getAttribLocation(p, "a_dir"), a_mk: gl.getAttribLocation(p, "a_mk"), R: u("u_R"), U: u("u_U"),
                 F: u("u_F"), half: u("u_half"), c: u("u_c"), f: u("u_f"), dpr: u("u_dpr"), diag: u("u_diag"), maxsize: u("u_maxsize"),
                 op: u("u_op") };
      this.maxsize = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1];
      const g = gl.createProgram();
      gl.attachShader(g, sh(gl.VERTEX_SHADER, GLOW_VS)); gl.attachShader(g, sh(gl.FRAGMENT_SHADER, GLOW_FS));
      gl.linkProgram(g);
      if (!gl.getProgramParameter(g, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(g));
      const ug = (n) => gl.getUniformLocation(g, n);
      this.G = { p: g, a_xy: gl.getAttribLocation(g, "a_xy"), C: ug("u_C"), R: ug("u_R"), U: ug("u_U"), F: ug("u_F"),
                 c: ug("u_c"), f: ug("u_f"), op: ug("u_op") };
      this.quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    },
    render(gl) {
      const map = S.map, [fa, fb] = STARS_FADE, zoom = map.getZoom();
      const op = Math.min(Math.max((fb - zoom) / (fb - fa), 0), 1);
      // the glow needs the globe's camera (MapLibre's unit sphere: y to the north pole, z to longitude 0)
      const globe = map.style && map.style.projection ? map.style.projection.transitionState : 0;
      const tr = camTransform(map), cp = tr && tr.cameraPosition;
      const gop = cp && cp.length === 3 && Math.hypot(cp[0], cp[1], cp[2]) > 1 ? globe : 0;
      if (!op && !gop) return;
      // the camera in Earth-fixed coordinates: looking at the centre from above, tilted towards the top of the screen
      const ctr = map.getCenter(), D = Math.PI / 180;
      const lam = ctr.lng * D, phi = ctr.lat * D, bea = map.getBearing() * D, pit = map.getPitch() * D;
      const up0 = [Math.cos(phi) * Math.cos(lam), Math.cos(phi) * Math.sin(lam), Math.sin(phi)];
      const east = [-Math.sin(lam), Math.cos(lam), 0];
      const north = [-Math.sin(phi) * Math.cos(lam), -Math.sin(phi) * Math.sin(lam), Math.cos(phi)];
      const u = [0, 1, 2].map((i) => north[i] * Math.cos(bea) + east[i] * Math.sin(bea));   // up on the screen
      const R = [0, 1, 2].map((i) => east[i] * Math.cos(bea) - north[i] * Math.sin(bea));   // right on the screen
      let F = [0, 1, 2].map((i) => -up0[i] * Math.cos(pit) + u[i] * Math.sin(pit));        // forward
      let U = [0, 1, 2].map((i) => up0[i] * Math.sin(pit) + u[i] * Math.cos(pit));
      const C = gop ? [cp[2], cp[0], cp[1]] : null;
      if (C) {     // forward exactly at the centre as MapLibre places it, up square to it: the glow hugs the globe
        F = normalize([0, 1, 2].map((i) => up0[i] - C[i]));
        const k = U[0] * F[0] + U[1] * F[1] + U[2] * F[2];
        U = normalize([0, 1, 2].map((i) => U[i] - k * F[i]));
      }
      const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, cv = map.getCanvas();
      const dpr = W / (cv.clientWidth || W), pad = map.getPadding ? map.getPadding() : { top: 0, bottom: 0, left: 0, right: 0 };
      const cx = (cv.clientWidth + pad.left - pad.right) / 2 * dpr, cy = H - (cv.clientHeight + pad.top - pad.bottom) / 2 * dpr;
      const fov = map.getVerticalFieldOfView ? map.getVerticalFieldOfView() : 36.87;
      const f = H / 2 / Math.tan(fov * D / 2);
      if (gl.bindVertexArray) gl.bindVertexArray(null);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(false);   // only where nothing was drawn
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (gop) {
        const G = this.G;
        gl.useProgram(G.p);
        gl.uniform3fv(G.C, C); gl.uniform3fv(G.R, R); gl.uniform3fv(G.U, U); gl.uniform3fv(G.F, F);
        gl.uniform2f(G.c, cx, cy); gl.uniform1f(G.f, f); gl.uniform1f(G.op, gop);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
        gl.enableVertexAttribArray(G.a_xy);
        gl.vertexAttribPointer(G.a_xy, 2, gl.FLOAT, false, 8, 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.disableVertexAttribArray(G.a_xy);
      }
      if (op) {
        const P = this.P;
        gl.useProgram(P.p);
        gl.uniform3fv(P.R, R); gl.uniform3fv(P.U, U); gl.uniform3fv(P.F, F);
        gl.uniform2f(P.half, W / 2, H / 2);
        gl.uniform2f(P.c, cx, cy);
        gl.uniform1f(P.f, f);
        gl.uniform1f(P.dpr, dpr);
        gl.uniform1f(P.diag, Math.hypot(W, H));
        gl.uniform1f(P.maxsize, this.maxsize);
        gl.uniform1f(P.op, op);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
        gl.enableVertexAttribArray(P.a_dir); gl.enableVertexAttribArray(P.a_mk);
        gl.vertexAttribPointer(P.a_dir, 3, gl.FLOAT, false, 20, 0);
        gl.vertexAttribPointer(P.a_mk, 2, gl.FLOAT, false, 20, 12);
        gl.drawArrays(gl.POINTS, 0, this.n);
        gl.disableVertexAttribArray(P.a_dir); gl.disableVertexAttribArray(P.a_mk);
      }
      gl.depthMask(true);
    },
  };

  function normalize(v) { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }

  // ---------------------------------------------------------------- level of detail
  // Target cell size on screen by zoom; each glacier skips cells (stride 1, 2, 4, 8) to get close to it,
  // so 25 m and 100 m model grids end up at a similar resolution. Coarse grids (Aletsch, 100 m) keep their full
  // resolution one step longer: they have little to spare.
  function targetCell(zoom) {
    return zoom >= 11.5 ? 25 : zoom >= 10.5 ? 50 : zoom >= 9.5 ? 100 : zoom >= 8.5 ? 200 : zoom >= 7.5 ? 400 : 800;
  }
  function strideFor(rgi, zoom) {
    const dx = S.cfg.meshes[rgi].dx, r = targetCell(zoom) / dx / (dx >= 100 ? 2 : 1);
    return r >= 8 ? 8 : r >= 4 ? 4 : r >= 2 ? 2 : 1;
  }
  const dims = (m, s) => [Math.ceil(m.nx / s), Math.ceil(m.ny / s)];

  // ---------------------------------------------------------------- WebGL ice layer
  // MapLibre's projection prelude comes first (args.shaderData): on the globe it provides projectToSphere, the
  // far-side clipping plane and the globe/flat transition. a_pos is relative to the glacier's origin (Mercator).
  const VS = `
    uniform float u_zscale; uniform float u_lift; uniform float u_zbias;
    in vec2 a_pos; in vec4 a_zn; in vec2 a_ti;
    out vec3 v_n; out float v_t; out float v_ice; out float v_side; out vec2 v_xy; out float v_lake;
    void main() {
    #ifdef GROUND
      // the ground: a_zn.w carries the smoothed lake outline instead of the normal's z (rebuilt, it points up)
      v_n = vec3(a_zn.yz, sqrt(max(1.0 - dot(a_zn.yz, a_zn.yz), 0.0))); v_lake = a_zn.w;
    #else
      v_n = a_zn.yzw; v_lake = 0.0;
    #endif
      v_t = a_ti.x; v_ice = a_ti.y;
      v_xy = a_pos / u_zscale;                                     // metres from the glacier's origin (GROUND_FS)
      float elev = a_zn.x + u_lift;                                // metres
    #ifdef GLOBE
      vec3 sphere = projectToSphere(a_pos);                        // origin in u_projection_tile_mercator_coords
      v_side = dot(sphere, u_projection_clipping_plane.xyz) + u_projection_clipping_plane.w;   // < 0: far side
      // MapLibre's projection for the terrain, so ice and ground get the same position and the same kind of depth
      // (on the globe: the distance from the clipping plane), also while the globe blends into the flat map
      gl_Position = interpolateProjection(a_pos, sphere, elev);
      // that depth spans the planet, coarse for thin ice on the ground: a small bias towards the camera
      gl_Position.z -= u_zbias * gl_Position.w;
    #else
      v_side = 1.0;
      gl_Position = u_projection_matrix * vec4(a_pos, elev * u_zscale, 1.0);
    #endif
    }`;
  const FS = `
    precision mediump float;
    uniform sampler2D u_lut; uniform vec3 u_light;
    in vec3 v_n; in float v_t; in float v_ice; in float v_side;
    out vec4 o;
    void main() {
      // fades out between 0.38 and 0.44 of the smoothed ice (applyFrame): a soft outline instead of a pixel staircase
      float a = smoothstep(0.38, 0.44, v_ice);
      if (a <= 0.0 || v_side < 0.0) discard;
      vec3 c = v_t < -0.5 ? vec3(0.6) : texture(u_lut, vec2(clamp(v_t, 0.0, 1.0) * 0.99609375 + 0.001953125, 0.5)).rgb;
      float l = 0.5 + 0.6 * max(dot(normalize(v_n), u_light), 0.0);
      o = vec4(c * l * a, a);                         // premultiplied (render)
    }`;

  // the satellite image without its glaciers, under the model's ice (setGroundRef). Same vertex shader (GROUND) with
  // a_zn = (bedrock or lake surface, normal x, y, smoothed lake), a_ti = (smoothed reference ice, lake depth in m).
  // Both outlines are cut here, per pixel, like the ice's: cut per vertex they ran in teeth along the triangles
  // on diagonal edges (100 m cells on the Aletsch). The image shows the ice of about
  // 2020; this covers it with rock, lit like the ice, with a little noise, and the lakes in bedrock hollows.
  // Colours: rock from the deglaciated forefields in the coarse image (zoom 11, SAT_HI_MAXZOOM), 25th and 75th
  // percentile; the noise no finer than its ~50 m pixels.
  const GROUND_FS = `
    precision highp float;
    uniform vec3 u_light;
    in vec3 v_n; in float v_t; in float v_ice; in float v_side; in vec2 v_xy; in float v_lake;
    out vec4 o;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
    }
    void main() {
      float lake = smoothstep(0.42, 0.5, v_lake);
      float a = max(smoothstep(0.01, 0.11, v_t), lake);
      if (a <= 0.0 || v_side < 0.0) discard;
      float n = 0.5 * noise(v_xy / 180.0) + 0.3 * noise(v_xy / 70.0) + 0.2 * noise(v_xy / 35.0);
      // grey-brown rock as in the imagery around (Esri's coarse mosaic: green ~5% below red, blue ~19%; the tones in
      // desnow match), shaded by the slope so ridges and gullies show
      vec3 rock = mix(vec3(0.445, 0.42, 0.35), vec3(0.61, 0.58, 0.50), smoothstep(0.25, 0.75, n));
      vec3 c = rock * (0.32 + 0.88 * max(dot(normalize(v_n), u_light), 0.0));
      // water: milky turquoise at the shore, darker blue-green where deep
      vec3 water = mix(vec3(0.40, 0.55, 0.55), vec3(0.11, 0.24, 0.30), smoothstep(1.0, 25.0, v_ice));
      c = mix(c, water * (0.95 + 0.1 * n), lake);
      o = vec4(c * a, a);                              // premultiplied
    }`;

  function compile(gl, shaderData, fs = FS, defines = "") {
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    // GLSL ES 3.00, the language of MapLibre's prelude (MapLibre 6 needs WebGL 2); #version must come first
    const vs = `#version 300 es\nprecision highp float;\n${shaderData.vertexShaderPrelude}\n${shaderData.define}\n${defines}${VS}`;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, `#version 300 es\n${fs}`));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return {
      p, a_pos: gl.getAttribLocation(p, "a_pos"), a_zn: gl.getAttribLocation(p, "a_zn"), a_ti: gl.getAttribLocation(p, "a_ti"),
      u_matrix: gl.getUniformLocation(p, "u_projection_matrix"), u_zscale: gl.getUniformLocation(p, "u_zscale"),
      u_tile: gl.getUniformLocation(p, "u_projection_tile_mercator_coords"),
      u_clip: gl.getUniformLocation(p, "u_projection_clipping_plane"),
      u_transition: gl.getUniformLocation(p, "u_projection_transition"),
      u_fallback: gl.getUniformLocation(p, "u_projection_fallback_matrix"),
      u_lift: gl.getUniformLocation(p, "u_lift"), u_zbias: gl.getUniformLocation(p, "u_zbias"),
      u_lut: gl.getUniformLocation(p, "u_lut"), u_light: gl.getUniformLocation(p, "u_light"),
    };
  }

  function setLut(variable) {
    const gl = S.gl, lut = S.cfg.vars[variable].lut, px = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) { px[i * 4] = lut[i * 3]; px[i * 4 + 1] = lut[i * 3 + 1]; px[i * 4 + 2] = lut[i * 3 + 2]; px[i * 4 + 3] = 255; }
    gl.bindTexture(gl.TEXTURE_2D, S.lut);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
  }

  const iceLayer = {
    id: "ice", type: "custom", renderingMode: "3d",
    onAdd(map, gl) {
      S.gl = gl;
      if (!(window.WebGL2RenderingContext && gl instanceof WebGL2RenderingContext)) gl.getExtension("OES_element_index_uint");
      S.progs = {};                     // one program per projection variant ("mercator", "globe")
      S.gprogs = {};                    // the same for the ground (GROUND_FS)
      S.lut = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, S.lut);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      setLut("thk");
    },
    render(gl, args) {
      if (!S.visible.length) return;
      const sd = args.shaderData, pd = args.defaultProjectionData, M = pd.mainMatrix;
      const P = S.progs[sd.variantName] || (S.progs[sd.variantName] = compile(gl, sd));
      const globe = sd.variantName === "globe", F = pd.fallbackMatrix;
      // Between zoom 9 and 10 (see the style's projection) MapLibre blends the globe into the flat map, but tells
      // custom layers the blend is complete (pd.projectionTransition is always 1). The terrain follows the real
      // blend, so take it from the style: drawn on the pure globe, the ice would float above the ground away from
      // the centre of the view.
      const blend = globe ? S.map.style.projection.transitionState : 0;
      // the whole-Alps overview is nearly top-down and its terrain very coarse: draw the ice on top there
      // (MapLibre restores its own depth state after a custom layer)
      if (S.map.getZoom() < 8) gl.disable(gl.DEPTH_TEST);
      if (gl.bindVertexArray) gl.bindVertexArray(null);
      gl.enable(gl.BLEND);                         // the soft outline (MapLibre resets its state after this layer)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const m = new Float32Array(16);
      const pass = (P, ground) => {
        gl.useProgram(P.p);
        gl.uniform3fv(P.u_light, LIGHT);
        gl.uniform1f(P.u_lift, lift(S.map.getZoom()));
        if (globe) {
          gl.uniform1f(P.u_zbias, 1e-5 * blend);
          gl.uniformMatrix4fv(P.u_matrix, false, M);                 // positions on the unit sphere
          gl.uniform4fv(P.u_clip, pd.clippingPlane);
          gl.uniform1f(P.u_transition, blend);
        }
        gl.enableVertexAttribArray(P.a_pos); gl.enableVertexAttribArray(P.a_zn); gl.enableVertexAttribArray(P.a_ti);
        for (const G of S.visible) {
          if (ground ? !G.groundReady : !G.ready) continue;
          glacierMatrix(gl, P, G, globe, M, F, m);
          gl.bindBuffer(gl.ARRAY_BUFFER, G.posBuf);
          gl.vertexAttribPointer(P.a_pos, 2, gl.FLOAT, false, 8, 0);
          gl.bindBuffer(gl.ARRAY_BUFFER, ground ? G.groundBuf : G.dynBuf);
          gl.vertexAttribPointer(P.a_zn, 4, gl.FLOAT, false, 24, 0);
          gl.vertexAttribPointer(P.a_ti, 2, gl.FLOAT, false, 24, 16);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, G.idxBuf);
          gl.drawElements(gl.TRIANGLES, G.count, gl.UNSIGNED_INT, 0);
        }
        gl.disableVertexAttribArray(P.a_pos); gl.disableVertexAttribArray(P.a_zn); gl.disableVertexAttribArray(P.a_ti);
      };
      // over the satellite image: first the image's glaciers covered (ground), without depth so the ice always covers it
      if (S.sat) {
        const GP = S.gprogs[sd.variantName] || (S.gprogs[sd.variantName] = compile(gl, sd, GROUND_FS, "#define GROUND\n"));
        // pulled towards the camera by its steepness on screen: the terrain's triangles are not the ground's, and on
        // steep walls (100 m cells) the terrain came through it in spikes
        gl.depthMask(false);
        gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-8, -16);
        pass(GP, true);
        gl.disable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(0, 0);
        gl.depthMask(true);
      }
      gl.useProgram(P.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, S.lut);
      gl.uniform1i(P.u_lut, 0);
      pass(P, false);
    },
  };

  // the matrix that places one glacier: its origin and metres for the height
  function glacierMatrix(gl, P, G, globe, M, F, m) {
    if (globe) {
      gl.uniform4f(P.u_tile, G.ox, G.oy, 1, 1);
      // flat map = F * translate(origin) * scale(1, 1, zscale): F takes Mercator units (also for the height),
      // a_pos is relative to the origin and the elevation is in metres
      for (let i = 0; i < 4; i++) {
        m[i] = F[i]; m[4 + i] = F[4 + i]; m[8 + i] = F[8 + i] * G.zscale;
        m[12 + i] = F[i] * G.ox + F[4 + i] * G.oy + F[12 + i];
      }
      gl.uniformMatrix4fv(P.u_fallback, false, m);
    } else {
      // M * translate(origin), in double precision before the cast
      for (let i = 0; i < 12; i++) m[i] = M[i];
      for (let i = 0; i < 4; i++) m[12 + i] = M[i] * G.ox + M[4 + i] * G.oy + M[12 + i];
      gl.uniformMatrix4fv(P.u_matrix, false, m);
    }
    gl.uniform1f(P.u_zscale, G.zscale);
  }

  // ---------------------------------------------------------------- per-glacier GPU records
  function makeRecord(rgi, s, bed) {
    const gl = S.gl, m = S.cfg.meshes[rgi], [nx, ny] = dims(m, s), n = nx * ny;
    const C = m.corners.map((c) => maplibregl.MercatorCoordinate.fromLngLat(c, 0));   // TL, TR, BR, BL
    const ox = C[0].x, oy = C[0].y;
    const pos = new Float32Array(n * 2);
    for (let j = 0; j < ny; j++) {
      const v = Math.min(j * s, m.ny - 1) / (m.ny - 1);
      for (let i = 0; i < nx; i++) {
        const u = Math.min(i * s, m.nx - 1) / (m.nx - 1), k = (j * nx + i) * 2;
        const a = (1 - u) * (1 - v), b = u * (1 - v), c = u * v, d = (1 - u) * v;
        pos[k] = a * C[0].x + b * C[1].x + c * C[2].x + d * C[3].x - ox;
        pos[k + 1] = a * C[0].y + b * C[1].y + c * C[2].y + d * C[3].y - oy;
      }
    }
    const idx = new Uint32Array((nx - 1) * (ny - 1) * 6);
    let q = 0;
    for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const k = j * nx + i;
      idx[q++] = k; idx[q++] = k + nx; idx[q++] = k + 1;
      idx[q++] = k + 1; idx[q++] = k + nx; idx[q++] = k + nx + 1;
    }
    const G = {
      rgi, s, nx, ny, n, ox, oy, bed, ready: false, corners: C,
      zscale: C[0].meterInMercatorCoordinateUnits(), h: m.dx * s,
      dyn: new Float32Array(n * 6), count: idx.length,
      posBuf: gl.createBuffer(), idxBuf: gl.createBuffer(), dynBuf: gl.createBuffer(), groundBuf: gl.createBuffer(),
    };
    gl.bindBuffer(gl.ARRAY_BUFFER, G.posBuf); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, G.idxBuf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    return G;
  }

  function freeRecord(G) {
    const gl = S.gl;
    gl.deleteBuffer(G.posBuf); gl.deleteBuffer(G.idxBuf); gl.deleteBuffer(G.dynBuf); gl.deleteBuffer(G.groundBuf);
  }

  // a grid smoothed over 5x5 cells (1-4-6-4-1 weights, along rows, then columns); the clamping to the grid's border
  // only for the two cells at each end, the rest without (applyFrame runs it three times per glacier and year)
  function blurGrid(src, nx, ny) {
    const blur1 = (src, step, len, count, stride) => {
      const out = new Float32Array(nx * ny), last = len - 1;
      for (let a = 0; a < count; a++) {
        const o = a * stride;
        for (let b = 0; b < len; b++) {
          const k = o + b * step;
          if (b >= 2 && b <= last - 2) {
            out[k] = (src[k - 2 * step] + 4 * src[k - step] + 6 * src[k] + 4 * src[k + step] + src[k + 2 * step]) * 0.0625;
          } else {
            const at = (c) => o + Math.min(Math.max(c, 0), last) * step;
            out[k] = (src[at(b - 2)] + 4 * src[at(b - 1)] + 6 * src[k] + 4 * src[at(b + 1)] + src[at(b + 2)]) * 0.0625;
          }
        }
      }
      return out;
    };
    return blur1(blur1(src, 1, nx, ny, nx), nx, ny, nx, 1);
  }

  // surface, normal, colour value and ice edge per vertex for one year
  function applyFrame(G, thk, prop, variable) {
    const v = S.cfg.vars[variable], span = v.hi - v.lo, { nx, ny, bed, dyn, h } = G;
    const z = new Float32Array(G.n), ice = new Float32Array(G.n), t = new Float32Array(G.n);
    for (let k = 0; k < G.n; k++) {
      const ok = Number.isFinite(bed[k]);
      t[k] = ok ? thk[k] * 0.1 : 0; ice[k] = thk[k] >= 5 && ok ? 1 : 0;
    }
    // the ice and its thickness smoothed over 5x5 cells (blurGrid)
    const blur = (src) => blurGrid(src, nx, ny);
    // smooth: the shader cuts it at about 0.4, so the outline runs smoothly across the cells instead of along
    // their steps. The surface: the model's inside; towards the margin the lower of
    // - the ice thinning out to the bedrock (smoothed thickness, down to 0 at the outline): on gentle ground, and
    // - the ice surface around, carried on level (ext): against a steep wall the ice ends where that level meets
    //   the rock, along a smooth line, instead of climbing the wall with the bedrock in teeth, one per cell
    const top0 = new Float32Array(G.n);
    for (let k = 0; k < G.n; k++) if (ice[k]) top0[k] = bed[k] + t[k];
    const smooth = blur(ice), tb = blur(t), num = blur(top0);
    for (let k = 0; k < G.n; k++) {
      const w = smooth[k], top = bed[k] + t[k];
      const margin = Math.min(num[k] / (w || 1), bed[k] + (w * t[k] + (1 - w) * tb[k]) * Math.min(1, w / 0.8));
      const f = Math.min(Math.max((w - 0.7) / 0.3, 0), 1) * ice[k];      // 1 well inside the ice
      z[k] = w > 0 ? margin + (top - margin) * f * f * (3 - 2 * f) : top;
    }
    const vals = new Float32Array(G.n);
    let gaps = 0;
    for (let k = 0; k < G.n; k++) {
      vals[k] = variable === "thk" ? (thk[k] * 0.1 - v.lo) / span
        : prop[k] === 255 ? -1 : (v.offset + prop[k] * v.scale - v.lo) / span;
      // the model sets the SMB to -10 m/year wherever there is no ice (keeps ice from growing there): no value,
      // else the edge blends that into a red rim, also around the accumulation area
      if (variable === "smb" && !ice[k]) vals[k] = -1;
      if (vals[k] < -0.5) gaps++;
    }
    // cells without a value near the ice: the mean of their valued neighbours, three cells deep, so the soft edge
    // (it fades out over the cells around the ice) carries the ice's colour instead of blending into "no value"
    for (let pass = 0; pass < 3 && gaps; pass++) {
      const prev = vals.slice();
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        if (prev[k] >= -0.5) continue;
        let sum = 0, cnt = 0;
        if (i > 0 && prev[k - 1] >= -0.5) { sum += prev[k - 1]; cnt++; }
        if (i < nx - 1 && prev[k + 1] >= -0.5) { sum += prev[k + 1]; cnt++; }
        if (j > 0 && prev[k - nx] >= -0.5) { sum += prev[k - nx]; cnt++; }
        if (j < ny - 1 && prev[k + nx] >= -0.5) { sum += prev[k + nx]; cnt++; }
        if (cnt) vals[k] = sum / cnt;
      }
    }
    for (let j = 0; j < ny; j++) {
      const jn = Math.max(j - 1, 0), js = Math.min(j + 1, ny - 1);
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i, iw = Math.max(i - 1, 0), ie = Math.min(i + 1, nx - 1);
        const ok = Number.isFinite(z[k]);
        // where the ice ends: the smoothed ice, but at least 0.45 on ice, so narrow tongues and small patches
        // keep a (rounded) piece instead of vanishing in the smoothing
        const edge = Math.max(smooth[k], 0.45 * ice[k]);
        const val = vals[k];
        let dzdx = (z[j * nx + ie] - z[j * nx + iw]) / ((ie - iw) * h);
        let dzdn = (z[jn * nx + i] - z[js * nx + i]) / ((js - jn) * h);
        if (!Number.isFinite(dzdx)) dzdx = 0;
        if (!Number.isFinite(dzdn)) dzdn = 0;
        const nz = 1 / Math.sqrt(dzdx * dzdx + dzdn * dzdn + 1), o = k * 6;   // not Math.hypot: several times slower
        dyn[o] = ok ? z[k] : 0;
        dyn[o + 1] = -dzdx * nz; dyn[o + 2] = -dzdn * nz; dyn[o + 3] = nz;
        dyn[o + 4] = val;
        dyn[o + 5] = ok ? edge : 0;
      }
    }
    G.thk = thk; G.prop = prop; G.variable = variable;   // kept for the value under the cursor
    G.hasIce = thk.some((v) => v > 0);                      // a glacier gone in this year gets no label (iceUnder)
    const gl = S.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, G.dynBuf);
    gl.bufferData(gl.ARRAY_BUFFER, dyn, gl.DYNAMIC_DRAW);
    G.ready = true;
  }

  // ---------------------------------------------------------------- the satellite image without its glaciers
  // The satellite image shows the ice of about GROUND_REF_YEAR. Where the model had ice then (smoothed and widened by
  // a few cells, as the model's outline and the photo's never match exactly) the image is covered once, the same for
  // every year: rock on the bedrock, and lakes where the bedrock has a hollow (an overdeepening, filled up to its
  // spill point). The model's ice of the year shown is drawn on top. Only with the satellite image; light and dark
  // show the bedrock's hillshade anyway.
  const GROUND_REF_YEAR = 2020;
  const LAKE_MIN_DEPTH = 2, LAKE_MIN_CELLS = 4;   // m; smaller hollows are noise in the bedrock

  // once per glacier record: the reference ice and the lakes
  function setGroundRef(G, thk) {
    const { nx, ny, n, bed } = G, ref = new Float32Array(n);
    for (let k = 0; k < n; k++) ref[k] = thk[k] >= 5 && Number.isFinite(bed[k]) ? 1 : 0;    // >= 0.5 m (dm), as the ice (applyFrame)
    const refS = blurGrid(blurGrid(blurGrid(ref, nx, ny), nx, ny), nx, ny);   // about 3 cells wider
    // fill the hollows: priority flood from the grid's border and from cells without bedrock (outlets)
    const fill = new Float32Array(n).fill(Infinity), heap = [], done = new Uint8Array(n);
    const push = (z, k) => {
      heap.push([z, k]); let i = heap.length - 1;
      while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last; let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1; let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
        }
      }
      return top;
    };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (!Number.isFinite(bed[k])) { done[k] = 1; continue; }
      if (i === 0 || j === 0 || i === nx - 1 || j === ny - 1 || [k - 1, k + 1, k - nx, k + nx].some((q) => !Number.isFinite(bed[q]))) {
        fill[k] = bed[k]; done[k] = 1; push(bed[k], k);
      }
    }
    while (heap.length) {
      const [z, k] = pop(), i = k % nx, j = (k - i) / nx;
      for (const [di, dj] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const a = i + di, b = j + dj;
        if (a < 0 || b < 0 || a >= nx || b >= ny) continue;
        const q = b * nx + a;
        if (done[q]) continue;
        done[q] = 1; fill[q] = Math.max(bed[q], z); push(fill[q], q);
      }
    }
    // lakes: connected hollows deeper than LAKE_MIN_DEPTH somewhere, at least LAKE_MIN_CELLS cells, mostly under the
    // reference ice (others are in the image already, or are not glacier lakes)
    const depth = new Float32Array(n), seen = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      if (seen[k] || !(fill[k] - bed[k] > 0.1)) continue;
      const comp = [k]; seen[k] = 1;
      for (let c = 0; c < comp.length; c++) {
        const q = comp[c], i = q % nx;
        for (const r of [i > 0 ? q - 1 : -1, i < nx - 1 ? q + 1 : -1, q - nx, q + nx]) {
          if (r < 0 || r >= n || seen[r] || !(fill[r] - bed[r] > 0.1)) continue;
          seen[r] = 1; comp.push(r);
        }
      }
      let deep = 0, under = 0;
      for (const q of comp) { deep = Math.max(deep, fill[q] - bed[q]); under += refS[q] > 0.5 ? 1 : 0; }
      if (deep >= LAKE_MIN_DEPTH && comp.length >= LAKE_MIN_CELLS && under >= 0.5 * comp.length)
        for (const q of comp) depth[q] = fill[q] - bed[q];
    }
    G.ground = true;
    buildGround(G, refS, depth);
  }

  // the vertex data, once: rock where the reference ice was, water at the lakes' surface; the model's ice of the year
  // shown is drawn on top (opaque over the image)
  function buildGround(G, refS, depth) {
    const { nx, ny, n, bed, h } = G;
    const z = new Float32Array(n), inLake = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      if (!Number.isFinite(bed[k])) continue;
      z[k] = bed[k] + depth[k];
      inLake[k] = depth[k] > 0 ? 1 : 0;
    }
    const lakeS = blurGrid(inLake, nx, ny);       // cut at about 0.45 in GROUND_FS: a smooth shore
    const out = new Float32Array(n * 6);
    for (let j = 0; j < ny; j++) {
      const jn = Math.max(j - 1, 0), js = Math.min(j + 1, ny - 1);
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i, iw = Math.max(i - 1, 0), ie = Math.min(i + 1, nx - 1);
        let dzdx = (z[j * nx + ie] - z[j * nx + iw]) / ((ie - iw) * h);
        let dzdn = (z[jn * nx + i] - z[js * nx + i]) / ((js - jn) * h);
        if (!Number.isFinite(bed[j * nx + ie]) || !Number.isFinite(bed[j * nx + iw])) dzdx = 0;
        if (!Number.isFinite(bed[jn * nx + i]) || !Number.isFinite(bed[js * nx + i])) dzdn = 0;
        const nz = 1 / Math.sqrt(dzdx * dzdx + dzdn * dzdn + 1), o = k * 6, ok = Number.isFinite(bed[k]);
        out[o] = z[k]; out[o + 1] = -dzdx * nz; out[o + 2] = -dzdn * nz; out[o + 3] = ok ? lakeS[k] : 0;
        out[o + 4] = ok ? refS[k] : 0; out[o + 5] = depth[k];
      }
    }
    const gl = S.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, G.groundBuf);
    gl.bufferData(gl.ARRAY_BUFFER, out, gl.STATIC_DRAW);
    G.groundReady = true;
  }

  // the data's version in every ice request (cfg.data_version, store.py): after new model data the URLs differ,
  // so nothing comes from nginx's or the browser's cache of the old data (the ids are places in the glacier list)
  const dataArg = () => (S.cfg && S.cfg.data_version ? `&dv=${S.cfg.data_version}` : "");
  const refUrl = (items) => `${origin()}/api3d/frames?scenario=${S.state.scenario}&var=thk&year=${
    Math.min(Math.max(GROUND_REF_YEAR, S.cfg.years[0]), S.cfg.years[1])}&ids=${idList(items)}${dataArg()}`;
  // the reference ice for the records that lack it (satellite image on), one request at a time
  function syncGround(ids) {
    if (!S.sat || S.groundReq) return;
    const items = [];
    for (const r of ids) for (const G of [S.glaciers.get(r), S.pending.get(r)]) if (G && !G.ground) items.push([r, G.s, G]);
    if (!items.length) return;
    const url = S.groundReq = refUrl(items), gl = S.gl;
    let ok = false;
    fetchBuf(url).then((buf) => {
      if (S.gl !== gl) return;
      let off = 0;
      for (const [r, s, G] of items) {
        const [nx, ny] = dims(S.cfg.meshes[r], s), n = nx * ny;
        const thk = new Uint16Array(buf, off, n); off += n * 2;
        if (S.glaciers.get(r) === G || S.pending.get(r) === G) setGroundRef(G, thk);
      }
      ok = true;
      S.map.triggerRepaint();
    }).catch(() => {}).finally(() => { S.groundReq = null; retryLater(ok); });
  }

  // ---------------------------------------------------------------- data loading
  function fetchBuf(url) {
    if (S.prefetch.has(url)) { const p = S.prefetch.get(url); S.prefetch.delete(url); return p; }
    return fetch(url).then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); });
  }

  const idList = (items) => items.map(([r, s]) => `${S.cfg.meshes[r].k}:${s}`).join(",");
  function framesUrl(items, st, year) {
    return `${origin()}/api3d/frames?scenario=${st.scenario}&var=${st.variable}&year=${year}&ids=${idList(items)}${dataArg()}`;
  }

  function wantedGlaciers() {
    const map = S.map, zoom = map.getZoom();
    const b = map.getBounds(), c = map.getCenter();
    const out = [];
    for (const [rgi, m] of Object.entries(S.cfg.meshes)) {
      const [w, s, e, n] = m.bbox;
      if (e < b.getWest() || w > b.getEast() || n < b.getSouth() || s > b.getNorth()) continue;
      out.push([(w + e) / 2 - c.lng, (s + n) / 2 - c.lat, rgi]);
    }
    out.sort((p, q) => (p[0] ** 2 + p[1] ** 2) - (q[0] ** 2 + q[1] ** 2));
    return out.slice(0, zoom < 9.5 ? 400 : zoom < 11.5 ? 150 : 70).map((p) => p[2]).sort();
  }

  // bring the drawn glaciers in line with the view and the state (scenario, property, year)
  function sync() {
    if (!S.loaded || !S.state) return;
    const st = S.state, zoom = S.map.getZoom(), ids = wantedGlaciers();
    const want = ids.map((r) => [r, strideFor(r, zoom)]);
    // a glacier at a new level of detail is loaded beside the drawn one (S.pending) and replaces it only once its ice
    // has arrived too, so it never vanishes in between; back at the drawn level, the one loading is dropped
    const have = (r, s) => { const G = S.glaciers.get(r), P = S.pending.get(r); return (G && G.s === s) || (P && P.s === s); };
    for (const [r, s] of want) {
      const G = S.glaciers.get(r), P = S.pending.get(r);
      if (P && G && G.s === s) { freeRecord(P); S.pending.delete(r); }
    }

    const missing = want.filter(([r, s]) => !have(r, s));
    const bedKey = idList(missing);
    if (missing.length && !S.bedReq.has(bedKey)) {
      S.bedReq.add(bedKey);
      const gl = S.gl;
      let ok = false;
      // with the satellite image, the reference ice comes along (syncGround), so a new level of detail never
      // takes over without its ground
      const withRef = S.sat;
      Promise.all([fetchBuf(`${origin()}/api3d/beds?enc=d16&ids=${bedKey}${dataArg()}`), withRef ? fetchBuf(refUrl(missing)).catch(() => null) : null])
      .then(([buf, refBuf]) => {
        if (S.gl !== gl) return;               // the WebGL context was replaced meanwhile (contextRestored)
        // enc=d16 (api.py): decimetres as uint16 differences from the cell before; a server from before it
        // answers float32, twice the length
        const cells = missing.reduce((a, [r, s]) => { const [nx, ny] = dims(S.cfg.meshes[r], s); return a + nx * ny; }, 0);
        const d16 = buf.byteLength === 2 * cells;
        let off = 0, roff = 0;
        for (const [r, s] of missing) {
          const [nx, ny] = dims(S.cfg.meshes[r], s), n = nx * ny;
          let bed;
          if (d16) {
            const d = new Uint16Array(buf, off, n); off += n * 2;
            bed = new Float32Array(n);
            for (let i = 0, v = 0; i < n; i++) { v = (v + d[i]) & 0xffff; bed[i] = v / 10; }
          } else { bed = new Float32Array(buf, off, n); off += n * 4; }
          const old = S.glaciers.get(r), loading = S.pending.get(r);
          if (loading) { freeRecord(loading); S.pending.delete(r); }
          const G = makeRecord(r, s, bed);
          if (refBuf && refBuf.byteLength >= roff + n * 2) setGroundRef(G, new Uint16Array(refBuf, roff, n));
          roff += n * 2;
          if (old && old.ready) S.pending.set(r, G);
          else { if (old) freeRecord(old); S.glaciers.set(r, G); }
        }
        ok = true;
      }).catch(() => {}).finally(() => {
        S.bedReq.delete(bedKey); S.frameShown = null;
        retryLater(ok);                         // a failure (busy server, network) is tried again after a pause
      });
    }

    syncGround(ids);
    // draw what is loaded (at its current level of detail) until the rest arrives
    S.visible = ids.map((r) => S.glaciers.get(r)).filter(Boolean);
    S.map.triggerRepaint();
    const ready = want.filter(([r, s]) => have(r, s));
    if (!ready.length) { S.frameShown = null; return; }

    const url = framesUrl(ready, st, st.year);
    if (url === S.frameShown || url === S.frameReq) return;
    S.frameReq = url;
    fetchBuf(url).then((buf) => {
      if (S.frameReq !== url) return;          // a newer request took over
      if (buf.byteLength < ready.reduce((sum, [r, s]) => { const [nx, ny] = dims(S.cfg.meshes[r], s); return sum + nx * ny * 2; }, 0))
        throw new Error("short");               // not a frame (an error page from a read-ahead)
      let off = 0;
      for (const [r, s] of ready) {
        const G = S.glaciers.get(r), P = S.pending.get(r);
        const [nx, ny] = dims(S.cfg.meshes[r], s), n = nx * ny;
        const thk = new Uint16Array(buf, off, n); off += n * 2;
        let prop = null;
        if (st.variable !== "thk") { prop = new Uint8Array(buf, off, n); off += n + (n % 2); }
        if (P && P.s === s) {                  // the new level of detail is complete: it takes over
          applyFrame(P, thk, prop, st.variable);
          if (G) freeRecord(G);
          S.glaciers.set(r, P); S.pending.delete(r);
        } else if (G && G.s === s) applyFrame(G, thk, prop, st.variable);
      }
      S.visible = ids.map((r) => S.glaciers.get(r)).filter(Boolean);
      S.frameShown = url; S.failures = 0;
      if (S.hover) showHover();            // the label follows the shown year
      S.map.triggerRepaint();
      if (st.playing && st.year < S.cfg.years[1]) {   // read ahead: the next year of the same glaciers (none after
        const nu = framesUrl(ready, st, st.year + 1);   // the last: the timelapse stops there, clientside.py)
        if (!S.prefetch.has(nu)) S.prefetch.set(nu, fetch(nu).then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }));
        while (S.prefetch.size > 4) S.prefetch.delete(S.prefetch.keys().next().value);
      }
    }).catch(() => {
      if (S.frameReq === url) { S.frameReq = null; retryLater(false); }   // else the ice would wait for the next move
    }).finally(() => {
      if (S.frameReq === url) S.frameReq = null;
    });

    // free GPU memory of glaciers far away
    const keep = new Set(ids);
    for (const [r, P] of S.pending) if (!keep.has(r)) { freeRecord(P); S.pending.delete(r); }
    if (S.glaciers.size > 250) {
      for (const [r, G] of S.glaciers) {
        if (keep.has(r)) continue;
        freeRecord(G); S.glaciers.delete(r);
        if (S.glaciers.size <= 180) break;
      }
    }
  }

  // sync again: at once after a success, after a pause growing to 8 s after failures in a row (a busy server answers
  // 429 when a whole room opens the page at once), one pending retry at a time
  function retryLater(ok) {
    if (ok) { S.failures = 0; sync(); return; }
    if (S.retryTimer) return;
    S.failures = (S.failures || 0) + 1;
    S.retryTimer = setTimeout(() => { S.retryTimer = null; sync(); }, Math.min(1000 * 2 ** (S.failures - 1), 8000));
  }

  // ---------------------------------------------------------------- camera in the address bar
  // ?view=lon,lat,zoom,bearing,pitch, so a shared link opens the same view
  function viewFromUrl() {
    const v = (new URLSearchParams(window.location.search).get("view") || "").split(",").map(Number);
    if (v.length !== 5 || v.some((x) => !Number.isFinite(x))) return null;
    const [lng, lat, zoom, bearing, pitch] = v;
    if (Math.abs(lng) > 180 || Math.abs(lat) > 85 || zoom < 0 || zoom > 22) return null;
    return { center: [lng, lat], zoom, bearing, pitch: Math.min(Math.max(pitch, 0), MAX_PITCH) };
  }

  function viewToUrl() {
    const m = S.map, c = m.getCenter();
    const v = [c.lng.toFixed(4), c.lat.toFixed(4), m.getZoom().toFixed(2), m.getBearing().toFixed(0), m.getPitch().toFixed(0)];
    const p = new URLSearchParams(window.location.search);
    p.set("view", v.join(","));
    p.delete("peak");                  // links from the former summit view
    window.history.replaceState(window.history.state, "", window.location.pathname + "?" + p.toString());
  }

  // the glacier the link was made for (null = all glaciers); its view comes from the link, so no flight to it
  function urlGlacier() {
    const g = new URLSearchParams(window.location.search).get("glacier");
    return g === "all" ? null : g;
  }

  // ---------------------------------------------------------------- first-visit hint
  const INTRO_KEY = "glacier3d-intro-closed";
  function showIntro() {
    const el = document.getElementById("intro");
    let closed = false;
    try { closed = localStorage.getItem(INTRO_KEY) === "1"; } catch (e) { /* storage blocked: show it */ }
    if (el && !closed) el.classList.remove("is-hidden");
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest || !e.target.closest("#intro_close")) return;
    const el = document.getElementById("intro");
    if (el) el.classList.add("is-hidden");
    try { localStorage.setItem(INTRO_KEY, "1"); } catch (err) { /* only remembered where storage works */ }
  });

  // ---------------------------------------------------------------- map
  // the terrain tiles (DEM + model bedrock), for the 3D terrain and, as a second source, for the hillshade
  const demSource = (cfg) => ({ type: "raster-dem", tiles: [origin() + cfg.terrain_url], tileSize: 256,
                                encoding: "terrarium", maxzoom: cfg.dem_maxzoom });
  const TERRAIN = { source: "dem", exaggeration: 1.0 };
  // lit from the south-west like the ice (LIGHT), fixed to the map so the shadows stay put when it turns
  const HILLSHADE = { id: "hillshade", type: "hillshade", source: "dem-hs",
                      paint: { "hillshade-illumination-direction": 225, "hillshade-illumination-anchor": "map" } };
  // the satellite image: Esri World Imagery through our server's cache (cfg.sat_url; credited on the map and in the
  // Impressum). It has its own light and shadow, so the hillshade is hidden under it.
  // Two sources, to keep our server's tile cache small: the whole world up to tile zoom SAT_LO_MAXZOOM (enlarged
  // beyond), and high resolution only for the Alps and their surroundings (cfg.hires_bounds, the box of the
  // full-resolution terrain). Outside that box no finer tile is ever asked for.
  // Trial: the Alps capped at zoom 11 (Esri's coarse mosaic, enlarged beyond), so the switch to the bright photos
  // at zoom 12 (SAT_FIX_ZOOM) never happens; 17 for the full resolution.
  const SAT_LO_MAXZOOM = 8, SAT_HI_MAXZOOM = 11;
  const satSources = (cfg) => {
    const b = cfg.hires_bounds || [cfg.alps_bounds[0][0] - 1.5, cfg.alps_bounds[0][1] - 1, cfg.alps_bounds[1][0] + 1.5, cfg.alps_bounds[1][1] + 1];
    return {
      "sat-lo": { type: "raster", tileSize: 256, maxzoom: SAT_LO_MAXZOOM, tiles: ["esrisat://{z}/{y}/{x}"] },
      "sat": { type: "raster", tileSize: 256, minzoom: SAT_LO_MAXZOOM + 1, maxzoom: SAT_HI_MAXZOOM, bounds: b,
               tiles: ["esrisat://{z}/{y}/{x}"] },
    };
  };
  const SAT_LAYERS = ["sat-lo", "sat"];
  // Esri switches imagery at tile zoom 12: up to 11 a darker, warmer mosaic, from 12 on bright high-resolution
  // photos (~30% brighter in the Alps). So zooming to a glacier (and the near half of a tilted view) jumped in
  // brightness. Tiles from zoom 12 on are recoloured to the overview's tones: per-channel curves (R, G, B; values at
  // 0, 16, .. 256) from matching the histograms of zoom 11 and 12 over 8 Alpine areas (Aletsch, Rhone, Mer de Glace,
  // Pasterze, ...). Without OffscreenCanvas the tiles are shown as they come.
  const SAT_FIX_ZOOM = 12;
  const SAT_CURVES = [[0, 2, 8, 18, 26, 35, 45, 56, 68, 83, 99, 118, 146, 179, 207, 234, 255],
                      [0, 4, 10, 17, 26, 38, 47, 57, 66, 78, 92, 111, 142, 175, 204, 237, 255],
                      [0, 1, 2, 5, 10, 16, 23, 33, 47, 63, 86, 116, 149, 180, 210, 241, 255]];
  const SAT_LUT = SAT_CURVES.map((p) => Uint8ClampedArray.from({ length: 256 }, (_, v) => {
    const i = Math.min(v >> 4, 15), f = (v - 16 * i) / 16;
    return p[i] + f * (p[i + 1] - p[i]);
  }));
  const satCanFix = typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap === "function";
  // The image's snow and firn reach beyond the model's ice (headwalls, ridges, snowfields), so near the glaciers they
  // are taken out of the image itself: bright pixels with about as much blue as red (rock in these tones is warm),
  // very bright ones also when slightly warm (firn, JPEG blocks), and bluish ones in shadow (but not the much bluer
  // lakes) become rock, their brightness kept, stretched, as its shading. Rock tones as in GROUND_FS.
  // "Near": within SNOW_PAD_M of a glacier's bounding box, fading out over SNOW_FADE_M, so bright limestone far
  // from the glaciers is left alone.
  const SNOW_PAD_M = 1000, SNOW_FADE_M = 1000;
  const ss = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
  let snowBoxes = null;                             // [w, s, e, n] in Mercator 0..1, padded (S.cfg.meshes)
  function snowMask(z, x, y, size) {
    if (!S.cfg) return null;
    if (!snowBoxes) {
      snowBoxes = Object.values(S.cfg.meshes).map((m) => {
        const [w, so, e, n] = m.bbox, a = maplibregl.MercatorCoordinate.fromLngLat([w, n]),
              b = maplibregl.MercatorCoordinate.fromLngLat([e, so]), u = a.meterInMercatorCoordinateUnits();
        return [a.x, a.y, b.x, b.y, u];
      });
    }
    const n = 2 ** z, x0 = x / n, y0 = y / n, px = 1 / n / size;   // the tile in Mercator units, one pixel
    let mask = null;
    for (const [w, no, e, so, u] of snowBoxes) {
      const pad = SNOW_PAD_M * u, fade = SNOW_FADE_M * u, out = pad + fade;
      if (e + out < x0 || w - out > x0 + size * px || so + out < y0 || no - out > y0 + size * px) continue;
      mask = mask || new Float32Array(size * size);
      const i0 = Math.max(0, Math.floor((w - out - x0) / px)), i1 = Math.min(size - 1, Math.ceil((e + out - x0) / px));
      const j0 = Math.max(0, Math.floor((no - out - y0) / px)), j1 = Math.min(size - 1, Math.ceil((so + out - y0) / px));
      const wx = [];
      for (let i = i0; i <= i1; i++) {
        const mx = x0 + (i + 0.5) * px, d = Math.max(w - mx, mx - e, 0);
        wx.push(1 - Math.min(Math.max((d - pad) / fade, 0), 1));
      }
      for (let j = j0; j <= j1; j++) {
        const my = y0 + (j + 0.5) * px, d = Math.max(no - my, my - so, 0);
        const wy = 1 - Math.min(Math.max((d - pad) / fade, 0), 1);
        if (wy <= 0) continue;
        for (let i = i0, o = j * size + i0; i <= i1; i++, o++) { const v = wy * wx[i - i0]; if (v > mask[o]) mask[o] = v; }
      }
    }
    return mask;
  }
  function desnow(d, mask, size) {
    const n = size * size, wt = new Float32Array(n);
    for (let o = 0, i = 0; o < n; i += 4, o++) {
      if (mask[o] <= 0) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2], lum = 0.3 * r + 0.59 * g + 0.11 * b, br = b / Math.max(r, 1);
      wt[o] = mask[o] * Math.max(ss(0.80, 0.92, br) * ss(95, 140, lum), ss(185, 215, lum) * ss(0.66, 0.78, br),
                                 ss(0.98, 1.12, br) * ss(35, 65, lum) * (1 - ss(1.35, 1.6, br)));
    }
    // the colour in a JPEG comes in 8-16 pixel blocks: the weight is smoothed over 9x9 pixels so the blocks' edges
    // do not show as squares
    const box = (src, dst, step, along) => {
      for (let a = 0; a < size; a++) {
        const base = a * along;
        let sum = 0;
        for (let k = -4; k <= 4; k++) sum += src[base + Math.min(Math.max(k, 0), size - 1) * step];
        for (let k = 0; k < size; k++) {
          dst[base + k * step] = sum / 9;
          sum += src[base + Math.min(k + 5, size - 1) * step] - src[base + Math.max(k - 4, 0) * step];
        }
      }
    };
    const tmp = new Float32Array(n), w = new Float32Array(n);
    box(wt, tmp, 1, size); box(tmp, w, size, 1);
    for (let o = 0, i = 0; o < n; i += 4, o++) {
      const v = Math.min(w[o] * 1.15, 1);
      if (v <= 0.005) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2], lum = 0.3 * r + 0.59 * g + 0.11 * b;
      const f = Math.min(Math.max((lum - 60) / 190, 0), 1) ** 1.6;
      // the ground's rock tones (GROUND_FS), dark to light with the pixel's brightness
      d[i] += (70 + 92 * f - r) * v; d[i + 1] += (66 + 88 * f - g) * v; d[i + 2] += (57 + 76 * f - b) * v;
    }
  }
  // If the satellite tiles do not come (the server's /sat/ cache not set up, Esri down), the map falls back to the
  // dark hillshade instead of leaving the ground empty: after SAT_FAIL_LIMIT failures before any success.
  const SAT_FAIL_LIMIT = 6;
  let satOk = 0, satFailed = 0;
  function satFailure() {
    if (satOk || ++satFailed < SAT_FAIL_LIMIT || !S.sat) return;
    S.sat = false;
    document.documentElement.toggleAttribute("data-satellite", false);
    const map = S.map;
    if (!map || map === true || !map.getLayer("sat")) return;
    for (const id of SAT_LAYERS) map.setLayoutProperty(id, "visibility", "none");
    map.setLayoutProperty("hillshade", "visibility", "visible");
    refreshDrape();
  }
  async function satTile(params, abort) {
    try {
      const out = await satTileLoad(params, abort);
      satOk++;
      return out;
    } catch (e) {
      if (!abort.signal.aborted) satFailure();
      throw e;
    }
  }
  async function satTileLoad(params, abort) {
    const [z, y, x] = params.url.slice("esrisat://".length).split("/").map(Number);
    const url = S.cfg.sat_url.replace("{z}", z).replace("{y}", y).replace("{x}", x);
    const res = await fetch(/^https?:/.test(url) ? url : origin() + url, { signal: abort.signal });   // absolute: another server's (SAT_URL)
    // an HTML page instead of an image: the request reached the app, /sat/ is not set up in nginx
    if (!res.ok || !(res.headers.get("content-type") || "").startsWith("image/")) throw new Error("satellite tile " + res.status);
    const buf = await res.arrayBuffer();
    if (!satCanFix) return { data: buf };
    const img = await createImageBitmap(new Blob([buf]));
    const mask = snowMask(z, x, y, img.width);
    if (z < SAT_FIX_ZOOM && !mask) { img.close(); return { data: buf }; }
    const cv = new OffscreenCanvas(img.width, img.height), cx = cv.getContext("2d", { willReadFrequently: true });
    cx.drawImage(img, 0, 0); img.close();
    const im = cx.getImageData(0, 0, cv.width, cv.height), d = im.data, [lr, lg, lb] = SAT_LUT;
    if (z >= SAT_FIX_ZOOM) for (let i = 0; i < d.length; i += 4) { d[i] = lr[d[i]]; d[i + 1] = lg[d[i + 1]]; d[i + 2] = lb[d[i + 2]]; }
    if (mask) desnow(d, mask, cv.width);
    cx.putImageData(im, 0, 0);
    return { data: cv.transferToImageBitmap() };
  }
  // no fade: the terrain caches draped layers, a half-faded tile would stay visible
  // a little lighter than Esri's coarse mosaic, which looked dark overall
  const satLayer = (id) => ({ id, type: "raster", source: id, paint: { "raster-fade-duration": 0,
    "raster-brightness-min": 0.06, "raster-contrast": 0.05, "raster-saturation": 0.05 } });

  function init(cfg) {
    const el = document.getElementById("map3d");
    if (!el || !window.maplibregl) return false;
    maplibregl.addProtocol("esrisat", satTile);   // the satellite tiles, recoloured (satSources)
    S.cfg = cfg;
    document.documentElement.lang = cfg.lang;
    // the satellite image is the map, through our own server (cfg.sat_url, an nginx cache of Esri's tiles: visitors
    // never contact Esri). A page from before that has no sat_url: the dark hillshade instead.
    S.sat = !!cfg.sat_url;
    document.documentElement.toggleAttribute("data-satellite", S.sat);   // shows the imagery credit (style3d.css)
    S.urlView = viewFromUrl();
    S.names = new Map(cfg.glaciers.features.map((f) => [f.properties.rgi, f.properties.name]));
    S.centres = cfg.glaciers.features.map((f) => [f.properties.rgi, f.geometry.coordinates]);
    let map;
    try {
      map = new maplibregl.Map({
        container: el,
        // no paint transitions: the terrain caches draped layers, a half-finished fade would stay visible
        style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#202020" } }],
                 // globe when zoomed out, flat map from zoom 10 on (MapLibre's "globe" switches at 11..12, too early)
                 projection: { type: ["interpolate", ["linear"], ["zoom"], 9, "vertical-perspective", 10, "mercator"] },
                 transition: { duration: 0, delay: 0 } },
        ...(S.urlView || { bounds: cfg.alps_bounds, fitBoundsOptions: { padding: 30 } }),
        maxPitch: MAX_PITCH,
        attributionControl: false,
        locale: { "NavigationControl.ResetBearing": cfg.t.compass },   // the compass tooltip, in the page's language
      });
    } catch (e) {
      // no WebGL (switched off, or a very old device): say so instead of an empty page
      const note = document.createElement("div");
      note.className = "webgl-note";
      note.textContent = cfg.t.no_webgl || "This map needs WebGL, which this browser does not provide.";
      el.appendChild(note);
      S.map = true;                                 // do not try again
      return true;
    }
    S.map = map;
    // phones drop the WebGL context under memory pressure or in the background; MapLibre restores its own layers
    // but not the ice: everything on the GPU is gone, so it is added again and reloaded. MapLibre 6 keeps custom
    // layers in the style without setting them up again, so it is removed first: onAdd runs in the new context.
    // They are the last layers (the stars after the ice), so adding them again keeps the order.
    map.on("webglcontextrestored", () => {
      const readd = () => {
        S.glaciers.clear(); S.pending.clear(); S.visible = []; S.progs = {}; S.frameShown = null; S.frameReq = null;
        S.appliedVar = null; S.appliedTheme = null;
        for (const L of [iceLayer, starsLayer]) if (map.getLayer(L.id)) map.removeLayer(L.id);
        map.addLayer(iceLayer); map.addLayer(starsLayer);
        // MapLibre 6 keeps the terrain's draped tiles from before the loss, which show the raw elevation tiles
        // (purple-blue ground): the terrain is switched off and on so they are drawn again
        map.setTerrain(null); map.setTerrain(TERRAIN);
        apply();
      };
      if (map.isStyleLoaded()) readd(); else map.once("style.load", readd);
    });
    window._map3d = map;   // handy for debugging in the console
    map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: false }), "top-right");   // compass only
    mountHome(map);                                  // beside the search field (a map control under the compass if missing)
    updateHome();
    mountCompass();
    compassToggle(map);
    trackPanelHeight();
    yearReset();
    footFit();

    map.on("load", () => {
      map.addSource("dem", demSource(cfg));   // its sources are credited in the Impressum ("Daten und Quellen")
      map.addSource("dem-hs", demSource(cfg));   // hillshade wants its own source
      map.setTerrain(TERRAIN);
      map.addLayer(HILLSHADE);
      for (const [id, src] of Object.entries(satSources(cfg))) {   // low resolution first, the Alps' on top
        map.addSource(id, src);
        map.addLayer({ ...satLayer(id), layout: { visibility: S.sat ? "visible" : "none" } });
      }
      map.setLayoutProperty("hillshade", "visibility", S.sat ? "none" : "visible");
      map.addLayer(iceLayer);
      map.addLayer(starsLayer);                // last: it fills only what nothing else covered

      // glacier label on hover, selection on click (no markers: the ice itself shows where glaciers are)
      // always above the point. With a mouse just above the pointer; on touch screens a dashed line down to a dot
      // in the ice's colour there (as the peak labels; style3d.css), so it shows where it means without a pointer
      S.popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, anchor: "bottom",
                                       offset: [0, FINE_POINTER ? -TIP_GAP : -TIP_STEM],
                                       className: "glacier-tip", maxWidth: "340px" });
      let hoverFrame = 0;
      map.on("mousemove", (e) => {
        if (hoverFrame) return;
        hoverFrame = requestAnimationFrame(() => {
          hoverFrame = 0;
          const onLabel = e.originalEvent.target.closest && e.originalEvent.target.closest(".peak-label");
          const rgi = onLabel ? null : pickGlacier(e);
          S.hover = rgi ? { rgi, lngLat: e.lngLat } : null;
          showHover();
        });
      });
      map.on("mouseout", () => { S.hover = null; showHover(); });
      map.on("click", (e) => {
        if (e.originalEvent.target.closest && e.originalEvent.target.closest(".peak-label")) return;
        let rgi = pickGlacier(e);
        if (rgi && !iceUnder({ rgi, lngLat: e.lngLat })) rgi = null;   // bare ground where the glacier was
        if (rgi && window.dash_clientside && window.dash_clientside.set_props) {
          window.dash_clientside.set_props("rgi_select", { data: { rgi, t: Date.now() } });
        }
      });
      map.on("moveend", () => { if (!S.flight) rested(); });   // a peak flight calls it when it ends

      S.loaded = true;
      const ov = map.cameraForBounds(cfg.alps_bounds, { padding: 30 });
      S.overviewZoom = ov ? ov.zoom : null;
      if (map.getZoom() >= PEAK_ZOOM) loadPeaks();   // a link opens close in without moving: labels anyway
      map.once("idle", updatePeakLabels);      // the city labels, before any move
      showIntro();
      apply();
    });
    return true;
  }

  // ---------------------------------------------------------------- hover label
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  // Is the glacier there in the shown year? Close up (zoom 10 on): ice in the cell under the pointer, so the
  // ground a glacier has left gets no label; in the overview (picked by its centre): any ice left at all. Not
  // loaded yet: yes.
  function iceUnder(h) {
    const G = S.glaciers && S.glaciers.get(h.rgi);
    if (!G || !G.ready || !G.thk) return true;
    if (S.map.getZoom() < 10) return G.hasIce !== false;
    const k = cellAt(G, h.lngLat);
    return k >= 0 && G.thk[k] > 0;
  }

  // name (the RGI ID for unnamed glaciers) and the shown property (thickness if nothing else) under the cursor,
  // only where the glacier is in the shown year (iceUnder; checked again when the year changes)
  function showHover() {
    const h = S.hover, popup = S.popup, on = !!h && iceUnder(h);
    S.map.getCanvas().style.cursor = on ? "pointer" : "";
    if (!on) { popup.remove(); return; }
    const st = S.state || {}, name = S.names.get(h.rgi) || h.rgi;
    let html = `<div class="tip-name">${esc(name)}</div>`;
    const here = valueAt(h.rgi, h.lngLat);
    if (st.variable === "thk") {
      if (here && here.value > 0) html += `<div class="tip-here">${esc(S.cfg.t.thickness)} <b>${Math.round(here.value)} m</b></div>`;
    } else if (here && here.value != null) {
      const label = S.cfg.vars[here.variable].label, m = /^(.*?)\s*\((.*)\)$/.exec(label);
      const what = m ? m[1] : label, unit = m ? m[2] : "";
      const v = (Math.abs(here.value) >= 10 ? here.value.toFixed(0) : here.value.toFixed(1)).replace(".", S.cfg.t.decimal);
      html += `<div class="tip-here">${esc(what)} <b>${v} ${esc(unit)}</b></div>`;
    }
    popup.setLngLat(h.lngLat).setHTML(html).addTo(S.map);
    // the dot at the line's end in the colour of the ice under it (the colour bar's scale, unlit)
    const el = popup.getElement(), v = here && here.value != null ? S.cfg.vars[here.variable] : null;
    if (el && v) {
      const k = Math.round(Math.min(Math.max((here.value - v.lo) / (v.hi - v.lo), 0), 1) * 255) * 3;
      el.style.setProperty("--tip-dot", `rgb(${v.lut[k]}, ${v.lut[k + 1]}, ${v.lut[k + 2]})`);
    } else if (el) el.style.removeProperty("--tip-dot");
  }

  // grid index of a loaded glacier at a map position (from the grid's corners), or -1
  function cellAt(G, lngLat) {
    const m = S.cfg.meshes[G.rgi], P = maplibregl.MercatorCoordinate.fromLngLat(lngLat, 0), [C0, C1, , C3] = G.corners;
    const ex = C1.x - C0.x, ey = C1.y - C0.y, fx = C3.x - C0.x, fy = C3.y - C0.y, det = ex * fy - ey * fx;
    const dx = P.x - C0.x, dy = P.y - C0.y, u = (dx * fy - dy * fx) / det, v = (ex * dy - ey * dx) / det;
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return -1;
    const i = Math.min(Math.round(u * (m.nx - 1) / G.s), G.nx - 1), j = Math.min(Math.round(v * (m.ny - 1) / G.s), G.ny - 1);
    return j * G.nx + i;
  }

  // the drawn ice and property value of a glacier at a map position: the grid cell from the grid's corners
  function valueAt(rgi, lngLat) {
    const G = S.glaciers && S.glaciers.get(rgi), m = S.cfg.meshes[rgi];
    if (!G || !G.ready || !G.thk) return null;
    const P = maplibregl.MercatorCoordinate.fromLngLat(lngLat, 0), [C0, C1, , C3] = G.corners;
    const ex = C1.x - C0.x, ey = C1.y - C0.y, fx = C3.x - C0.x, fy = C3.y - C0.y, det = ex * fy - ey * fx;
    const dx = P.x - C0.x, dy = P.y - C0.y, u = (dx * fy - dy * fx) / det, v = (ex * dy - ey * dx) / det;
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null;
    const i = Math.min(Math.round(u * (m.nx - 1) / G.s), G.nx - 1), j = Math.min(Math.round(v * (m.ny - 1) / G.s), G.ny - 1);
    const k = j * G.nx + i, t = G.thk[k] * 0.1;
    if (!(t > 0)) return { variable: G.variable, value: null };
    if (G.variable === "thk" || !G.prop) return { variable: "thk", value: t };
    const q = G.prop[k], c = S.cfg.vars[G.variable];
    if (q === 255 || (G.variable === "smb" && t < 0.5)) return { variable: G.variable, value: null };   // -10: no ice (applyFrame)
    return { variable: G.variable, value: c.offset + q * c.scale };
  }

  // the glacier under the pointer: the nearest centre within a few pixels, else (zoomed in) the glacier
  // whose footprint contains the point, nearest centre first
  function pickGlacier(e) {
    const map = S.map;
    let best = null, bestD = 14 * 14;
    for (const [rgi, c] of S.centres) {
      const p = map.project(c), d = (p.x - e.point.x) ** 2 + (p.y - e.point.y) ** 2;
      if (d < bestD) { bestD = d; best = rgi; }
    }
    if (best || map.getZoom() < 10) return best;
    const { lng, lat } = e.lngLat;
    bestD = Infinity;
    for (const [rgi, m] of Object.entries(S.cfg.meshes)) {
      const b = m.bbox;
      if (lng < b[0] || lng > b[2] || lat < b[1] || lat > b[3]) continue;
      const d = ((b[0] + b[2]) / 2 - lng) ** 2 + ((b[1] + b[3]) / 2 - lat) ** 2;
      if (d < bestD) { bestD = d; best = rgi; }
    }
    return best;
  }

  function setTheme(theme) {
    const map = S.map, look = LOOK[theme];
    map.setPaintProperty("bg", "background-color", look.background);
    Object.entries(look.hillshade).forEach(([k, v]) => map.setPaintProperty("hillshade", k, v));
    if (map.setSky) map.setSky(look.sky);
  }

  // With 3D terrain MapLibre caches the draped layers per terrain tile, and paint/filter changes do not
  // invalidate that cache. Re-setting the terrain after the next frame redraws it.
  function refreshDrape() {
    const map = S.map;
    map.once("render", () => map.setTerrain(map.getTerrain()));
    map.triggerRepaint();
  }

  // the top panel's bottom and height as CSS variables: on phones the map buttons sit below the full-width panel,
  // on wide screens the compass beside it is as tall
  function trackPanelHeight() {
    const panel = document.querySelector(".title-card");
    if (!panel || !window.ResizeObserver) return;
    const set = () => {      // its bottom (phones: the map buttons below it) and height (desktop: the compass as tall)
      const r = panel.getBoundingClientRect(), st = document.documentElement.style;
      st.setProperty("--panel-bottom", r.bottom + "px");
      st.setProperty("--panel-h", Math.round(r.height) + "px");
    };
    new ResizeObserver(set).observe(panel);
    window.addEventListener("resize", set);
    set();
  }

  // the bottom row in one line: in full where it fits; else with the satellite credit shortened to what fits
  // ("© Esri, Maxar, …", html[data-foot-tight]; in full in its tooltip and on the sources page, as Esri's own
  // widgets shorten it); only where not even "© Esri, …" fits, the credit above the links (html[data-foot-wrap]).
  // The logos centred on the text. Measured, not by a screen-width rule: it depends on the language, the zoom and
  // the logos' size; with the parts' full widths (scrollWidth), so it cannot flip back and forth.
  const FOOT_GAP = 16;                                   // px at least between the links and the logos
  const CREDIT_MIN = 70;                                 // px: "© Esri, …" at the phones' size
  function footFit() {
    const legal = document.querySelector(".legal-corner"), logos = document.querySelector(".logo-corner");
    if (!legal || !logos) return;
    const html = document.documentElement;
    const fit = () => {
      const parts = [...legal.children].filter((e) => e.offsetWidth), gap = parseFloat(getComputedStyle(legal).columnGap) || 0;
      const text = parts.reduce((w, e) => w + e.scrollWidth, 0) + gap * Math.max(parts.length - 1, 0);
      const room = logos.getBoundingClientRect().left - legal.getBoundingClientRect().left - FOOT_GAP;
      const credit = legal.querySelector(".sources-link"), cw = credit ? credit.scrollWidth : 0;
      const tight = text > room && text - cw + Math.min(cw, CREDIT_MIN) <= room;
      html.toggleAttribute("data-foot-tight", tight);
      html.toggleAttribute("data-foot-wrap", text > room && !tight);
      legal.style.maxWidth = tight ? `${Math.floor(room)}px` : "";
      logos.style.bottom = "";                           // the stylesheet's, then centred on the text
      const l = legal.getBoundingClientRect(), g = logos.getBoundingClientRect();
      // on the middle of the capitals, not of the line box (that holds room for descenders: the text looks higher
      // than its box; measured 1.7-1.9 px, 0.15 em)
      const em = parseFloat(getComputedStyle(legal.querySelector(".legal-links") || legal).fontSize) || 12;
      logos.style.bottom = `${parseFloat(getComputedStyle(logos).bottom) + (g.top + g.bottom - l.top - l.bottom) / 2 + 0.15 * em}px`;
    };
    if (window.ResizeObserver) {                         // fonts, logos and the satellite credit arrive later
      const ro = new ResizeObserver(() => requestAnimationFrame(fit));
      [...legal.children, ...logos.children].forEach((e) => ro.observe(e));
      // the links in the other language (the language button replaces them): watched and measured anew
      if (window.MutationObserver) new MutationObserver(() => {
        [...legal.children].forEach((e) => ro.observe(e));
        requestAnimationFrame(fit);
      }).observe(legal, { childList: true });
    }
    window.addEventListener("resize", fit);
    fit();
  }

  // a double click or double tap on the year slider goes back to the present year (within the model's years)
  function yearReset() {
    const reset = () => {
      const [y0, y1] = S.cfg.years, now = Math.min(Math.max(new Date().getFullYear(), y0), y1);
      if (window.dash_clientside && window.dash_clientside.set_props) window.dash_clientside.set_props("year_slider", { value: now });
    };
    let last = 0, lx = 0;
    document.addEventListener("pointerup", (e) => {
      if (!e.target.closest || !e.target.closest(".dock .year")) return;
      if (e.pointerType === "mouse") return;            // a mouse has dblclick
      const t = performance.now();
      if (t - last < 350 && Math.abs(e.clientX - lx) < 40) { last = 0; reset(); } else { last = t; lx = e.clientX; }
    });
    document.addEventListener("dblclick", (e) => { if (e.target.closest && e.target.closest(".dock .year")) reset(); });
  }

  // the button under the compass, as a map control like it: while there is a way back (html[data-away],
  // updateHome) a house, back to all glaciers (goHome); in the overview a snowflake that selects the default
  // glacier (Great Aletsch, the view on page load)
  function homeButton() {
    const btn = S.homeBtn = document.createElement("button");
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (!S.loaded) return;
      if (document.documentElement.dataset.away != null) goHome();
      else window.dash_clientside.set_props("rgi_select", { data: { rgi: S.cfg.default_rgi || DEFAULT_RGI, t: Date.now() } });
    });
    return btn;
  }
  // in the top panel right of the search field, the same height; the field's own parts (×, results, completion)
  // make room for it (style3d.css [data-home]: an attribute, as Dash sets the box's class)
  function mountHome(map) {
    const box = document.querySelector(".glacier-search");
    if (!box) { map.addControl(homeControl(), "top-right"); return; }
    const btn = homeButton();
    btn.className = "gs-home";
    btn.innerHTML = '<span class="gs-home-icon" aria-hidden="true"></span>';
    // a tap or click does not move the focus into the search box: it would open the result list (focus-within);
    // reached by keyboard it may have the focus (style3d.css keeps the list closed then)
    btn.addEventListener("pointerdown", (e) => e.preventDefault());
    box.appendChild(btn);
    box.dataset.home = "";
  }

  function homeControl() {
    let box;
    return {
      onAdd() {
        box = document.createElement("div");
        box.className = "maplibregl-ctrl maplibregl-ctrl-group home-ctrl";
        const btn = homeButton();
        btn.innerHTML = '<span class="maplibregl-ctrl-icon" aria-hidden="true"></span>';
        box.appendChild(btn);
        return box;
      },
      onRemove() { box.remove(); },
    };
  }

  // the compass toggles the top-down view: pressed, the map turns to north and flat (looking straight down);
  // pressed again before the camera moves elsewhere, it goes back to the bearing and tilt from before. Pressed while
  // already top-down with no view to go back to, it tilts to TILT_PITCH. Handled here entirely, ahead of MapLibre's
  // own click handler (capture phase, which is stopped: that one turned only to north and kept the tilt).
  // On touch screens one tap gives two clicks (MapLibre's own from the touch, then the browser's): the second within
  // half a second is dropped, or it would count as the second press and turn straight back.
  const TILT_PITCH = 60;
  // MapLibre's compass (its drag to rotate stays with the button) moved into the top bar, after the language
  // button; without the bar it stays in the map's corner
  function mountCompass() {
    const bar = document.querySelector(".title-card");
    const group = document.querySelector(".maplibregl-ctrl-compass");
    if (!bar || !group || !group.parentElement) return;
    group.parentElement.classList.add("compass-slot");
    bar.appendChild(group.parentElement);
  }

  function compassToggle(map) {
    let before = null, after = null, last = 0;
    const same = (a, b) => Math.abs(a.zoom - b.zoom) < 0.01 && Math.abs(a.center.lng - b.center.lng) < 1e-6
      && Math.abs(a.center.lat - b.center.lat) < 1e-6 && Math.abs(a.bearing - b.bearing) < 0.5 && Math.abs(a.pitch - b.pitch) < 0.5;
    const cam = () => ({ center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() });
    // on the document: the compass sits in the top bar (mountCompass), outside the map's container
    document.addEventListener("click", (e) => {
      if (!e.target.closest || !e.target.closest(".maplibregl-ctrl-compass")) return;
      e.stopPropagation(); e.preventDefault();
      if (e.timeStamp - last < 500) return;
      last = e.timeStamp;
      if (before && (!after || same(cam(), after))) {      // back, also while the turn is still running
        map.easeTo({ bearing: before.bearing, pitch: before.pitch, duration: 1000 });
        before = after = null;
        return;
      }
      const now = cam();
      if (Math.abs(now.bearing) < 0.5 && now.pitch < 0.5) {    // already top-down: tilt
        before = after = null;
        map.easeTo({ pitch: TILT_PITCH, duration: 1000 });
        return;
      }
      before = now; after = null;
      map.easeTo({ bearing: 0, pitch: 0, duration: 1000 });
      map.once("moveend", () => { after = cam(); });     // where the turn ends: a second press only counts there
    }, true);
  }

  // room around a glacier for what floats over the map: the top panel (beside it on wide screens, above it on
  // narrow ones) and the dock at the bottom
  function framePadding() {
    const W = window.innerWidth, H = window.innerHeight, pad = { top: 40, bottom: 40, left: 40, right: 40 };
    const panel = document.querySelector(".title-card"), dock = document.querySelector(".dock");
    if (panel) {
      const r = panel.getBoundingClientRect();
      if (r.right < W * 0.45) pad.left = r.right + 20;
      else pad.top = r.bottom + 20;
    }
    if (dock) pad.bottom = H - dock.getBoundingClientRect().top + 20;
    const free = H - pad.top - pad.bottom;               // always leave the glacier some room
    if (free < H * 0.3) { const k = (H * 0.7) / (pad.top + pad.bottom); pad.top *= k; pad.bottom *= k; }
    return pad;
  }

  // look uphill at a glacier, i.e. from the side it faces, so the mountain behind it cannot hide it; the turn
  // goes the short way round from the current bearing
  function facingBearing(aspect) {
    const now = S.map.getBearing();
    if (aspect == null) return now;
    let b = (aspect + 180) % 360;
    while (b - now > 180) b -= 360;
    while (b - now < -180) b += 360;
    return b;
  }

  // after the camera came to rest: glaciers in view, address, labels. MapLibre places a label on the terrain
  // loaded at that moment and moves it only with the map, so once the finer terrain is in, they are placed again.
  function rested() {
    updateHome();
    sync(); viewToUrl();
    if (S.map.getZoom() >= PEAK_ZOOM) loadPeaks();
    updatePeakLabels();
    S.map.once("idle", () => {
      for (const m of [...(S.peakMarkers || new Map()).values(), ...(S.cityMarkers || new Map()).values()])
        m.setLngLat(m.getLngLat());
    });
  }

  // the home icon at the title, while there is a way back: a glacier selected, or closer in than the whole Alps
  function updateHome() {
    const away = !!S.rgi || (S.overviewZoom != null && S.map.getZoom() > S.overviewZoom + 0.5);
    if (away) document.documentElement.dataset.away = ""; else delete document.documentElement.dataset.away;
    if (S.homeBtn) {     // the texts from the page; a page built before they existed: by language
      const de = S.cfg.lang === "de";
      S.homeBtn.title = away ? S.cfg.t.title_tip || (de ? "Zurück zu allen Gletschern" : "Back to all glaciers")
        : S.cfg.t.default_tip || (de ? "Zum Großen Aletschgletscher" : "To the Great Aletsch Glacier");
      S.homeBtn.setAttribute("aria-label", S.homeBtn.title);
    }
  }

  function flyToGlacier(rgi, duration) {
    const m = S.cfg.meshes[rgi];
    if (!m) return;
    stopPeakFlight();
    const b = m.bbox;
    const cam = S.map.cameraForBounds([[b[0], b[1]], [b[2], b[3]]], { padding: framePadding() });
    if (!cam) return;
    S.map.flyTo({ center: cam.center, zoom: Math.min(cam.zoom + 0.3, 12.2), pitch: 60,
                  bearing: facingBearing(m.aspect), duration, essential: true });
  }

  // a peak from the search or a label: fly there, keeping the direction and tilt of the view, closer in only from
  // further out than PEAK_FLY_ZOOM; the search field goes back to the selected glacier. The flight moves the camera
  // itself, frame by frame, with the summit's height from the peak list (tools/build_peaks.py): MapLibre's flyTo
  // takes the height of the destination from the terrain loaded there, and if those tiles arrive only after the
  // flight it stays at 0 m and the camera ends far above and behind the mountain. Its path and timing are those of
  // flyTo (van Wijk & Nuij: out and back in so the motion on screen stays even, MapLibre's easing, 2.5 s as for a
  // glacier), so both kinds of flight look alike. A pointer, wheel or key stops it.
  const PEAK_FLY_ZOOM = 12.5, FLY_CURVE = 1.42, FLY_MS = 2500;
  // MapLibre's default easing, cubic-bezier(0.25, 0.1, 0.25, 1)
  const flyEase = (x) => {
    const bez = (t, p1, p2) => 3 * (1 - t) * (1 - t) * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t;
    let t = x;
    for (let i = 0; i < 8; i++) {                               // Newton steps for the t with bez_x(t) = x
      const dx = 0.75 * (1 - t) * (1 - t) + 2.25 * t * t;        // d bez_x / dt
      t = Math.min(Math.max(t - (bez(t, 0.25, 0.25) - x) / Math.max(dx, 1e-6), 0), 1);
    }
    return bez(t, 0.1, 1);
  };
  // put the map's centre where the line of sight from the camera meets the terrain, the camera staying exactly where
  // it is (MapLibre's flyTo ends with the centre at 0 m when the destination's terrain loaded late)
  function centreOnGround() {
    // the camera from public values (MapLibre 6 has no map.transform), placed as MapLibre does in Mercator units: it
    // is 0.5 / tan(fov / 2) map heights from the centre, and the world is 512 * 2^zoom CSS pixels wide
    const m = S.map, elev = m.getCenterElevation();
    const C = maplibregl.MercatorCoordinate.fromLngLat(m.getCenter(), elev);
    const dist = 0.5 / Math.tan(m.getVerticalFieldOfView() * Math.PI / 360) * m.getContainer().clientHeight
                 / (512 * 2 ** m.getZoom());                   // camera to centre, Mercator units
    const P = m.getPitch() * Math.PI / 180, B = m.getBearing() * Math.PI / 180, mu = C.meterInMercatorCoordinateUnits();
    const c = new maplibregl.MercatorCoordinate(C.x - dist * Math.sin(P) * Math.sin(B), C.y + dist * Math.sin(P) * Math.cos(B)).toLngLat();
    const alt = elev + dist * Math.cos(P) / mu, far = dist / mu;
    const at = (D) => [c.lng + D * Math.sin(P) * Math.sin(B) / (111320 * Math.cos(c.lat * Math.PI / 180)),
                       c.lat + D * Math.sin(P) * Math.cos(B) / 111320, alt - D * Math.cos(P)];
    const below = (D) => { const q = at(D), g = m.queryTerrainElevation([q[0], q[1]]); return g != null && q[2] <= g; };
    let lo = 0, hi = null;
    for (let i = 1; i <= 200 && hi === null; i++) { const D = far * i / 200; if (below(D)) hi = D; else lo = D; }
    if (hi === null) return;                                   // no terrain there yet: leave it
    for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (below(mid)) hi = mid; else lo = mid; }
    const q = at(hi);
    if (Math.abs(q[2] - elev) < 1) return;
    const o = m.calculateCameraOptionsFromTo(c, alt, new maplibregl.LngLat(q[0], q[1]), q[2]);
    m.jumpTo({ center: o.center, zoom: o.zoom, bearing: o.bearing, pitch: o.pitch, elevation: o.elevation });
  }

  function flyToPeak(id) {
    const p = (S.peaks || []).find((e) => e[0] === id);
    if (!p || !S.map) return;
    const map = S.map;
    stopPeakFlight();
    map.stop();
    centreOnGround();           // MapLibre's own flights can leave the centre at 0 m: from there it would rise km
    const z0 = map.getZoom(), z1 = Math.max(z0, PEAK_FLY_ZOOM), h0 = map.getCenterElevation(), h1 = p[4][2];
    const from = maplibregl.MercatorCoordinate.fromLngLat(map.getCenter());
    const to = maplibregl.MercatorCoordinate.fromLngLat([p[4][0], p[4][1]]);
    // the flight path: w = visible width relative to the start, u = share of the way, both over the path length S
    const rho = FLY_CURVE, rho2 = rho * rho, w0 = Math.max(map.getCanvas().clientWidth, map.getCanvas().clientHeight);
    const w1 = w0 / 2 ** (z1 - z0), u1 = Math.hypot(to.x - from.x, to.y - from.y) * 512 * 2 ** z0;
    const r = (i) => { const q = (w1 * w1 - w0 * w0 + (i ? -1 : 1) * rho2 * rho2 * u1 * u1) / (2 * (i ? w1 : w0) * rho2 * u1);
                       return Math.log(Math.sqrt(q * q + 1) - q); };
    const r0 = r(0);
    let S_ = (r(1) - r0) / rho, w = (s) => Math.cosh(r0) / Math.cosh(r0 + rho * s);
    let u = (s) => w0 * ((Math.cosh(r0) * Math.tanh(r0 + rho * s) - Math.sinh(r0)) / rho2) / u1;
    if (Math.abs(u1) < 2e-6 || !isFinite(S_)) {                   // (almost) there already: only the zoom changes
      const dir = w1 < w0 ? -1 : 1;
      S_ = Math.abs(Math.log(w1 / w0)) / rho; u = () => 1; w = (s) => Math.exp(dir * rho * s);
    }
    // always flown, also with "reduce motion" set, like the glacier flights (essential: true): the flight shows
    // where the peak lies
    const duration = FLY_MS, t0 = performance.now();
    map.setCenterClampedToGround(false);    // the centre at the summit's height, not where the terrain has loaded
    S.flight = {};
    const step = () => {
      const k = duration ? Math.min((performance.now() - t0) / duration, 1) : 1, e = flyEase(k), s = e * S_;
      const f = k < 1 ? u(s) : 1, zoom = k < 1 ? z0 + Math.log2(1 / w(s)) : z1;
      const c = new maplibregl.MercatorCoordinate(from.x + (to.x - from.x) * f, from.y + (to.y - from.y) * f).toLngLat();
      map.jumpTo({ center: c, zoom, elevation: h0 + (h1 - h0) * e });
      if (k < 1) { S.flight.frame = requestAnimationFrame(step); return; }
      stopPeakFlight();
      rested();
    };
    step();
    if (window.dash_clientside && window.dash_clientside.set_props) {
      const o = S.rgi ? S.cfg.search.find((e) => e[0] === S.rgi) : null;
      window.dash_clientside.set_props("glacier_search", { value: o ? (o[1] || o[0]) : "" });
    }
  }

  function stopPeakFlight() {
    if (!S.flight) return;
    cancelAnimationFrame(S.flight.frame);
    S.flight = null;
    S.map.setCenterClampedToGround(true);
  }
  for (const ev of ["pointerdown", "wheel", "keydown"]) {
    document.addEventListener(ev, (e) => {
      if (!S.flight || (e.target.closest && e.target.closest(".glacier-search, .peak-label"))) return;
      stopPeakFlight();
      rested();
    }, { capture: true });
  }

  // ---------------------------------------------------------------- peak labels
  // Name and height above the summits in view, with a dashed line down to the summit; a click flies there.
  // Just for orientation, so few: the well-known summits (PEAK_FAMOUS, names as in the peak list) and the
  // highest-ranked others (score >= PEAK_MIN_SCORE from tools/build_peaks.py: isolation x height²), without
  // side summits within PEAK_SPACING_KM of a better one (Kleinglockner, Dunantspitze, ...): about 45 in the Alps
  // (pickLabelPeaks). All the others are in the search. HTML markers: MapLibre puts them on the terrain and hides
  // them behind mountains. Where labels would overlap, the famous ones win, then the higher score. From zoom
  // PEAK_ZOOM on, at most PEAK_MAX (fewer on phones).
  const PEAK_ZOOM = 10.5, PEAK_MAX = 8, PEAK_MAX_PHONE = 4, STEM = 26;
  const PEAK_MIN_SCORE = 200, PEAK_SPACING_KM = 2;
  const PEAK_FAMOUS = new Set([
    "Mont Blanc / Monte Bianco", "Matterhorn", "Dufourspitze", "Liskamm Ostgipfel", "Weisshorn", "Dom", "Dent Blanche",
    "Ober Gabelhorn", "Zinalrothorn", "Grand Combin de Grafeneire", "Eiger", "Mönch", "Jungfrau", "Finsteraarhorn",
    "Aletschhorn", "Schreckhorn", "Titlis", "Tödi", "Grandes Jorasses / Pointe Walker", "Aiguille Verte",
    "Gran Paradiso", "Barre des Écrins", "Grand Pic de la Meije", "Piz Bernina", "Pizzo Palù Centrale", "Piz Buin",
    "Monte Disgrazia", "Ortler - Ortles", "Monte Adamello", "Wildspitze", "Weißkugel - Palla Bianca",
    "Großglockner", "Großvenediger", "Hoher Dachstein"]);
  // the peaks that may get a label, best first: [peak, priority]
  function pickLabelPeaks(peaks) {
    const pri = (p) => (PEAK_FAMOUS.has(p[1]) ? 1e6 : 0) + p[7];
    const cand = peaks.filter((p) => p[7] > 0 && (PEAK_FAMOUS.has(p[1]) || p[7] >= PEAK_MIN_SCORE))
      .sort((p, q) => pri(q) - pri(p));
    const keep = [];
    for (const p of cand) {
      const [x, y] = p[4], k = Math.cos(y * Math.PI / 180);
      if (keep.some((q) => Math.hypot((x - q[4][0]) * k, y - q[4][1]) * 111.2 < PEAK_SPACING_KM)) continue;
      keep.push(p);
    }
    return keep;
  }
  const TIP_STEM = 30;                            // the glacier label's line (px), style3d.css .glacier-tip
  const TIP_GAP = 12;                             // with a mouse: no line, the label just above the pointer
  const FINE_POINTER = !!(window.matchMedia && matchMedia("(hover: hover) and (pointer: fine)").matches);
  function peakMarker(p) {
    const el = document.createElement("div");
    el.className = "peak-label";
    el.title = S.cfg.t.peak_tip;
    el.innerHTML = `<div class="peak-text"><span class="peak-name">${esc(p[1])}</span>` +
                   (p[2] != null ? ` <span class="peak-ele">${p[2]} m</span>` : "") +
                   `</div><div class="peak-stem" style="height:${STEM}px"></div>`;
    el.addEventListener("click", () => pickPeak(p));
    return new maplibregl.Marker({ element: el, anchor: "bottom", opacityWhenCovered: "0" })
      .setLngLat([p[4][0], p[4][1]]);
  }

  function pickPeak(p) { flyToPeak(p[0]); }

  // city labels for orientation (config.CITIES): a dot and the name, at every zoom, not clickable; one behind a
  // mountain stays faint. They are placed before the peak labels, which keep clear of them; both keep clear of the
  // panels over the map.
  function cityMarker(c) {
    const el = document.createElement("div");
    el.className = "city-label";
    el.innerHTML = `<span class="city-name">${esc(c[0])}</span><span class="city-dot"></span>`;
    return new maplibregl.Marker({ element: el, anchor: "bottom", opacityWhenCovered: "0.35" }).setLngLat([c[1], c[2]]);
  }

  function updatePeakLabels() {
    const map = S.map, shown = new Set(), cities = new Set();
    const W = map.getCanvas().clientWidth, H = map.getCanvas().clientHeight, b = map.getBounds();
    // labels keep clear of what floats over the map: panel, title, dock, buttons, the first-visit hint
    const o = map.getContainer().getBoundingClientRect(), boxes = [];
    for (const el of document.querySelectorAll(".top-stack > *, .bottom-stack > *, .maplibregl-ctrl-top-right")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.height) boxes.push([r.left - o.left, r.top - o.top, r.right - o.left, r.bottom - o.top]);
    }
    const inView = (lng, lat) => b.contains([lng, lat]);
    // a label's box above its point (about 6.5 px per character at 11 px), if on screen and clear of the others
    const place = (lng, lat, chars, above) => {
      const pt = map.project([lng, lat]), w = 6.5 * chars + 14, h = 18;
      const box = [pt.x - w / 2, pt.y - above - h, pt.x + w / 2, pt.y];
      if (box[0] < 0 || box[2] > W || box[1] < 0 || pt.y > H) return false;
      if (boxes.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])) return false;
      boxes.push(box);
      return true;
    };
    S.cfg.cities.forEach((c, i) => { if (inView(c[1], c[2]) && place(c[1], c[2], c[0].length, 8)) cities.add(i); });
    if (map.getZoom() >= PEAK_ZOOM && S.peaks) {
      const max = W < 640 ? PEAK_MAX_PHONE : PEAK_MAX;
      S.labelPeaks = S.labelPeaks || pickLabelPeaks(S.peaks);
      for (const p of S.labelPeaks) {
        if (!inView(p[4][0], p[4][1])) continue;
        if (shown.size >= max) break;
        if (place(p[4][0], p[4][1], p[1].length + (p[2] != null ? 7 : 0), STEM)) shown.add(p[0]);
      }
    }
    S.peakMarkers = S.peakMarkers || new Map();
    for (const [id, m] of S.peakMarkers) if (!shown.has(id)) { m.remove(); S.peakMarkers.delete(id); }
    for (const id of shown) {
      if (!S.peakMarkers.has(id)) S.peakMarkers.set(id, peakMarker(S.peaks.find((p) => p[0] === id)).addTo(map));
    }
    S.cityMarkers = S.cityMarkers || new Map();
    for (const [i, m] of S.cityMarkers) if (!cities.has(i)) { m.remove(); S.cityMarkers.delete(i); }
    for (const i of cities) if (!S.cityMarkers.has(i)) S.cityMarkers.set(i, cityMarker(S.cfg.cities[i]).addTo(map));
  }

  // the peak list (api.py), fetched the first time the search is used or the map shows labels (zoomed in); a
  // search already showing results is
  // run again when it arrives ("peaks_ready"). Each entry gets what the search matches at its end, in lower case.
  function loadPeaks() {
    if (S.peaksLoading || !S.cfg || !S.cfg.peaks_url) return;
    S.peaksLoading = true;
    fetch(origin() + S.cfg.peaks_url).then((r) => r.ok ? r.json() : Promise.reject(r.status)).then((list) => {
      S.peaks = list.map((e) => [...e, [e[1], e[3]].filter((x) => x).join(" / ").toLowerCase()]);
      if (window.dash_clientside && window.dash_clientside.set_props)
        window.dash_clientside.set_props("peaks_ready", { data: S.peaks.length });
      if (S.loaded) updatePeakLabels();
    }).catch(() => { S.peaksLoading = false; });     // try again on the next visit to the search field
  }
  document.addEventListener("focusin", (e) => { if (e.target.closest && e.target.closest(".glacier-search")) loadPeaks(); });

  function flyToOverview() {
    stopPeakFlight();
    const cam = S.map.cameraForBounds(S.cfg.alps_bounds, { padding: 30 });
    // essential: also flown with "reduce motion" set, like the glacier flights (otherwise MapLibre jumps)
    if (cam) S.map.flyTo({ center: cam.center, zoom: cam.zoom, pitch: 0, bearing: 0, duration: 2000, essential: true });
  }

  // Usage statistics: which glaciers are looked at. A tiny request that nginx answers itself (cfg.hit_url, 204) and
  // writes only to the anonymised statistics log (privacy page). "start": the glacier the page opened with (from a
  // link); "pick": chosen on the map or in the search.
  function countGlacier(rgi) {
    if (!S.cfg.hit_url) return;
    const how = S.firstFlyDone ? "pick" : "start";    // set after the page's first apply
    try { fetch(`${S.cfg.hit_url}?g=${encodeURIComponent(rgi)}&how=${how}`, { keepalive: true, cache: "no-store" }).catch(() => {}); }
    catch (e) { /* statistics only */ }
  }

  function apply() {
    if (!S.loaded || !S.state) return;
    const st = S.state, map = S.map;
    let restyled = false;
    // the map always has the dark look (the satellite image, space around the globe; without the image the dark
    // hillshade); only the panels follow the visitor's light or dark setting (data-theme, config.INDEX_STRING)
    if (S.appliedTheme !== "dark") { setTheme("dark"); S.appliedTheme = "dark"; restyled = true; }
    if (S.appliedVar !== st.variable) { setLut(st.variable); S.appliedVar = st.variable; }
    const newGlacier = st.rgi !== S.rgi;
    S.rgi = st.rgi;
    if (newGlacier && st.rgi) countGlacier(st.rgi);
    if (restyled) refreshDrape();
    if (newGlacier && S.urlView) {
      // opened from a link with a camera: stay there. The selection may still be on its way from the
      // server (null first), so the link's view only ends once the link's glacier has arrived.
      if (st.rgi || urlGlacier() === null) S.urlView = null;
    } else if (newGlacier && st.rgi) flyToGlacier(st.rgi, S.firstFlyDone ? 2500 : 3500);
    else if (newGlacier && !S.homeFlight) flyToOverview();      // selection cleared: back to all glaciers
    if (newGlacier) S.homeFlight = false;
    S.firstFlyDone = true;
    updateHome();
    sync();
  }

  // ways back after moving the camera: a click on the search field while it shows the selected glacier returns to
  // that glacier's view; the home button (goHome) flies to the whole Alps at once and clears the selection (the
  // × button), without apply() starting the flight again when the cleared selection arrives
  function goHome() {
    const clear = document.getElementById("glacier_clear");
    flyToOverview();
    if (S.rgi && clear) { S.homeFlight = true; clear.click(); }
  }
  document.addEventListener("click", (e) => {
    if (!S.loaded || !e.target.closest) return;
    const box = e.target.closest(".glacier-search");
    const onField = box && box.classList.contains("has-sel") && e.target.closest(".gs-input");
    if (onField && S.rgi) flyToGlacier(S.rgi, 1500);
  });

  // the colour bar is a div acting as a button: Enter and Space press it, as for a real button
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("div[role=button]")) {
      e.preventDefault(); e.target.click();
    }
  });

  // completion in the search field: when the first result's name starts with what was typed, the rest of it
  // shows faintly behind the text; Tab (or → at the end) takes it over. Typed in another language (a peak's other
  // name) or in the middle of a name, nothing is offered and Tab moves on as usual.
  function completion(box) {
    const input = box.querySelector("input"), first = box.querySelector(".gs-results:not(.is-empty) .gs-hit .gs-name");
    const typed = input.value;
    if (!first || !typed.trim() || document.activeElement !== input || input.selectionStart !== typed.length) return null;
    const name = first.textContent;
    return name.length > typed.length && name.toLowerCase().startsWith(typed.toLowerCase()) ? name : null;
  }
  function setField(input, value) {                     // as if typed: React (Dash) takes it from the input event
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function updateGhost(box) {
    let ghost = box.querySelector(".gs-ghost");
    if (!ghost) {
      ghost = document.createElement("div");
      ghost.className = "gs-ghost"; ghost.setAttribute("aria-hidden", "true");
      ghost.innerHTML = "<span class=\"gs-ghost-typed\"></span><span class=\"gs-ghost-rest\"></span>";
      box.appendChild(ghost);
    }
    const input = box.querySelector("input"), name = completion(box);
    const fits = input.scrollWidth <= input.clientWidth;   // a scrolled field would put the rest in the wrong place
    ghost.classList.toggle("is-shown", !!name && fits);
    if (name) {
      // where and how the field draws its text, taken from the input itself (Dash 4 puts the field's class on a
      // wrapper and styles the input on its own), so the rest follows the typed text exactly
      const cs = getComputedStyle(input), ib = input.getBoundingClientRect(), bb = box.getBoundingClientRect();
      ghost.style.paddingLeft = `${ib.left - bb.left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth)}px`;
      for (const k of ["fontFamily", "fontSize", "fontWeight", "letterSpacing"]) ghost.style[k] = cs[k];
      ghost.firstChild.textContent = input.value; ghost.lastChild.textContent = name.slice(input.value.length);
    }
  }
  {
    const watch = () => {
      const box = document.querySelector(".glacier-search"), res = box && box.querySelector(".gs-results");
      if (!res) { setTimeout(watch, 300); return; }  // Dash renders the layout after this script
      new MutationObserver(() => updateGhost(box)).observe(res, { childList: true, subtree: true, attributes: true });
      // the selected glacier (name, RGI ID) is drawn over the field only while the field holds exactly its name:
      // checked at every keystroke, so deleting never shows it over other text or the placeholder
      const input = box.querySelector("input"), shown = box.querySelector("#glacier_display_name");
      const sync = () => box.toggleAttribute("data-sel-text", !!shown && !!shown.textContent && input.value === shown.textContent);
      if (input && shown) {
        new MutationObserver(sync).observe(shown, { childList: true, characterData: true, subtree: true });
        input.addEventListener("input", sync);
        new MutationObserver(sync).observe(input, { attributes: true, attributeFilter: ["value"] });
        sync();
      }
      for (const ev of ["input", "focusin", "focusout", "keyup", "click"]) box.addEventListener(ev, () => setTimeout(() => updateGhost(box), 0));
    };
    watch();
  }

  // glacier search by keyboard: arrows move between the field and the results, Enter picks the highlighted result
  // (Enter in the field picks the first one), typing goes back to the field, Esc closes the results; Tab completes
  document.addEventListener("keydown", (e) => {
    const box = e.target.closest && e.target.closest(".glacier-search");
    if (!box) return;
    const input = box.querySelector("input"), hits = [...box.querySelectorAll(".gs-hit")];
    const at = hits.indexOf(e.target);
    if (e.target === input && ((e.key === "Tab" && !e.shiftKey) || e.key === "ArrowRight")) {
      const name = completion(box);
      if (name) { e.preventDefault(); setField(input, name); return; }
    }
    if (e.key === "Escape") { e.target.blur(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!hits.length) return;
      e.preventDefault();
      const next = e.key === "ArrowDown" ? Math.min(at + 1, hits.length - 1) : at - 1;
      (next < 0 ? input : hits[next]).focus();
    } else if (at >= 0 && e.key === "Enter") {
      e.preventDefault(); e.target.click();
    } else if (at >= 0 && (e.key.length === 1 || e.key === "Backspace")) {
      input.focus();                         // the key then lands in the field
    }
  });

  // ---------------------------------------------------------------- a new version after a restart
  // The page knows the version it was built with (cfg.version); after a restart with new code its callbacks may
  // no longer exist on the server. Checked every 5 minutes, when the tab comes back, and right after a failed
  // callback; if the server's differs, a note offers to reload (the address keeps the view).
  function checkVersion() {
    if (!S.cfg || S.updateShown) return;
    fetch(origin() + "/api3d/version", { cache: "no-store" }).then((r) => r.ok ? r.text() : null).then((v) => {
      if (v && v.trim() !== S.cfg.version) showUpdate();
    }).catch(() => {});
  }
  function showUpdate() {
    const stack = document.querySelector(".bottom-stack");
    if (!stack || S.updateShown) return;
    S.updateShown = true;
    const el = document.createElement("div");
    el.className = "float update-note";
    el.setAttribute("role", "status");
    el.innerHTML = `<span>${esc(S.cfg.t.update)}</span><button class="btn">${esc(S.cfg.t.reload)}</button>`;
    el.querySelector("button").addEventListener("click", () => window.location.reload());
    stack.insertBefore(el, stack.firstChild);
  }
  setInterval(checkVersion, 5 * 60 * 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkVersion(); });
  const fetch0 = window.fetch.bind(window);
  window.fetch = (...a) => fetch0(...a).then((r) => {
    if (!r.ok && String((a[0] && a[0].url) || a[0]).includes("_dash-update-component")) checkVersion();
    return r;
  });

  window.Map3D = {
    render(state, cfg) {
      S.state = state;
      if (!S.map && !init(cfg)) {
        // map container or MapLibre not there yet: retry shortly
        setTimeout(() => window.Map3D.render(S.state, cfg), 200);
        return;
      }
      apply();
    },
    busy() { return S.frameReq !== null || S.bedReq.size > 0; },
    flyToPeak,
    peaks() { return S.peaks || []; },
  };
})();
