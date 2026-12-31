#!/usr/bin/env node
/**
 * Builds compact, lazily-loadable JSON from Australian open GTFS feeds.
 *
 *   node scripts/build-gtfs.js                          # defaults to SA (Adelaide Metro)
 *   node scripts/build-gtfs.js --region=qld             # downloads Translink SEQ GTFS
 *   node scripts/build-gtfs.js --region=vic feed.zip    # uses a local GTFS zip
 *
 * Output:
 *   SA:  public/gtfs/
 *   QLD: public/gtfs-qld/
 *   VIC: public/gtfs-vic/
 *   NSW: public/gtfs-nsw/
 *   WA:  public/gtfs-wa/
 *   TAS: public/gtfs-tas/
 */
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const REGION_SOURCES = {
  sa: {
    url: 'https://gtfs.adelaidemetro.com.au/v1/static/latest/google_transit.zip',
    out: path.join(__dirname, '..', 'public', 'gtfs'),
    label: 'South Australia (Adelaide Metro)',
  },
  qld: {
    url: 'https://gtfsrt.api.translink.com.au/GTFS/SEQ_GTFS.zip',
    out: path.join(__dirname, '..', 'public', 'gtfs-qld'),
    label: 'Queensland (Translink SEQ)',
  },
  vic: {
    url: 'https://opendata.transport.vic.gov.au/dataset/3f4e292e-7f8a-4ffe-831f-1953be0fe448/resource/8af7737c-5c9e-4022-aa98-911aa04370a7/download/gtfs.zip',
    out: path.join(__dirname, '..', 'public', 'gtfs-vic'),
    label: 'Victoria (PTV Melbourne)',
  },
  nsw: {
    url: 'https://opendata.transport.nsw.gov.au/data/dataset/d1f68d4f-b778-44df-9823-cf2fa922e47f/resource/67974f14-01bf-47b7-bfa5-c7f2f8a950ca/download/full_greater_sydney_gtfs_static_0.zip',
    out: path.join(__dirname, '..', 'public', 'gtfs-nsw'),
    label: 'New South Wales (Transport for NSW)',
  },
  wa: {
    url: null,
    out: path.join(__dirname, '..', 'public', 'gtfs-wa'),
    label: 'Western Australia (Transperth) — pass local GTFS zip path',
  },
  tas: {
    url: null,
    out: path.join(__dirname, '..', 'public', 'gtfs-tas'),
    label: 'Tasmania (Metro Tasmania) — pass local GTFS zip path',
  },
};

const cliArgs = process.argv.slice(2);
const regionFlag = cliArgs.find((a) => a.startsWith('--region='));
const REGION_KEY = (regionFlag ? regionFlag.split('=')[1] : 'sa').trim().toLowerCase();
const REGION_CFG = REGION_SOURCES[REGION_KEY];
if (!REGION_CFG) {
  console.error(`Unknown --region=${REGION_KEY}. Supported: ${Object.keys(REGION_SOURCES).join(', ')}`);
  process.exit(1);
}
const LOCAL_ZIP = cliArgs.find((a) => !a.startsWith('--region='));
const FEED_URL = REGION_CFG.url;
const OUT = REGION_CFG.out;

function parseLine(line) {
  if (line.indexOf('"') === -1) return line.split(',');
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function* rows(text) {
  const lines = text.split(/\r?\n/);
  const header = parseLine(lines[0].replace(/^\uFEFF/, ''));
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const v = parseLine(lines[i]);
    const o = {};
    for (let j = 0; j < header.length; j++) o[header[j]] = v[j];
    yield o;
  }
}

/**
 * Streams CSV rows straight out of a Node Buffer without allocating a single
 * >512 MB JavaScript string (fixes ERR_STRING_TOO_LONG on NSW shapes.txt).
 */
function* rowsFromBuffer(buf) {
  let start = 0;
  let header = null;
  while (start < buf.length) {
    let end = buf.indexOf(0x0a, start);
    if (end === -1) end = buf.length;
    let lineEnd = end;
    if (lineEnd > start && buf[lineEnd - 1] === 0x0d) lineEnd--;
    if (lineEnd > start) {
      const line = buf.toString('utf8', start, lineEnd);
      if (!header) {
        header = parseLine(line.replace(/^\uFEFF/, ''));
      } else {
        const v = parseLine(line);
        const o = {};
        for (let j = 0; j < header.length; j++) o[header[j]] = v[j];
        yield o;
      }
    }
    start = end + 1;
  }
}

const toSec = (t) => {
  if (!t) return null;
  const p = t.split(':');
  return (+p[0]) * 3600 + (+p[1]) * 60 + (+p[2] || 0);
};

// Douglas-Peucker on a flat [lat,lon,...] array (planar approximation is fine at city scale).
function simplify(pts, tol) {
  const n = pts.length / 2;
  if (n <= 2) return pts;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  const cosLat = Math.cos((pts[0] * Math.PI) / 180);
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0, idx = -1;
    const ax = pts[2 * a + 1] * cosLat, ay = pts[2 * a];
    const bx = pts[2 * b + 1] * cosLat, by = pts[2 * b];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const px = pts[2 * i + 1] * cosLat, py = pts[2 * i];
      let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(+pts[2 * i].toFixed(5), +pts[2 * i + 1].toFixed(5));
  return out;
}

/**
 * Maps both standard GTFS route_type (0,2,3,4) and Extended GTFS route_type
 * (100-117 Rail, 400-405 Metro/Urban Rail, 700-717 Bus, 900-907 Tram/Light Rail,
 * 1000+ Ferry) into MetroGo's TransitMode. Returns null to skip unsupported modes (ferry).
 */
function classifyGtfsRouteType(type, desc) {
  if (type === 4 || (type >= 1000 && type < 1100)) return null; // Ferry
  if (type === 0 || (type >= 900 && type < 910)) return 'tram';
  if (type === 2 || (type >= 100 && type < 120) || (type >= 400 && type < 410)) return 'train';
  if (/o-?bahn/i.test(desc || '')) return 'obahn';
  return 'bus';
}

async function main() {
  let buf;
  if (LOCAL_ZIP) {
    console.log(`[${REGION_KEY.toUpperCase()}] Reading local GTFS zip:`, LOCAL_ZIP);
    buf = fs.readFileSync(LOCAL_ZIP);
  } else if (FEED_URL) {
    console.log(`[${REGION_KEY.toUpperCase()}] Downloading ${REGION_CFG.label}:`, FEED_URL);
    const res = await fetch(FEED_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${FEED_URL}`);
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    console.error(`[${REGION_KEY.toUpperCase()}] ${REGION_CFG.label}`);
    console.error(`Usage: node scripts/build-gtfs.js --region=${REGION_KEY} <path-to-gtfs.zip>`);
    process.exit(1);
  }
  const rootZip = new AdmZip(buf);
  let sources = [];
  if (rootZip.getEntry('routes.txt')) {
    sources = [{ prefix: '', name: 'root', zip: rootZip }];
  } else {
    // PTV Melbourne's gtfs.zip wraps mode-specific zips (1=V/Line, 2=Metro Trains, 3=Yarra Trams, 4=Metro Bus, etc.)
    const nested = rootZip
      .getEntries()
      .filter((e) => !e.isDirectory && /google_transit\.zip$/i.test(e.entryName))
      .sort((a, b) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true }));
    if (nested.length > 0) {
      console.log(
        `[${REGION_KEY.toUpperCase()}] Merging ${nested.length} nested GTFS feeds: ${nested.map((e) => e.entryName).join(', ')}`
      );
      sources = nested.map((e) => {
        const folder = e.entryName.replace(/\/google_transit\.zip$/i, '').replace(/[^a-zA-Z0-9]/g, '');
        return { prefix: `${folder}_`, name: e.entryName, zip: new AdmZip(rootZip.readFile(e)) };
      });
    } else {
      throw new Error('Missing routes.txt');
    }
  }

  const readOpt = (z, name) => {
    const e = z.getEntry(name);
    return e ? z.readAsText(e) : '';
  };
  const readRowsOpt = (z, name) => {
    const e = z.getEntry(name);
    return e ? rowsFromBuffer(z.readFile(e)) : [];
  };

  // ---- routes
  const routes = []; // kept routes
  const routeIdx = new Map();
  // ---- stops
  const stopsRaw = [];
  const stopIdx = new Map();
  // ---- services
  const serviceKeys = [];
  const serviceIdx = new Map();
  const services = [];
  // ---- trips
  const trips = new Map();

  for (const src of sources) {
    const { prefix, zip } = src;
    const routesTxt = readOpt(zip, 'routes.txt');
    if (!routesTxt) continue;

    for (const r of rows(routesTxt)) {
      const type = +r.route_type;
      const mode = classifyGtfsRouteType(type, r.route_desc);
      if (!mode) continue;
      const def = { tram: 'D92766', train: 'E87722', obahn: '22A856', bus: '0096D6' }[mode];
      const rid = prefix + r.route_id;
      routeIdx.set(rid, routes.length);
      routes.push({
        id: rid,
        c: r.route_short_name || r.route_id,
        n: r.route_long_name || '',
        d: r.route_desc || '',
        m: mode,
        col: '#' + (r.route_color || def),
        t: type,
      });
    }

    const stopsTxt = readOpt(zip, 'stops.txt');
    if (stopsTxt) {
      for (const s of rows(stopsTxt)) {
        const sid = prefix + s.stop_id;
        stopIdx.set(sid, stopsRaw.length);
        stopsRaw.push({
          ...s,
          stop_id: sid,
          parent_station: s.parent_station ? prefix + s.parent_station : '',
        });
      }
    }

    const calTxt = readOpt(zip, 'calendar.txt');
    if (calTxt) {
      for (const c of rows(calTxt)) {
        const svid = prefix + c.service_id;
        serviceIdx.set(svid, services.length);
        serviceKeys.push(svid);
        services.push({
          d: [c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday, c.sunday].join(''),
          s: +c.start_date, e: +c.end_date, a: [], x: [],
        });
      }
    }

    const calDatesTxt = readOpt(zip, 'calendar_dates.txt');
    if (calDatesTxt) {
      for (const c of rows(calDatesTxt)) {
        const svid = prefix + c.service_id;
        let i = serviceIdx.get(svid);
        if (i === undefined) {
          i = services.length; serviceIdx.set(svid, i); serviceKeys.push(svid);
          services.push({ d: '0000000', s: 0, e: 0, a: [], x: [] });
        }
        (c.exception_type === '1' ? services[i].a : services[i].x).push(+c.date);
      }
    }

    const tripsTxt = readOpt(zip, 'trips.txt');
    if (tripsTxt) {
      for (const t of rows(tripsTxt)) {
        const rid = prefix + t.route_id;
        if (!routeIdx.has(rid)) continue;
        const tid = prefix + t.trip_id;
        trips.set(tid, {
          id: tid, route: rid, service: serviceIdx.get(prefix + t.service_id), head: t.trip_headsign || '',
          dir: +t.direction_id || 0, shape: t.shape_id ? prefix + t.shape_id : '', times: [],
        });
      }
    }

    console.log(`Reading stop_times${src.name !== 'root' ? ` (${src.name})` : ''}…`);
    for (const st of readRowsOpt(zip, 'stop_times.txt')) {
      const t = trips.get(prefix + st.trip_id);
      if (!t) continue;
      const si = stopIdx.get(prefix + st.stop_id);
      if (si === undefined) continue;
      const dep = toSec(st.departure_time), arr = toSec(st.arrival_time);
      t.times.push([+st.stop_sequence, si, dep == null ? arr : dep]);
    }
  }

  // ---- group trips by route / pattern
  const perRoute = new Map(); // route_id -> {patterns, patKey, trips, shapes:Set}
  const routeStopSet = new Map(); // route_id -> Set(stop idx)
  for (const t of trips.values()) {
    if (t.times.length < 2) continue;
    t.times.sort((a, b) => a[0] - b[0]);
    const stopsSeq = t.times.map((x) => x[1]);
    const first = t.times[0][2];
    const offs = t.times.map((x) => x[2] - first);
    let pr = perRoute.get(t.route);
    if (!pr) { pr = { patterns: [], patKey: new Map(), trips: [], shapes: new Set() }; perRoute.set(t.route, pr); }
    const key = stopsSeq.join(',') + '|' + t.shape + '|' + t.head;
    let pi = pr.patKey.get(key);
    if (pi === undefined) {
      pi = pr.patterns.length;
      pr.patKey.set(key, pi);
      pr.patterns.push({ h: t.head, d: t.dir, s: stopsSeq, o: offs, sh: t.shape });
      if (t.shape) pr.shapes.add(t.shape);
    }
    const base = pr.patterns[pi].o;
    const same = base.length === offs.length && base.every((v, i) => v === offs[i]);
    const tr = { i: t.id, p: pi, s: first, v: t.service };
    if (!same) tr.o = offs;
    pr.trips.push(tr);
    let rs = routeStopSet.get(t.route);
    if (!rs) { rs = new Set(); routeStopSet.set(t.route, rs); }
    for (const s of stopsSeq) rs.add(s);
  }

  // ---- shapes (only those referenced)
  console.log('Reading shapes…');
  const needed = new Set();
  for (const pr of perRoute.values()) for (const s of pr.shapes) needed.add(s);
  const rawShapes = new Map();
  for (const src of sources) {
    const { prefix, zip } = src;
    for (const sp of readRowsOpt(zip, 'shapes.txt')) {
      const shid = prefix + sp.shape_id;
      if (!needed.has(shid)) continue;
      let a = rawShapes.get(shid);
      if (!a) { a = []; rawShapes.set(shid, a); }
      a.push([+sp.shape_pt_sequence, +sp.shape_pt_lat, +sp.shape_pt_lon]);
    }
  }
  const shapeOut = new Map();
  for (const [id, pts] of rawShapes) {
    pts.sort((a, b) => a[0] - b[0]);
    const flat = [];
    for (const p of pts) flat.push(p[1], p[2]);
    shapeOut.set(id, simplify(flat, 0.00005)); // ~5 m
  }

  // ---- write per-route files
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'routes'), { recursive: true });
  let routeBytes = 0;
  for (const [rid, pr] of perRoute) {
    const shapeList = [...pr.shapes];
    const shapeLocal = new Map(shapeList.map((s, i) => [s, i]));
    const payload = {
      id: rid,
      patterns: pr.patterns.map((p) => ({ h: p.h, d: p.d, s: p.s, o: p.o, sh: shapeLocal.has(p.sh) ? shapeLocal.get(p.sh) : -1 })),
      trips: pr.trips,
      shapes: shapeList.map((s) => shapeOut.get(s) || []),
    };
    const json = JSON.stringify(payload);
    routeBytes += json.length;
    fs.writeFileSync(path.join(OUT, 'routes', encodeURIComponent(rid) + '.json'), json);
  }

  // ---- stop -> routes, parents
  const stopRoutes = stopsRaw.map(() => []);
  for (const [rid, set] of routeStopSet) {
    const ri = routeIdx.get(rid);
    for (const s of set) stopRoutes[s].push(ri);
  }
  const parentOf = stopsRaw.map((s) => (s.parent_station && stopIdx.has(s.parent_station) ? stopIdx.get(s.parent_station) : -1));
  // parents inherit children's routes
  stopsRaw.forEach((s, i) => {
    const p = parentOf[i];
    if (p >= 0) for (const r of stopRoutes[i]) if (!stopRoutes[p].includes(r)) stopRoutes[p].push(r);
  });

  const stopsOut = [];
  const remap = new Map();
  stopsRaw.forEach((s, i) => {
    if (!stopRoutes[i].length) return; // no service in this feed
    remap.set(i, stopsOut.length);
    stopsOut.push(i);
  });
  // NOTE: route files reference ORIGINAL stop indexes; keep a stable mapping by emitting original index.
  const stops = stopsOut.map((i) => {
    const s = stopsRaw[i];
    const desc = s.stop_desc || '';
    const suburb = desc.includes(',') ? desc.split(',').pop().trim() : '';
    return {
      x: i, // original index (used by route files)
      i: s.stop_id, c: s.stop_code || '', n: s.stop_name, a: desc, s: suburb,
      la: +(+s.stop_lat).toFixed(6), lo: +(+s.stop_lon).toFixed(6),
      p: parentOf[i], t: s.location_type === '1' ? 1 : 0, r: stopRoutes[i].sort((a, b) => a - b),
    };
  });

  const feedInfoEntry = sources[0]?.zip.getEntry('feed_info.txt');
  const feedInfo = feedInfoEntry ? [...rows(sources[0].zip.readAsText(feedInfoEntry))][0] || {} : {};
  const index = {
    version: feedInfo.feed_version, start: +feedInfo.feed_start_date, end: +feedInfo.feed_end_date,
    built: new Date().toISOString(), routes, stops, services,
  };
  fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index));
  fs.writeFileSync(
    path.join(OUT, 'meta.json'),
    JSON.stringify({
      version: String(index.version || ''),
      start: index.start || 0,
      end: index.end || 0,
      built: index.built,
      routes: routes.length,
      stops: stops.length,
    })
  );

  const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
  const byMode = routes.reduce((a, r) => ((a[r.m] = (a[r.m] || 0) + 1), a), {});
  console.log(`Stops with service: ${stops.length} (of ${stopsRaw.length}); stations: ${stops.filter((s) => s.t).length}`);
  console.log(`Routes: ${routes.length}`, byMode, `route files: ${perRoute.size} (${mb(routeBytes)})`);
  console.log(`index.json: ${mb(fs.statSync(path.join(OUT, 'index.json')).size)}; feed v${index.version} ${index.start}-${index.end}`);
}

main().catch((e) => { console.error(e); process.exit(1); });

