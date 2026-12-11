// Horarios preparados fuera del móvil. Descarga los últimos GTFS de Barcelona (TMB, AMB, FGC, TRAM y
// Rodalies de Renfe), los convierte
// al formato de la app, conserva las líneas que lleguen vacías (con los horarios anteriores mientras
// valgan), los revisa y deja en la carpeta de salida:
//   horarios.json            índice: hasta qué fecha llega cada red, su versión y los avisos de la revisión
//   emt.json.gz, metro.json.gz   los horarios comprimidos (~1 MB cada uno en vez de ~100 MB de GTFS)
//   avisos.md                lo raro que se ha visto (si hay algo), para abrir una incidencia
// Lo ejecuta cada día GitHub Actions (.github/workflows/horarios.yml); también a mano:
//   node servidor-horarios/horarios.mjs --salida salida --anterior <carpeta o URL de los publicados>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { unzipSync, gzipSync, gunzipSync, strFromU8, strToU8 } from 'fflate';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
// El conversor es el mismo de la app: junto a este fichero (repo de horarios) o en ../src (proyecto)
const { REDES_GTFS, construir, completarLineas } = await import(fs.existsSync(path.join(AQUI, 'gtfs.js')) ? './gtfs.js' : '../src/gtfs.js');

const arg = n => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = path.resolve(arg('salida') || 'salida');
const ANTERIOR = arg('anterior');                     // carpeta o URL (con / al final) de lo ya publicado
const hoyD = new Date(), HOY = hoyD.getFullYear() * 10000 + (hoyD.getMonth() + 1) * 100 + hoyD.getDate();
const fechaTxt = f => `${String(f % 100).padStart(2, '0')}/${String(Math.floor(f / 100) % 100).padStart(2, '0')}/${Math.floor(f / 10000)}`;
const dentroDe = d => { const x = new Date(); x.setDate(x.getDate() + d); return x.getFullYear() * 10000 + (x.getMonth() + 1) * 100 + x.getDate(); };

async function leerAnterior(nombre) {
  if (!ANTERIOR) return null;
  try {
    if (/^https?:/.test(ANTERIOR)) {
      const r = await fetch(ANTERIOR + nombre);
      if (!r.ok) return null;
      return new Uint8Array(await r.arrayBuffer());
    }
    const p = path.join(ANTERIOR, nombre);
    return fs.existsSync(p) ? new Uint8Array(fs.readFileSync(p)) : null;
  } catch (e) { return null; }
}
async function redAnterior(id) {
  const gz = await leerAnterior(id + '.json.gz');
  if (gz) return JSON.parse(strFromU8(gunzipSync(gz)));
  const json = await leerAnterior(id + '.json');           // p. ej. public/data de la app
  return json ? JSON.parse(strFromU8(json)) : null;
}
const viajesPorLinea = N => { const c = new Map(); N.trips.line.forEach(l => c.set(N.lines[l].s, (c.get(N.lines[l].s) || 0) + 1)); return c; };

fs.mkdirSync(SALIDA, { recursive: true });
const indice = { formato: 1, generado: new Date().toISOString(), redes: {} };
let indiceAntes = null;
try { const t = await leerAnterior('horarios.json'); if (t) indiceAntes = JSON.parse(strFromU8(t)); } catch (e) {}
const avisos = [];
let cambiado = false;
const bajados = new Map();

for (const red of REDES_GTFS) {
  // Cada red puede juntar varias fuentes (Tren = Metro de TMB + FGC + TRAM + Rodalies); TMB da bus y
  // metro en el mismo fichero: se baja una vez
  const lectores = {};
  for (const fu of red.fuentes) {
    if (!bajados.has(fu.url)) {
      console.log(`· ${fu.nombre}: descargando ${fu.url}`);
      const r = await fetch(fu.url);
      if (!r.ok) throw new Error(`HTTP ${r.status} al descargar ${fu.nombre}`);
      bajados.set(fu.url, new Uint8Array(await r.arrayBuffer()));
    }
    const ficheros = unzipSync(bajados.get(fu.url), { filter: f => f.name.endsWith('.txt') });
    const porNombre = {};
    for (const [n, d] of Object.entries(ficheros)) porNombre[n.split('/').pop()] = d;
    lectores[fu.id] = f => { const d = porNombre[f]; if (!d) return null; delete porNombre[f]; return strFromU8(d); };
  }
  const datos = construir(red, lectores);
  for (const t of datos.tipo || []) console.log('  · ' + (t.hasta ? `${t.fuente}: datos hasta el ${fechaTxt(t.hasta)}; después, su semana tipo` : t.fuente));
  const previo = await redAnterior(red.id);
  const av = [];

  // Revisión: líneas vacías o desaparecidas, menos viajes de la cuenta, fechas que no cuadran
  const ahora = viajesPorLinea(datos), antes = previo ? viajesPorLinea(previo) : new Map();
  const vacias = datos.lines.map(l => l.s).filter(s => !ahora.get(s));
  const conservadas = previo ? completarLineas(datos, previo, HOY) : [];
  // (una línea que ya venía vacía, como la 997 de TMB, no es noticia: solo si antes tenía viajes o es la primera vez que se mira)
  for (const s of vacias.filter(x => !previo || antes.get(x))) av.push(`La línea ${s} llega sin ningún viaje` + (conservadas.includes(s) ? ': se conservan los horarios anteriores mientras valgan.' : ' y no hay horarios anteriores vigentes: desaparece de la app.'));
  for (const [s, n] of antes) if (n && !ahora.has(s) && !conservadas.includes(s)) av.push(`La línea ${s} ya no está en los datos nuevos (antes tenía ${n} viajes).`);
  const total = [...ahora.values()].reduce((a, b) => a + b, 0), totalAntes = [...antes.values()].reduce((a, b) => a + b, 0);
  if (totalAntes && total < 0.75 * totalAntes) av.push(`Hay muchos menos viajes que antes: ${total} frente a ${totalAntes}.`);
  for (const t of datos.tipo || []) if (t.hasta && t.hasta < dentroDe(5)) av.push(`${t.fuente}: sus datos acaban el ${fechaTxt(t.hasta)}; se usa su semana tipo.`);
  if (datos.fin < dentroDe(5)) av.push(`Los datos solo llegan hasta el ${fechaTxt(datos.fin)}: caducan pronto y no hay nuevos.`);
  if (previo && datos.fin < previo.fin) av.push(`Los datos nuevos llegan hasta el ${fechaTxt(datos.fin)}, antes que los anteriores (${fechaTxt(previo.fin)}).`);

  // Versión: huella del contenido (sin la fecha de generación), para saber si ha cambiado algo
  const { generado, ...contenido } = datos;
  const ver = crypto.createHash('sha256').update(JSON.stringify(contenido)).digest('hex').slice(0, 16);
  const anterior = indiceAntes && indiceAntes.redes && indiceAntes.redes[red.id];
  let gzName = `${red.id}.json.gz`, info;
  if (anterior && anterior.ver === ver) {
    info = { ...anterior, avisos: av };                    // sin cambios: se queda el fichero publicado
    console.log(`  sin cambios (versión ${ver})`);
  } else {
    const json = JSON.stringify(datos);
    const gz = gzipSync(strToU8(json), { level: 9 });
    fs.writeFileSync(path.join(SALIDA, gzName), gz);
    info = { fin: datos.fin, ver, sha256: crypto.createHash('sha256').update(json).digest('hex'), bytes: gz.length, gz: gzName,
             lineas: datos.lines.length, viajes: datos.trips.t0.length, generado: datos.generado, conservadas, avisos: av };
    cambiado = true;
    console.log(`  nueva versión ${ver}: hasta el ${fechaTxt(datos.fin)} · ${datos.lines.length} líneas · ${datos.trips.t0.length} viajes · ${(gz.length / 1024).toFixed(0)} KB`);
  }
  indice.redes[red.id] = info;
  av.forEach(a => { console.log('  ⚠ ' + a); avisos.push(`- **${red.nombre}**: ${a}`); });
}

fs.writeFileSync(path.join(SALIDA, 'horarios.json'), JSON.stringify(indice, null, 1));
if (avisos.length) fs.writeFileSync(path.join(SALIDA, 'avisos.md'),
  `La revisión automática de los horarios del ${fechaTxt(HOY)} ha encontrado esto:\n\n${avisos.join('\n')}\n\nLos datos vienen de TMB (copia de Mobility Database), AMB, FGC, TRAM y Renfe (Rodalies).`);
// Para GitHub Actions: si hay que subir algo y si hay avisos
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `cambiado=${cambiado}\navisos=${avisos.length > 0}\n`);
console.log(cambiado ? '✓ Hay horarios nuevos para publicar' : '✓ Sin cambios');
