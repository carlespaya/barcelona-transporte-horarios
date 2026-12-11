// Conversión de los GTFS de Barcelona al formato compacto de la app. La usan el script
// scripts/build-data.mjs (al compilar) y el script de horarios (servidor-horarios/horarios.mjs).
//
// Los horarios se agrupan en "patrones" (secuencia de paradas + forma) y "perfiles" (tiempos de
// paso relativos a la salida). Cada viaje es solo: línea, servicio, cabecera, patrón, hora de
// salida y perfil.
//
// Particularidades de Barcelona:
//  · Una red puede juntar varias fuentes (fuentes[]): «Tren» = Metro de TMB + FGC + TRAM + Rodalies,
//    para que se combinen como una sola red de trenes. Con varias, los id llevan delante «<fuente>:».
//  · filtro: de un GTFS solo se toma una parte. TMB publica bus y metro juntos (se separan por
//    route_type) y Renfe publica todas las Cercanías de España en un solo fichero de ~300 MB: se
//    quedan las rutas de Rodalies de Catalunya (route_id «51T…») y stop_times se filtra línea a línea
//    antes de leerlo, para no llenar la memoria.
//  · frequencies.txt (TMB publica algunas franjas «cada X min»): se convierte en salidas concretas.
//  · transfers.txt con tiempo mínimo (pasillos de metro de TMB): se guarda en `cambios` para el
//    planificador de rutas.
//  · Si los datos de una fuente acaban pronto (Rodalies publica solo ~30 días; TRAM, ~1 mes), se alarga
//    con su semana tipo durante un año (out.tipo lo indica).
const MDB = id => `https://files.mobilitydatabase.org/mdb-${id}/latest.zip`;     // copias diarias de Mobility Database
const TMB = MDB(2359);        // el original (api.tmb.cat) pide clave; la copia es pública y se renueva a diario
export const REDES_GTFS = [
  { id: 'emt', nombre: 'Bus', unidad: 'autobús', unidades: 'autobuses', parada: 'Parada', paradas: 'paradas',
    acento: '#DA291C', maxAndar: 1500,
    fuentes: [
      { id: 'tmb', nombre: 'Autobuses TMB', url: TMB, prefijo: '', filtro: { tipos: ['3'] } },
      // Autobuses metropolitanos (AMB): Aerobús, nocturnos (N), las «B», «L», «M»… de los municipios del área
      { id: 'amb', nombre: 'Autobuses metropolitanos (AMB)', url: 'https://www.ambmobilitat.cat/OpenData/google_transit.zip', prefijo: '' },
    ] },
  { id: 'metro', nombre: 'Tren', unidad: 'tren', unidades: 'trenes', parada: 'Estación', paradas: 'estaciones',
    acento: '#1F3A93', maxAndar: 2000, orden: ['L', 'FM', 'FV', 'S', 'R', 'T'],
    fuentes: [
      { id: 'metro', nombre: 'Metro de Barcelona (TMB)', url: TMB, prefijo: '', filtro: { tipos: ['1', '7'] } },
      // Sin las líneas de montaña ni las de Lleida (Cremallera de Núria «L1», Montserrat, RL1/RL2) ni el
      // bus sustitutorio. tiempoReal: la posición de cada tren (dadesobertes.fgc.cat) con el mismo trip_id
      { id: 'fgc', nombre: 'FGC', url: 'https://www.fgc.cat/google/google_transit.zip', prefijo: '',
        filtro: { excluir: ['L1', 'MM', 'RL1', 'RL2', 'BusBV'] }, tiempoReal: 'fgc' },
      { id: 'tram', nombre: 'TRAM (Trambaix)', url: 'https://opendata.tram.cat/GTFS/zip/TBX.zip', prefijo: '' },
      { id: 'trambesos', nombre: 'TRAM (Trambesòs)', url: 'https://opendata.tram.cat/GTFS/zip/TBS.zip', prefijo: '' },
      // tiempoReal: los id de viaje coinciden con el GTFS-RT abierto de Renfe (posición y retraso)
      { id: 'rodalies', nombre: 'Rodalies de Catalunya', url: 'https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip',
        prefijo: '', filtro: { rutas: '^51T' }, tiempoReal: 'renfe' },
    ] },
];
export const FUENTES = REDES_GTFS.flatMap(r => r.fuentes.map(f => ({ ...f, red: r.id })));

// ── CSV (con comillas; sin saltos de línea dentro de campos, como en estos GTFS) ──
function partirLinea(l) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) { if (c === '"') { if (l[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
export function leerCsv(texto) {
  if (texto == null) return null;
  const lineas = texto.replace(/^﻿/, '').split(/\r?\n/).filter(x => x.length);
  const cab = partirLinea(lineas[0]).map(s => s.trim());
  return lineas.slice(1).map(l => { const v = partirLinea(l); const o = {}; cab.forEach((k, i) => { o[k] = (v[i] ?? '').trim(); }); return o; });
}
// Solo la cabecera y las filas cuya columna `col` está en `vale` (sin trocear el resto del fichero)
export function filtrarTexto(texto, col, vale) {
  if (texto == null) return null;
  texto = texto.replace(/^﻿/, '');
  let i = texto.indexOf('\n'); if (i < 0) return texto;
  const cab = texto.slice(0, i).replace(/\r$/, ''), k = partirLinea(cab).map(s => s.trim()).indexOf(col);
  if (k < 0) return texto;
  const out = [cab];
  while (i < texto.length) {
    let j = texto.indexOf('\n', i + 1); if (j < 0) j = texto.length;
    const l = texto.slice(i + 1, j).replace(/\r$/, '');
    if (l) { const v = (l.includes('"') ? partirLinea(l) : l.split(','))[k]; if (v != null && vale.has(v.trim())) out.push(l); }
    i = j;
  }
  return out.join('\n');
}
const segs = t => { if (!t) return NaN; const [h, m, s] = t.split(':').map(Number); return h * 3600 + m * 60 + (s || 0); };

// ── Colores: los del GTFS o, si casi todas las líneas comparten color (EMT), una paleta HCL como en R ──
function hcl2hex(h, c, l) {
  const hr = h * Math.PI / 180, U = c * Math.cos(hr), V = c * Math.sin(hr);
  const Xn = 95.047, Yn = 100, Zn = 108.883, un = 4 * Xn / (Xn + 15 * Yn + 3 * Zn), vn = 9 * Yn / (Xn + 15 * Yn + 3 * Zn);
  const Y = l > 8 ? Yn * Math.pow((l + 16) / 116, 3) : Yn * l / 903.3;
  const u = U / (13 * l) + un, v = V / (13 * l) + vn;
  const X = 9 * Y * u / (4 * v), Z = -X / 3 - 5 * Y + 3 * Y / v;
  const lin = [3.240479 * X - 1.537150 * Y - 0.498535 * Z, -0.969256 * X + 1.875992 * Y + 0.041556 * Z, 0.055648 * X - 0.204043 * Y + 1.057311 * Z]
    .map(x => x / 100);
  const g = x => { x = Math.max(0, Math.min(1, x)); return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055; };
  return '#' + lin.map(x => Math.round(g(x) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}
const lum = hex => { const n = parseInt(hex.slice(1), 16); return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; };
function ordenNatural(a, b) {
  const la = /[A-Za-z]/.test(a), lb = /[A-Za-z]/.test(b);
  if (la !== lb) return la ? 1 : -1;
  const pa = la ? a.replace(/\d.*$/, '') : '', pb = lb ? b.replace(/\d.*$/, '') : '';
  if (pa !== pb) return pa < pb ? -1 : 1;
  const na = parseInt(a.replace(/\D/g, ''), 10), nb = parseInt(b.replace(/\D/g, ''), 10);
  const xa = isNaN(na) ? 99999 : na, xb = isNaN(nb) ? 99999 : nb;
  return xa !== xb ? xa - xb : (a < b ? -1 : a > b ? 1 : 0);
}

// ── Polilínea codificada (algoritmo de Google, 5 decimales) ──
function codificar(pts) {
  let out = '', pla = 0, plo = 0;
  const enc = v => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const [la, lo] of pts) { const a = Math.round(la * 1e5), o = Math.round(lo * 1e5); out += enc(a - pla) + enc(o - plo); pla = a; plo = o; }
  return out;
}

// Huella numérica de un id de viaje (FGC: su tiempo real usa el trip_id del GTFS). La misma en la app.
export function huellaViaje(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 99999989 + 1;
}

// ── Fechas como número AAAAMMDD ──
const fNum = d => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
const numF = n => new Date(Math.floor(n / 10000), Math.floor(n / 100) % 100 - 1, n % 100);
const masDias = (n, k) => { const d = numF(n); d.setDate(d.getDate() + k); return fNum(d); };
const DN = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const finCalendario = (cal, calD) => Math.max(0, ...cal.map(c => Number(c.end_date) || 0), ...calD.filter(e => e.exception_type === '1').map(e => Number(e.date)));

// Nombres en mayúsculas («PLAZA DE CASTILLA») → «Plaza de Castilla»
function bonito(s) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  // Ya en minúsculas («Museo Del Prado», como los publica EMT): solo las partículas de en medio
  if (!/\p{Lu}/u.test(s) || s !== s.toUpperCase()) return s.replace(/(?!^)\b(De|Del|La|Las|Los|El)\b(?= )/g, w => w.toLowerCase());
  return s.toLowerCase().replace(/(^|[\s(\/.\-'])(\p{L})/gu, (m, p, l) => p + l.toUpperCase())
    .replace(/(?!^)\b(De|Del|La|Las|Los|El|Y|E|A|En)\b/g, w => w.toLowerCase());
}

// Si los datos acaban en menos de 90 días, se repite su semana tipo durante un año: para cada día
// de la semana se toma el día de las últimas 5 semanas con más viajes (así un festivo no sirve de
// modelo). Los servicios semanales largos se alargan; los de un solo día (Cercanías) se copian.
// Devuelve la fecha desde la que el horario es «tipo» (o null).
function alargar(cal, calD, trips, hoyNum, fin) {
  if (!fin || fin >= masDias(hoyNum, 90)) return null;
  const nViajes = new Map(); for (const t of trips) nViajes.set(t.service_id, (nViajes.get(t.service_id) || 0) + 1);
  const excPor = new Map(); for (const e of calD) { if (!excPor.has(e.date)) excPor.set(e.date, []); excPor.get(e.date).push(e); }
  const activos = n => {
    const w = (numF(n).getDay() + 6) % 7, s = new Set();
    for (const c of cal) if (Number(c[DN[w]]) === 1 && Number(c.start_date) <= n && Number(c.end_date) >= n) s.add(c.service_id);
    for (const e of excPor.get(String(n)) || []) e.exception_type === '1' ? s.add(e.service_id) : s.delete(e.service_id);
    return s;
  };
  const ref = new Array(7).fill(null), mejor = new Array(7).fill(0);
  for (let k = 0; k < 35; k++) {
    const n = masDias(fin, -k), s = activos(n), w = (numF(n).getDay() + 6) % 7;
    let v = 0; for (const x of s) v += nViajes.get(x) || 0;
    if (v > mejor[w]) { mejor[w] = v; ref[w] = s; }
  }
  const mascara = new Map();
  ref.forEach((s, w) => { if (s) for (const x of s) mascara.set(x, (mascara.get(x) || 0) | (1 << w)); });
  const desde = masDias(fin, 1), hasta = Math.max(masDias(fin, 365), masDias(hoyNum, 365));
  const porId = new Map(cal.map(c => [c.service_id, c])), copias = new Map();
  for (const [s, m] of mascara) {
    const c = porId.get(s);
    const dias = c ? DN.reduce((a, d, k) => a | (Number(c[d]) === 1 ? 1 << k : 0), 0) : 0;
    if (c && dias === m && masDias(Number(c.start_date), 28) <= Number(c.end_date)) { c.end_date = String(hasta); continue; }
    const id = s + '~tipo'; copias.set(s, id);
    const fila = { service_id: id, start_date: String(desde), end_date: String(hasta) };
    DN.forEach((d, k) => { fila[d] = m & (1 << k) ? '1' : '0'; });
    cal.push(fila);
  }
  if (copias.size) for (const t of trips.slice()) {
    const id = copias.get(t.service_id);
    if (id) trips.push({ ...t, service_id: id, trip_id: t.trip_id + '~tipo', _st: t._st || t.trip_id });
  }
  return desde;
}

// Lee y junta las fuentes de una red. leer: función (una sola fuente) o { idFuente: función }.
function juntar(red, leer, hoyNum) {
  const fuentes = red.fuentes || [{ id: red.id, nombre: red.nombre, prefijo: red.prefijo || '' }];
  const lectores = typeof leer === 'function' ? { [fuentes[0].id]: leer } : leer;
  const varias = fuentes.length > 1;
  const T = { routes: [], stops: [], trips: [], st: [], shapes: [], cal: [], calD: [], freq: [], fines: [], tipo: [], cambios: [] };
  for (const f of fuentes) {
    const lr = lectores[f.id];
    if (!lr) throw new Error(`Faltan los horarios de ${f.nombre || f.id}`);
    const p = varias ? f.id + ':' : '';
    const L = (n, cols) => {
      const filas = leerCsv(lr(n)) || [];
      if (p) for (const r of filas) for (const c of cols) if (r[c]) r[c] = p + r[c];
      return filas;
    };
    let routes = L('routes.txt', ['route_id']);
    const F = f.filtro, sinP = id => id.slice(p.length);
    if (F) routes = routes.filter(r => (!F.tipos || F.tipos.includes(r.route_type)) && (!F.excluir || !F.excluir.includes(sinP(r.route_id)))
      && (!F.rutas || new RegExp(F.rutas).test(sinP(r.route_id))));
    for (const r of routes) {
      if (f.prefijo && /^\d+$/.test(r.route_short_name)) r.route_short_name = f.prefijo + r.route_short_name;
      r.route_long_name = bonito(r.route_long_name).replace(/\s*-\s*/g, ' - ');
    }
    let cal = L('calendar.txt', ['service_id']), calD = L('calendar_dates.txt', ['service_id']);
    let trips = L('trips.txt', ['route_id', 'service_id', 'trip_id', 'shape_id']);
    const stops = L('stops.txt', ['stop_id', 'parent_station']);
    let st, freq = L('frequencies.txt', ['trip_id']), shapes;
    if (F) {
      // Solo lo de las rutas elegidas; stop_times se filtra como texto (Renfe: ~300 MB) antes de leerlo
      const rIds = new Set(routes.map(r => r.route_id));
      trips = trips.filter(t => rIds.has(t.route_id));
      const tIds = new Set(trips.map(t => sinP(t.trip_id))), sIds = new Set(trips.map(t => t.service_id)), shIds = new Set(trips.map(t => t.shape_id));
      cal = cal.filter(c => sIds.has(c.service_id)); calD = calD.filter(c => sIds.has(c.service_id));
      freq = freq.filter(x => tIds.has(sinP(x.trip_id)));
      st = leerCsv(filtrarTexto(lr('stop_times.txt'), 'trip_id', tIds)) || [];
      if (p) for (const r of st) { r.trip_id = p + r.trip_id; r.stop_id = p + r.stop_id; }
      shapes = L('shapes.txt', ['shape_id']).filter(s => shIds.has(s.shape_id));
    } else {
      st = L('stop_times.txt', ['trip_id', 'stop_id']);
      shapes = L('shapes.txt', ['shape_id']);
    }
    // Cambios con tiempo mínimo entre andenes distintos (pasillos de metro): [desde, hasta, segundos]
    for (const x of L('transfers.txt', ['from_stop_id', 'to_stop_id']))
      if (x.transfer_type === '2' && x.from_stop_id !== x.to_stop_id && Number(x.min_transfer_time) > 0 && !x.from_trip_id && !x.from_route_id)
        T.cambios.push([x.from_stop_id, x.to_stop_id, Number(x.min_transfer_time)]);
    for (const s of stops) s.stop_name = bonito(s.stop_name);
    for (const [ruta, A] of Object.entries(f.aproximar || {})) {
      const n = aproximar(p + ruta, A, p, { routes, cal, trips, stops, st, freq });
      if (n) T.tipo.push({ fuente: `${f.nombre} · ${n} (horario aproximado: sin datos oficiales)`, hasta: 0 });
    }
    const fin = finCalendario(cal, calD);
    T.fines.push(fin);
    const desde = alargar(cal, calD, trips, hoyNum, fin);
    if (desde) T.tipo.push({ fuente: f.nombre || f.id, hasta: fin });
    T.routes.push(...routes); T.cal.push(...cal); T.calD.push(...calD);
    for (const t of trips) T.trips.push(t);
    for (const s of stops) T.stops.push(s);
    for (const r of st) T.st.push(r);
    for (const r of shapes) T.shapes.push(r);
    for (const r of freq) T.freq.push(r);
  }
  return T;
}

// Línea que llega sin ningún viaje (la L3 de Metro en el GTFS del Consorcio de mayo de 2025): se
// crea un horario aproximado con sus andenes en orden, tiempos por distancia (~32 km/h con paradas)
// y frecuencias típicas. A = { paradas: [stop_id…], franjas: { dias: [[desde, hasta, cada_min]…] } }
// donde dias es la máscara L-D de calendar.txt («1111000»). Devuelve el nombre de la línea o null.
function aproximar(ruta, A, p, G) {
  const r = G.routes.find(x => x.route_id === ruta);
  if (!r || G.trips.some(t => t.route_id === ruta)) return null;
  const porId = new Map(G.stops.map(s => [s.stop_id, s]));
  const ids = A.paradas.map(x => p + x);
  if (ids.some(x => !porId.has(x))) return null;
  const tramo = [0];
  for (let k = 1; k < ids.length; k++) {
    const a = porId.get(ids[k - 1]), b = porId.get(ids[k]);
    const dy = (b.stop_lat - a.stop_lat) * 111320, dx = (b.stop_lon - a.stop_lon) * 111320 * Math.cos(a.stop_lat * Math.PI / 180);
    tramo.push(tramo[k - 1] + Math.round(Math.hypot(dx, dy) * 1.15 / 8.9) + 25);
  }
  const hora = s => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  const seg = t => { const [h, m] = t.split(':').map(Number); return h * 3600 + m * 60; };
  for (const [dias, franjas] of Object.entries(A.franjas)) {
    const c = G.cal.find(x => DN.map(d => x[d]).join('') === dias);
    if (!c) continue;
    for (const sentido of [0, 1]) {
      const orden = sentido ? [...ids].reverse() : ids;
      const tiempos = sentido ? tramo.map(x => tramo[tramo.length - 1] - x).reverse() : tramo;
      const id = `${ruta}~aprox~${dias}~${sentido}`;
      G.trips.push({ route_id: ruta, service_id: c.service_id, trip_id: id, trip_headsign: porId.get(orden[orden.length - 1]).stop_name, direction_id: String(sentido), shape_id: '' });
      orden.forEach((s, k) => G.st.push({ trip_id: id, stop_id: s, stop_sequence: String(k), arrival_time: hora(tiempos[k]), departure_time: hora(tiempos[k]) }));
      for (const [a, b, cada] of franjas) G.freq.push({ trip_id: id, start_time: hora(seg(a)), end_time: hora(seg(b)), headway_secs: String(cada * 60) });
    }
  }
  return r.route_short_name;
}

// Paradas sin hora (los autobuses de TMB solo la dan en algunas, «timepoints»): se reparte el tiempo
// entre las dos horas conocidas según la distancia entre paradas. Cambia las filas en su sitio.
function interpolar(st, porStop) {
  if (st.every(r => r.departure_time || r.arrival_time)) return;
  const d = [0];
  for (let k = 1; k < st.length; k++) {
    const a = porStop.get(st[k - 1].stop_id), b = porStop.get(st[k].stop_id);
    const dy = a && b ? (b.stop_lat - a.stop_lat) * 111320 : 0, dx = a && b ? (b.stop_lon - a.stop_lon) * 111320 * Math.cos(a.stop_lat * Math.PI / 180) : 0;
    d.push(d[k - 1] + (Math.hypot(dx, dy) || 1));
  }
  const hora = s => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(Math.round(s % 60)).padStart(2, '0')}`;
  let i = 0;
  while (i < st.length) {
    if (st[i].departure_time || st[i].arrival_time) { i++; continue; }
    const a = i - 1; let b = i; while (b < st.length && !(st[b].departure_time || st[b].arrival_time)) b++;
    if (a < 0 || b >= st.length) return;                // sin hora al principio o al final: no se puede
    const ta = segs(st[a].departure_time || st[a].arrival_time), tb = segs(st[b].arrival_time || st[b].departure_time);
    for (let k = i; k < b; k++) st[k].arrival_time = st[k].departure_time = hora(Math.round(ta + (tb - ta) * (d[k] - d[a]) / (d[b] - d[a])));
    i = b;
  }
}

// leer(nombre) → texto del fichero del GTFS (o null si no está); o { idFuente: leer } con varias
export function construir(red, leer, hoyNum = fNum(new Date())) {
  const J = juntar(red, leer, hoyNum);
  const routes = J.routes, stopsR = J.stops, tripsR = J.trips, stR = J.st, shapesR = J.shapes, cal = J.cal, calD = J.calD;

  // Paradas (solo las que se usan como parada, no accesos ni estaciones padre sin horarios)
  const usadas = new Set(stR.map(r => r.stop_id));
  const stops = stopsR.filter(s => usadas.has(s.stop_id));
  const stopIdx = new Map(stops.map((s, i) => [s.stop_id, i]));

  // Líneas por nombre corto (el prefijo, L1, L2…, ya va puesto al juntar las fuentes)
  const rutaShort = new Map(), rutaLong = new Map(), rutaColor = new Map();
  for (const r of routes) {
    const sh = r.route_short_name;
    rutaShort.set(r.route_id, sh);
    if (!rutaLong.has(sh)) rutaLong.set(sh, r.route_long_name.replace(/^\d+ - |^[A-Z]\d+ - /, ''));
    if (/^[0-9A-Fa-f]{6}$/.test(r.route_color || '') && !rutaColor.has(sh)) rutaColor.set(sh, '#' + r.route_color.toUpperCase());
  }
  // Orden: el de red.orden por prefijo (L1… R ML1… C1…) y, dentro, el natural
  const grupo = s => { const o = red.orden || []; const k = o.findIndex(p => new RegExp('^' + p + '\\d*[A-Za-z]?\\d*[A-Za-z]?$').test(s)); return k < 0 ? o.length : k; };
  const shorts = [...new Set(routes.map(r => r.route_short_name))].sort((a, b) => grupo(a) - grupo(b) || ordenNatural(a, b));
  let colores = shorts.map(s => rutaColor.get(s) || null);
  if (colores.some(c => !c) || new Set(colores).size < 0.5 * shorts.length)
    colores = shorts.map((_, i) => hcl2hex(((i + 1) * 137.508) % 360, 65, 42));
  const nombres = shorts.map(s => rutaLong.get(s) || '');
  if (red.porCabeceras) {          // metro: se nombra por sus cabeceras más frecuentes
    const cuenta = new Map();
    for (const t of tripsR) {
      const sh = rutaShort.get(t.route_id); if (!sh || !t.trip_headsign) continue;
      const m = cuenta.get(sh) || new Map(); m.set(t.trip_headsign, (m.get(t.trip_headsign) || 0) + 1); cuenta.set(sh, m);
    }
    shorts.forEach((s, i) => { const m = cuenta.get(s); if (m) nombres[i] = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]).join(' / '); });
  }
  const lineIdx = new Map(shorts.map((s, i) => [s, i]));

  // Servicios
  const svcIds = [...new Set([...cal.map(c => c.service_id), ...calD.map(c => c.service_id), ...tripsR.map(t => t.service_id)])];
  const svcIdx = new Map(svcIds.map((s, i) => [s, i]));
  const dias = new Array(svcIds.length).fill(0), ini = new Array(svcIds.length).fill(0), fin = new Array(svcIds.length).fill(0);
  for (const c of cal) {
    const i = svcIdx.get(c.service_id);
    dias[i] = DN.reduce((m, d, k) => m | (Number(c[d]) === 1 ? 1 << k : 0), 0);
    ini[i] = Number(c.start_date) || 0; fin[i] = Number(c.end_date) || 0;
  }
  const exc = calD.map(c => [svcIdx.get(c.service_id), Number(c.date), Number(c.exception_type)]);
  // Fin real de los datos (sin contar la semana tipo añadida): el más lejano de las fuentes
  const finDatos = Math.max(0, ...J.fines);

  // Formas
  const shapePts = new Map();
  for (const s of shapesR) {
    const a = shapePts.get(s.shape_id) || []; a.push([Number(s.shape_pt_sequence), Number(s.shape_pt_lat), Number(s.shape_pt_lon)]); shapePts.set(s.shape_id, a);
  }
  const shapeIds = [...shapePts.keys()], shapeIdx = new Map(shapeIds.map((s, i) => [s, i]));
  const shapes = shapeIds.map(id => codificar(shapePts.get(id).sort((a, b) => a[0] - b[0]).map(p => [p[1], p[2]])));

  // Horarios por viaje
  const porViaje = new Map();
  for (const r of stR) { const a = porViaje.get(r.trip_id) || []; a.push(r); porViaje.set(r.trip_id, a); }
  const franjas = new Map();
  for (const f of J.freq) { const a = franjas.get(f.trip_id) || []; a.push(f); franjas.set(f.trip_id, a); }
  const vistas = new Set();                         // franjas ya convertidas (EMT las repite por autobús)
  const heads = [], headIdx = new Map(), pats = [], patIdx = new Map(), profs = [], profIdx = new Map();
  const T = { line: [], svc: [], head: [], pat: [], t0: [], prof: [], rt: [] };
  // Número de tren para el tiempo real (Cercanías: «1043J19799C1» → 19799; Renfe usa el mismo id)
  // FGC: el trip_id entero es la clave de su tiempo real → huella numérica (huellaViaje)
  const numRt = t => { const m = (red.fuentes || []).find(f => f.tiempoReal && t.trip_id.startsWith(f.id + ':'));
    if (!m) return 0; const id = (t._st || t.trip_id).slice(m.id.length + 1);
    if (m.tiempoReal === 'fgc') return huellaViaje(id);
    const x = id.slice(5).match(/^(\d+)/); return x ? +x[1] : 0; };
  const porStop = new Map(stopsR.map(s => [s.stop_id, s]));
  const filas = [];
  for (const t of tripsR) {
    const base = t._st || t.trip_id;
    const st = porViaje.get(base); if (!st || st.length < 2) continue;
    if (!st.ordenado) { st.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence)); st.ordenado = true; interpolar(st, porStop); }
    const dep = st.map(r => segs(r.departure_time || r.arrival_time)), arr = st.map((r, k) => { const v = segs(r.arrival_time); return isNaN(v) ? dep[k] : v; });
    if (dep.some(isNaN)) continue;
    const t0 = dep[0];
    const sIdx = st.map(r => stopIdx.get(r.stop_id));
    const sh = shapeIdx.has(t.shape_id) ? shapeIdx.get(t.shape_id) : -1;
    const pk = sIdx.join(',') + '|' + sh;
    if (!patIdx.has(pk)) { patIdx.set(pk, pats.length); pats.push({ s: sIdx, sh }); }
    const prof = []; for (let k = 0; k < st.length; k++) prof.push(arr[k] - t0, dep[k] - t0);
    const fk = prof.join(',');
    if (!profIdx.has(fk)) { profIdx.set(fk, profs.length); profs.push(prof); }
    const h = bonito(t.trip_headsign) || stops[sIdx[sIdx.length - 1]]?.stop_name || '';
    if (!headIdx.has(h)) { headIdx.set(h, heads.length); heads.push(h); }
    const fila = [lineIdx.get(rutaShort.get(t.route_id)), svcIdx.get(t.service_id), headIdx.get(h), patIdx.get(pk), t0, profIdx.get(fk), numRt(t)];
    const fr = franjas.get(base);
    if (!fr) { filas.push(fila); continue; }
    // Por frecuencias: una salida cada headway_secs desde start_time hasta end_time
    for (const f of fr) {
      const a = segs(f.start_time), b = segs(f.end_time), cada = Number(f.headway_secs);
      if (isNaN(a) || isNaN(b) || !(cada > 0)) continue;
      const clave = [t.route_id, t.service_id, pk, a, b, cada].join('|');
      if (vistas.has(clave)) continue;
      vistas.add(clave);
      for (let s = a; s < b; s += cada) { const x = fila.slice(); x[4] = s; filas.push(x); }
    }
  }
  filas.sort((a, b) => a[3] - b[3] || a[4] - b[4]);         // por patrón y hora: búsquedas rápidas
  for (const f of filas) { T.line.push(f[0]); T.svc.push(f[1]); T.head.push(f[2]); T.pat.push(f[3]); T.t0.push(f[4]); T.prof.push(f[5]); T.rt.push(f[6] || 0); }
  if (!T.rt.some(Boolean)) delete T.rt;                    // redes sin tiempo real (EMT): nada que guardar

  const out = {
    id: red.id, nombre: red.nombre, unidad: red.unidad, unidades: red.unidades, parada: red.parada, paradas: red.paradas,
    acento: red.acento, maxAndar: red.maxAndar, fin: finDatos, generado: new Date().toISOString().slice(0, 10),
    tipo: J.tipo,                  // fuentes alargadas con su semana tipo: [{ fuente, hasta }]
    stops: {
      id: stops.map(s => s.stop_id), code: stops.map(s => s.stop_code || ''), name: stops.map(s => s.stop_name),
      lat: stops.map(s => Math.round(Number(s.stop_lat) * 1e6)), lon: stops.map(s => Math.round(Number(s.stop_lon) * 1e6)),
    },
    lines: shorts.map((s, i) => ({ s, n: nombres[i], c: colores[i], f: lum(colores[i]) > 0.6 ? '#000000' : '#FFFFFF' })),
    svc: { dias, ini, fin }, exc, shapes, heads, pats, profs, trips: T,
    // Pasillos entre andenes con su tiempo mínimo (transfers.txt): [parada, parada, segundos, …]
    cambios: J.cambios.flatMap(([a, b, s]) => stopIdx.has(a) && stopIdx.has(b) ? [stopIdx.get(a), stopIdx.get(b), s] : []),
  };
  return out;
}

// A veces el GTFS nuevo trae una línea sin ningún viaje (en noviembre de 2026 EMT publicó la C3 y la
// 64 vacías). Si los horarios anteriores de esa línea siguen vigentes, se copian al nuevo para que
// no desaparezca. Trabaja sobre el formato compacto (sin enriquecer). Devuelve los nombres copiados.
export function completarLineas(nuevo, viejo, hoyNum) {
  const cuenta = a => { const c = new Map(); for (const l of a.trips.line) c.set(l, (c.get(l) || 0) + 1); return c; };
  const cN = cuenta(nuevo), cV = cuenta(viejo);
  const lnN = new Map(nuevo.lines.map((l, i) => [l.s, i]));
  const vigente = new Set();                      // servicios viejos que aún circulan algún día
  viejo.svc.fin.forEach((f, i) => { if (f >= hoyNum && viejo.svc.dias[i]) vigente.add(i); });
  for (const [s, d, t] of viejo.exc) if (t === 1 && d >= hoyNum) vigente.add(s);
  // Líneas vacías (o que ya no están) en el nuevo, con viajes vigentes en el viejo
  const copiar = new Map();                       // línea vieja → línea nueva
  viejo.lines.forEach((l, i) => {
    if (!cV.get(i)) return;
    const j = lnN.get(l.s);
    if (j != null && cN.get(j)) return;
    let hay = false;
    for (let t = 0; t < viejo.trips.line.length && !hay; t++) hay = viejo.trips.line[t] === i && vigente.has(viejo.trips.svc[t]);
    if (!hay) return;
    if (j == null) { lnN.set(l.s, nuevo.lines.length); nuevo.lines.push({ ...l }); }
    copiar.set(i, lnN.get(l.s));
  });
  if (!copiar.size) return [];
  const mStop = new Map(), mSvc = new Map(), mSh = new Map(), mPat = new Map(), mHead = new Map(), mProf = new Map();
  const SN = nuevo.stops, SV = viejo.stops, idN = new Map(SN.id.map((x, i) => [x, i]));
  const parada = i => {
    if (!mStop.has(i)) {
      let k = idN.get(SV.id[i]);
      if (k == null) { k = SN.id.length; for (const c of ['id', 'code', 'name', 'lat', 'lon']) SN[c].push(SV[c][i]); idN.set(SV.id[i], k); }
      mStop.set(i, k);
    }
    return mStop.get(i);
  };
  const svc = i => {
    if (!mSvc.has(i)) {
      const k = nuevo.svc.dias.length;
      nuevo.svc.dias.push(viejo.svc.dias[i]); nuevo.svc.ini.push(viejo.svc.ini[i]); nuevo.svc.fin.push(viejo.svc.fin[i]);
      for (const [s, d, t] of viejo.exc) if (s === i) nuevo.exc.push([k, d, t]);
      mSvc.set(i, k);
    }
    return mSvc.get(i);
  };
  const forma = i => { if (i < 0) return -1; if (!mSh.has(i)) { mSh.set(i, nuevo.shapes.length); nuevo.shapes.push(viejo.shapes[i]); } return mSh.get(i); };
  const patron = i => { if (!mPat.has(i)) { const P = viejo.pats[i]; mPat.set(i, nuevo.pats.length); nuevo.pats.push({ s: P.s.map(parada), sh: forma(P.sh) }); } return mPat.get(i); };
  const headIdx = new Map(nuevo.heads.map((h, i) => [h, i]));
  const cab = i => {
    if (!mHead.has(i)) { const h = viejo.heads[i]; if (!headIdx.has(h)) { headIdx.set(h, nuevo.heads.length); nuevo.heads.push(h); } mHead.set(i, headIdx.get(h)); }
    return mHead.get(i);
  };
  const perfil = i => { if (!mProf.has(i)) { mProf.set(i, nuevo.profs.length); nuevo.profs.push(viejo.profs[i]); } return mProf.get(i); };
  const T = nuevo.trips, V = viejo.trips, filas = [];
  for (let t = 0; t < T.t0.length; t++) filas.push([T.line[t], T.svc[t], T.head[t], T.pat[t], T.t0[t], T.prof[t], T.rt ? T.rt[t] : 0]);
  for (let t = 0; t < V.t0.length; t++) {
    if (!copiar.has(V.line[t]) || !vigente.has(V.svc[t])) continue;
    filas.push([copiar.get(V.line[t]), svc(V.svc[t]), cab(V.head[t]), patron(V.pat[t]), V.t0[t], perfil(V.prof[t]), V.rt ? V.rt[t] : 0]);
  }
  filas.sort((a, b) => a[3] - b[3] || a[4] - b[4]);         // por patrón y hora, como en construir()
  for (const k of ['line', 'svc', 'head', 'pat', 't0', 'prof', 'rt']) T[k] = [];
  for (const f of filas) { T.line.push(f[0]); T.svc.push(f[1]); T.head.push(f[2]); T.pat.push(f[3]); T.t0.push(f[4]); T.prof.push(f[5]); T.rt.push(f[6] || 0); }
  const nombres = [...copiar.keys()].map(i => viejo.lines[i].s);
  nuevo.conservadas = [...new Set([...(nuevo.conservadas || []), ...nombres])];
  return nombres;
}
