// URAC · Sistema de disponibilidad
// App web de una sola página. Firebase (plan Spark, sin costo): Authentication + Firestore.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendEmailVerification, sendPasswordResetEmail, signOut
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import {
  getFirestore, doc, getDoc, collection, query, where, onSnapshot, writeBatch,
  serverTimestamp, Timestamp, updateDoc, setDoc, getDocs, orderBy
} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js';
import { firebaseConfig } from './config.js';
import { NOMBRES, CARGOS, SUGERIDO, CATEGORIAS, CATEGORIA_LIBRE, CARGOS_UNICOS, CARGOS_GERENCIA, CARGOS_PUESTO_COMANDO } from './nomina.js';
import { SAN_BERNARDO, obtenerPronostico, buscarLugares, proximas24, proximos5, iconoClima } from './clima.js';

// ---------- Constantes ----------
const TZ = 'America/Santiago';
const CORDADA_MIN = 6;
const PLAZO_SNO_H = 4;
const VENCE_PRONTO_MIN = 30;
const FASES = { monitoreo: 'MONITOREO', alerta: 'ALERTA', movilizacion: 'MOVILIZACIÓN', desmovilizacion: 'DESMOVILIZACIÓN' };
const FASES_APERTURA = FASES;
const FASES_CLIMA = ['monitoreo', 'alerta', 'movilizacion'];
const NIVELES = { local: 'Local', regional: 'Regional', sno: 'SNO' };
// Perfil en la app que asigna el Líder. "Gerencia" ya no se elige: la da el cargo.
const ROLES = { rescatista: 'Rescatista', lider: 'Líder', admin: 'Administrador' };
const H = 3600 * 1000;
const LOGOS = '<img src="logo.png" alt="Escudo URAC" class="logo"><img src="cbsb.png" alt="Escudo Cuerpo de Bomberos de San Bernardo" class="logo">';
const CAT_NOMBRE = Object.fromEntries(CATEGORIAS.map((c) => [c.id, c.nombre]));
const NOMBRES_CORDADA = ['Alfa', 'Bravo', 'Charlie', 'Delta'];
const CHECK = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12l5 5L20 6" fill="none" stroke="#3CCB6B" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const EQUIS = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="#FF8A80" stroke-width="3" stroke-linecap="round"/></svg>';

const $app = document.getElementById('app');
const configurado = !String(firebaseConfig.apiKey).startsWith('PEGAR');

// ---------- Estado ----------
const S = {
  cargando: true, user: null, email: '', perfil: null, sinNomina: false, bootstrapLibre: false,
  tab: 'estado', paso: null, filtro: 'todos',
  fichas: {},
  llamado: null, miResp: null, respuestas: {}, nomina: [], resumen: null, fotos: {},
  clima: { clave: '', datos: null, err: '', cargando: false, en: 0 }, lugares: [],
  mapas: [], mensajes: {}, cerrados: [], ultimoCerrado: null, informe: null, manual: { email: '', paso: null },
  imp: null, msgEditar: false,
  f: { email: '', clave: '', nombre: '', horaManual: '', impTexto: '', msgTexto: '', fase: 'alerta', nivel: 'local', desc: '', dDia: '', dHora: '', lugarQ: '', lugar: null,
       nEmail: '', nNombre: '', nCargo: 'Operador de Rescate', nRol: 'rescatista', nCordada: '' },
  msg: '', err: '', ocupado: false
};

let app, auth, db;
let subs = { perfil: null, miFoto: null, llamados: null, miResp: null, respuestas: null, resumen: null, nomina: null, fotos: null, mapa: null, mensajes: null, cerrados: null, fichas: null };
let llamadoId = null;

const esLider = () => S.perfil && ['lider', 'admin'].includes(S.perfil.rol);
const esGerencia = () => S.perfil && !['lider', 'admin'].includes(S.perfil.rol) && CARGOS_GERENCIA.includes(S.perfil.cargo);
// Etiqueta del perfil que se muestra (Gerencia sale del cargo).
function etiquetaPerfil(p) {
  if (!p) return '';
  if (p.rol === 'lider' || p.rol === 'admin') return ROLES[p.rol];
  return CARGOS_GERENCIA.includes(p.cargo) ? 'Gerencia' : 'Rescatista';
}
// Rol guardado: "gerencia" de versiones anteriores se trata como rescatista.
const rolSel = (r) => (r === 'lider' || r === 'admin') ? r : 'rescatista';
// Cargo de mando ya asignado a otra persona activa.
function cargoOcupado(cargo, emailPropio) {
  if (!CARGOS_UNICOS.includes(cargo)) return null;
  return S.nomina.find((n) => n.activo && n.cargo === cargo && n.email !== emailPropio) || null;
}
// El Administrador gestiona la cuenta y tiene las facultades del Líder, pero no integra la URAC:
// no responde disponibilidad ni cuenta en totales ni cordadas.
const esAdmin = () => S.perfil && S.perfil.rol === 'admin';
// Informes: el Líder y el Administrador los generan en cualquier etapa; la Gerencia ve y descarga los de incidentes cerrados.
const puedeInforme = () => esLider() || esGerencia();
const esLiderUnidad = () => esLider() && S.perfil.cargo === 'Líder de Unidad';
const puedeEliminarInforme = () => esAdmin() || esLiderUnidad();
// La Nómina la edita solo el Administrador.
const puedeEditarNomina = () => esAdmin();
// Fichas médicas: LUMED y Administrador acceden siempre (cargar, ver, descargar, eliminar).
// Quien tiene perfil Líder solo puede VER la ficha de quien esté DISPONIBLE en el incidente activo.
const esMedico = () => esAdmin() || (S.perfil && S.perfil.cargo === 'LUMED');
const integrantes = () => S.nomina.filter((n) => n.activo && n.rol !== 'admin');

// ---------- Utilidades ----------
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const aFecha = (t) => (t ? (t.toDate ? t.toDate() : new Date(t)) : null);
function hhmm(d) {
  return d.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
}
function diaClave(d) { return d.toLocaleDateString('es-CL', { timeZone: TZ }); }
function cuando(d) {
  if (!d) return '';
  const hoy = new Date();
  if (diaClave(d) === diaClave(hoy)) return hhmm(d);
  if (diaClave(d) === diaClave(new Date(hoy.getTime() + 24 * H))) return 'mañana ' + hhmm(d);
  return d.toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit', timeZone: TZ }) + ' ' + hhmm(d);
}
function dur(ms) {
  if (ms <= 0) return '0 min';
  const m = Math.round(ms / 60000);
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? `${h} h${r ? ' ' + r + ' min' : ''}` : `${r} min`;
}
function nombreCorto(n) {
  const p = String(n || '').split(' ').filter(Boolean);
  return p.length >= 3 ? `${p[0]} ${p[1]} ${p[2][0]}.` : n;
}
// El parámetro renueva la vista previa (escudo URAC) que WhatsApp guarda en caché.
function linkApp() { return location.origin + location.pathname + '?urac'; }
function abrirWhatsApp(texto) { window.open('https://wa.me/?text=' + encodeURIComponent(texto), '_blank', 'noopener'); }
function errTexto(e) {
  const c = e && e.code ? e.code : '';
  const t = {
    'auth/invalid-credential': 'Correo o contraseña incorrectos.',
    'auth/invalid-email': 'El correo no es válido.',
    'auth/email-already-in-use': 'Ese correo ya tiene cuenta. Usa "Ingresar".',
    'auth/weak-password': 'La contraseña debe tener al menos 6 caracteres.',
    'auth/too-many-requests': 'Demasiados intentos. Espera unos minutos.',
    'auth/network-request-failed': 'Sin conexión. Revisa tu señal.',
    'permission-denied': 'No tienes permiso para esta acción.',
    'unavailable': 'Sin conexión. Se guardará al recuperar señal.'
  };
  return t[c] || (e && e.message) || 'Ocurrió un error.';
}

// Clasifica una respuesta según la hora actual.
function clasificar(r, ahora = Date.now()) {
  if (!r) return 'sr';
  if (r.estado === 'no' || r.e === 'no') return 'no';
  const hasta = aFecha(r.hasta ?? r.h);
  if (!hasta) return 'si';
  const resto = hasta.getTime() - ahora;
  if (resto <= 0) return 'vencida';
  return resto <= VENCE_PRONTO_MIN * 60000 ? 'vence' : 'si';
}

// ---------- Suscripciones ----------
function cortar(nombre) { if (subs[nombre]) { subs[nombre](); subs[nombre] = null; } }
function cortarTodo() { Object.keys(subs).forEach(cortar); llamadoId = null; }

function iniciarSesion() {
  cortarTodo();
  S.perfil = null; S.sinNomina = false; S.llamado = null; S.miResp = null; S.respuestas = {}; S.nomina = []; S.resumen = null; S.fotos = {};
  let rolActual = null;
  subs.miFoto = onSnapshot(doc(db, 'fotos', S.email), (s) => {
    if (s.exists()) S.fotos[S.email] = s.data().img; else delete S.fotos[S.email];
    render();
  }, () => {});
  subs.perfil = onSnapshot(doc(db, 'nomina', S.email), async (snap) => {
    S.cargando = false;
    if (!snap.exists()) {
      S.perfil = null; S.sinNomina = true;
      ['llamados', 'miResp', 'respuestas', 'resumen', 'nomina', 'fotos', 'mapa', 'mensajes', 'cerrados', 'fichas'].forEach(cortar); llamadoId = null;
      try { S.bootstrapLibre = !(await getDoc(doc(db, 'config', 'inicial'))).exists(); } catch (e) { S.bootstrapLibre = false; }
      return render();
    }
    S.sinNomina = false;
    S.perfil = snap.data();
    if (!S.perfil.activo) {
      ['llamados', 'miResp', 'respuestas', 'resumen', 'nomina', 'fotos', 'mapa', 'mensajes', 'cerrados', 'fichas'].forEach(cortar); llamadoId = null;
      return render();
    }
    if (rolActual !== S.perfil.rol + '|' + S.perfil.cargo || !subs.llamados) {
      rolActual = S.perfil.rol + '|' + S.perfil.cargo;
      ['llamados', 'miResp', 'respuestas', 'resumen', 'nomina', 'fotos', 'mapa', 'mensajes', 'cerrados', 'fichas'].forEach(cortar); llamadoId = null;
      escucharLlamados();
      if (esLider()) escucharFotos();
      if (puedeInforme()) { escucharNomina(); escucharCerrados(); }
      else if (esMedico()) escucharNomina();
      if (esMedico() || esLider()) escucharFichas();
      if (!tabsDisponibles().some((t) => t.id === S.tab)) S.tab = tabsDisponibles()[0].id;
    }
    render();
  }, (e) => { S.err = errTexto(e); S.cargando = false; render(); });
}

function escucharLlamados() {
  const q = query(collection(db, 'llamados'), where('abierto', '==', true));
  subs.llamados = onSnapshot(q, (qs) => {
    let ultimo = null;
    qs.forEach((d) => {
      const data = { id: d.id, ...d.data() };
      if (!ultimo || (aFecha(data.creadoEn)?.getTime() || 0) > (aFecha(ultimo.creadoEn)?.getTime() || 0)) ultimo = data;
    });
    S.llamado = ultimo;
    const nuevoId = ultimo ? ultimo.id : null;
    sincronizarPuntero(nuevoId);
    if (nuevoId !== llamadoId) {
      llamadoId = nuevoId;
      cortar('miResp'); cortar('respuestas'); cortar('resumen'); cortar('mapa'); cortar('mensajes');
      S.miResp = null; S.respuestas = {}; S.resumen = null; S.mapas = []; S.mensajes = {}; S.paso = null; S.msgEditar = false; S.f.msgTexto = '';
      if (llamadoId) {
        subs.mensajes = onSnapshot(collection(db, 'llamados', llamadoId, 'mensajes'),
          (qs4) => { const m = {}; qs4.forEach((d) => { m[d.id] = d.data(); }); S.mensajes = m; render(); }, () => {});
        subs.mapa = onSnapshot(collection(db, 'llamados', llamadoId, 'adjuntos'),
          (qs3) => { S.mapas = ordenarImagenes(qs3); render(); }, () => {});
        subs.miResp = onSnapshot(doc(db, 'llamados', llamadoId, 'respuestas', S.email),
          (s) => { S.miResp = s.exists() ? s.data() : null; render(); }, () => {});
        if (esLider()) {
          subs.respuestas = onSnapshot(collection(db, 'llamados', llamadoId, 'respuestas'), (qs2) => {
            const m = {}; qs2.forEach((d) => { m[d.id] = d.data(); }); S.respuestas = m; render();
          }, () => {});
        }
        if (esGerencia() || esLider()) {
          subs.resumen = onSnapshot(doc(db, 'llamados', llamadoId, 'resumen', 'actual'),
            (s) => { S.resumen = s.exists() ? s.data() : null; render(); }, () => {});
        }
      }
    }
    render();
  }, (e) => { S.err = errTexto(e); render(); });
}

function escucharNomina() {
  subs.nomina = onSnapshot(collection(db, 'nomina'), (qs) => {
    const l = []; qs.forEach((d) => l.push({ email: d.id, ...d.data() }));
    l.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    S.nomina = l; render();
  }, () => {});
}

// config/activo apunta al incidente abierto: las reglas lo usan para saber quién está disponible.
let punteroSync;
function sincronizarPuntero(id) {
  if (!esLider() || punteroSync === id) return;
  punteroSync = id;
  setDoc(doc(db, 'config', 'activo'), { id: id || null, en: serverTimestamp() }).catch(() => { punteroSync = undefined; });
}

function escucharFichas() {
  subs.fichas = onSnapshot(collection(db, 'fichasMeta'), (qs) => {
    const m = {}; qs.forEach((d) => { m[d.id] = d.data(); });
    S.fichas = m; render();
  }, () => {});
}

function escucharCerrados() {
  subs.cerrados = onSnapshot(query(collection(db, 'llamados'), where('abierto', '==', false)), (qs) => {
    const l = []; qs.forEach((d) => l.push({ id: d.id, ...d.data() }));
    l.sort((a, b) => (aFecha(b.cerradoEn)?.getTime() || 0) - (aFecha(a.cerradoEn)?.getTime() || 0));
    S.cerrados = l.slice(0, 15); render();
  }, () => {});
}

function escucharFotos() {
  subs.fotos = onSnapshot(collection(db, 'fotos'), (qs) => {
    const m = {}; qs.forEach((d) => { m[d.id] = d.data().img; });
    S.fotos = m; render();
  }, () => {});
}

// ---------- Clima ----------
function lugarClima() {
  const l = S.llamado;
  return (l && l.lugar && typeof l.lugar.lat === 'number') ? l.lugar : SAN_BERNARDO;
}
function asegurarClima() {
  const lugar = lugarClima();
  const clave = `${lugar.lat},${lugar.lon}`;
  const c = S.clima;
  if (c.cargando) return;
  if (c.clave === clave && (c.datos || c.err) && Date.now() - c.en < 30 * 60000) return;
  S.clima = { clave, datos: c.clave === clave ? c.datos : null, err: '', cargando: true, en: c.en };
  obtenerPronostico(lugar)
    .then((d) => { S.clima = { clave, datos: d, err: '', cargando: false, en: Date.now() }; })
    .catch(() => { S.clima = { clave, datos: null, err: 'No se pudo cargar el pronóstico. Revisa tu conexión.', cargando: false, en: Date.now() }; })
    .finally(render);
}

// ---------- Cordadas ----------
// Se arman solas, de 6 integrantes, en el orden en que se ponen disponibles.
// Si hay integrantes con perfil de cordada, se procura que cada cordada lleve uno de cada perfil;
// los cupos restantes se completan con los siguientes disponibles. La última puede quedar incompleta.
const TAM_CORDADA = 6;
const esPC = (cargo) => CARGOS_PUESTO_COMANDO.includes(cargo);
function armarCordadas(disponibles) {
  // Solo rescatistas: el Puesto de Comando no integra cordadas.
  const pool = disponibles.filter((x) => !esPC(x.cargo)).map((x, i) => ({ ...x, orden: i }));
  const cordadas = [];
  while (pool.length && cordadas.length < NOMBRES_CORDADA.length) {
    const miembros = [];
    CATEGORIAS.forEach((c) => {
      if (miembros.length >= TAM_CORDADA) return;
      const i = pool.findIndex((x) => x.cat === c.id);
      if (i >= 0) miembros.push(pool.splice(i, 1)[0]);
    });
    while (miembros.length < TAM_CORDADA && pool.length) miembros.push(pool.shift());
    miembros.sort((x, y) => x.orden - y.orden);
    cordadas.push({ nombre: NOMBRES_CORDADA[cordadas.length], miembros, completa: miembros.length === TAM_CORDADA });
  }
  return { cordadas, reserva: pool };
}

// ---------- Acciones ----------
async function accion(fn) {
  if (S.ocupado) return;
  S.ocupado = true; S.err = ''; S.msg = ''; render();
  try { await fn(); } catch (e) { S.err = errTexto(e); }
  S.ocupado = false; render();
}

// Registra un movimiento en la bitácora del llamado (base del informe).
function evento(b, id, tipo, fase, detalle) {
  b.set(doc(collection(db, 'llamados', id, 'eventos')), {
    tipo, fase, detalle: String(detalle || '').slice(0, 500), por: S.email, nombre: S.perfil.nombre, en: serverTimestamp()
  });
}

// Clave del integrante en el resumen de Gerencia (derivada del correo, sin símbolos).
const claveResumen = (email) => String(email).toLowerCase().replace(/[^a-z0-9]/g, '_');

// Guarda la disponibilidad. Sin "para", la del propio usuario; con "para" (ficha de la nómina),
// es un ingreso manual del Líder o Administrador en nombre de ese integrante.
async function guardarRespuesta({ estado, hasta = null, para = null }) {
  const id = S.llamado.id;
  const quien = para || { email: S.email, nombre: S.perfil.nombre, cordada: S.perfil.cordada, cargo: S.perfil.cargo };
  const b = writeBatch(db);
  const hastaTs = hasta ? Timestamp.fromDate(hasta) : null;
  const texto = estado === 'no' ? 'NO DISPONIBLE' : 'DISPONIBLE ' + (hasta ? `hasta las ${hhmm(hasta)} del ${hasta.toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ })}` : 'hasta nuevo aviso');
  b.set(doc(db, 'llamados', id, 'respuestas', quien.email), { estado, hasta: hastaTs, eta: null, en: serverTimestamp() });
  b.update(doc(db, 'llamados', id, 'resumen', 'actual'), { ['r.' + claveResumen(quien.email)]: { e: estado, h: hastaTs, t: null, c: quien.cordada || null, n: quien.nombre, g: quien.cargo || '' } });
  if (para) evento(b, id, 'manual', S.llamado.fase, `${quien.nombre}: ${texto}`);
  else evento(b, id, 'respuesta', S.llamado.fase, texto);
  await b.commit();
  S.paso = null;
  if (para) { S.msg = `Disponibilidad de ${nombreCorto(quien.nombre)} registrada: ${texto}.`; S.manual = { email: '', paso: null }; }
}

function fichaManual() {
  const n = integrantes().find((x) => x.email === S.manual.email);
  if (!n) throw new Error('Elige un integrante.');
  return { email: n.email, nombre: n.nombre, cordada: n.cordada || null, cargo: n.cargo || '' };
}

// Hora exacta elegida en un campo "HH:MM" (si ya pasó hoy, es mañana).
function horaDesde(valor) {
  if (!valor) throw new Error('Elige una hora.');
  const [hh, mm] = valor.split(':').map(Number);
  const d = new Date(); d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= Date.now()) d.setTime(d.getTime() + 24 * H);
  return d;
}

function mensajeLlamado(l, cambioFase = false) {
  const t = cambioFase ? new Date() : (aFecha(l.creadoEn) || new Date());
  const pie = cambioFase
    ? `Si ya reportaste tu disponibilidad, se mantiene. Si no lo has hecho o cambió, actualízala aquí: ${linkApp()}`
    : `Reporta tu disponibilidad aquí: ${linkApp()}`;
  return `URAC · FASE DE ${FASES[l.fase]} (${NIVELES[l.nivel]}) · ${hhmm(t)}\n${l.descripcion}\n${pie}`;
}

async function abrirLlamado() {
  const desc = S.f.desc.trim();
  if (!desc) { S.err = 'Escribe una descripción breve.'; return; }
  const ahora = new Date();
  // Solo puede haber un llamado activo a la vez.
  if (S.llamado) throw new Error('Ya hay un incidente activo. Ciérralo antes de abrir otro.');
  const total = integrantes().length;
  const b = writeBatch(db);
  const ref = doc(collection(db, 'llamados'));
  const plazo = (S.f.nivel === 'sno' && S.f.fase === 'alerta') ? Timestamp.fromDate(new Date(ahora.getTime() + PLAZO_SNO_H * H)) : null;
  const lugar = S.f.lugar || SAN_BERNARDO;
  const datos = { abierto: true, fase: S.f.fase, nivel: S.f.nivel, descripcion: desc, total,
    lugar: { nombre: lugar.nombre, lat: lugar.lat, lon: lugar.lon },
    plazoSNO: plazo, creadoEn: serverTimestamp(), creadoPor: S.email };
  b.set(ref, datos);
  b.set(doc(db, 'llamados', ref.id, 'resumen', 'actual'), { r: {} });
  b.set(doc(db, 'config', 'activo'), { id: ref.id, en: serverTimestamp() });
  evento(b, ref.id, 'apertura', S.f.fase, `Nivel ${NIVELES[S.f.nivel]} · ${lugar.nombre} · ${desc}`);
  await b.commit();
  S.f.desc = ''; S.f.lugar = null; S.f.lugarQ = ''; S.lugares = []; S.tab = 'tablero';
  abrirWhatsApp(mensajeLlamado({ ...datos, creadoEn: ahora }));
}

async function cambiarFase(fase) {
  const l = S.llamado;
  if (!l || l.fase === fase) return;
  if (!confirm(`¿Pasar el incidente a FASE DE ${FASES[fase]}?`)) return;
  const cambios = { fase, faseEn: serverTimestamp() };
  if (fase === 'alerta' && l.nivel === 'sno' && !l.plazoSNO) cambios.plazoSNO = Timestamp.fromDate(new Date(Date.now() + PLAZO_SNO_H * H));
  const b = writeBatch(db);
  b.update(doc(db, 'llamados', l.id), cambios);
  evento(b, l.id, 'fase', fase, `De ${FASES[l.fase]} a ${FASES[fase]}`);
  await b.commit();
}

async function cerrarLlamado() {
  if (!confirm('¿Cerrar el incidente? Los integrantes dejarán de verlo.')) return;
  const l = S.llamado;
  const b = writeBatch(db);
  b.update(doc(db, 'llamados', l.id), { abierto: false, cerradoEn: serverTimestamp(), cerradoPor: S.email });
  evento(b, l.id, 'cierre', l.fase, 'Incidente cerrado');
  b.set(doc(db, 'config', 'activo'), { id: null, en: serverTimestamp() });
  await b.commit();
  S.ultimoCerrado = l.id; S.tab = 'tablero';
  S.msg = 'Incidente cerrado. Ya puedes generar el informe.';
}

// Imágenes del lugar en el orden en que se cargaron (la recién subida aún no trae hora del servidor: va al final).
const MAX_IMAGENES = 8;
function ordenarImagenes(qs) {
  const l = []; qs.forEach((d) => l.push({ id: d.id, ...d.data() }));
  return l.sort((a, b) => (aFecha(a.en)?.getTime() || Infinity) - (aFecha(b.en)?.getTime() || Infinity) || 0);
}
async function eliminarImagen(id) {
  if (!esLider() || !S.llamado || !confirm('¿Eliminar esta imagen del lugar?')) return;
  const b = writeBatch(db);
  b.delete(doc(db, 'llamados', S.llamado.id, 'adjuntos', id));
  evento(b, S.llamado.id, 'mapa', S.llamado.fase, 'Imagen del lugar eliminada');
  await b.commit();
}
// Imagen georreferencial del lugar (captura de mapa, croquis, etc.). Se reduce para caber en la base de datos.
async function subirMapa(archivo) {
  if (!archivo || !S.llamado) return;
  if (S.mapas.length >= MAX_IMAGENES) throw new Error(`Se pueden cargar hasta ${MAX_IMAGENES} imágenes. Elimina una para agregar otra.`);
  if (!archivo.type.startsWith('image/')) throw new Error('El archivo debe ser una imagen.');
  const bmp = await createImageBitmap(archivo);
  let escala = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
  let url = '';
  for (let intento = 0; intento < 6; intento++) {
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * escala); c.height = Math.round(bmp.height * escala);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    url = c.toDataURL('image/jpeg', 0.72);
    if (url.length < 850000) break;
    escala *= 0.8;
  }
  if (url.length >= 850000) throw new Error('La imagen es demasiado grande. Prueba con una captura más pequeña.');
  const l = S.llamado;
  const b = writeBatch(db);
  b.set(doc(collection(db, 'llamados', l.id, 'adjuntos')), { img: url, por: S.email, nombre: S.perfil.nombre, en: serverTimestamp() });
  evento(b, l.id, 'mapa', l.fase, 'Imagen georreferencial del lugar cargada');
  await b.commit();
}

// Elimina un llamado cerrado y todo su contenido (informe, bitácora, respuestas e imagen). No se puede deshacer.
async function eliminarInforme(id) {
  if (!puedeEliminarInforme()) return;
  const c = S.cerrados.find((x) => x.id === id);
  if (!c) return;
  const a = aFecha(c.creadoEn);
  if (!confirm(`¿Eliminar el informe del incidente del ${a ? cuando(a) : ''}?\n\nSe borrará también su bitácora, respuestas e imagen. No se puede deshacer.`)) return;
  const refs = [];
  for (const sub of ['eventos', 'respuestas', 'resumen', 'adjuntos', 'mensajes']) {
    const qs = await getDocs(collection(db, 'llamados', id, sub));
    qs.forEach((d) => refs.push(d.ref));
  }
  for (let i = 0; i < refs.length; i += 400) {
    const b = writeBatch(db);
    refs.slice(i, i + 400).forEach((r) => b.delete(r));
    await b.commit();
  }
  const b = writeBatch(db);
  b.delete(doc(db, 'llamados', id));
  await b.commit();
  if (S.ultimoCerrado === id) S.ultimoCerrado = null;
  S.msg = 'Informe eliminado.';
}

async function cargarInforme(id) {
  if (S.tab !== 'informe') S.tabPrevio = S.tab;
  S.informe = { cargando: true };
  S.tab = 'informe'; render();
  const ref = doc(db, 'llamados', id);
  const [ls, evs, rs, ms] = await Promise.all([
    getDoc(ref), getDocs(query(collection(db, 'llamados', id, 'eventos'), orderBy('en'))),
    getDocs(collection(db, 'llamados', id, 'respuestas')), getDocs(collection(db, 'llamados', id, 'adjuntos'))
  ]);
  const respuestas = {}; rs.forEach((d) => { respuestas[d.id] = d.data(); });
  const eventos = []; evs.forEach((d) => eventos.push(d.data()));
  S.informe = { cargando: false, l: { id, ...ls.data() }, eventos, respuestas, mapas: ordenarImagenes(ms), generado: new Date() };
}

// ---------- Importar nómina (pegar lista: Nombres;Apellidos;Correo, una persona por línea) ----------
function tituloNombre(t) {
  return String(t || '').trim().replace(/\s+/g, ' ').toLowerCase().split(' ')
    .map((w) => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ');
}
function claveNombre(n) {
  const t = String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/\s+/).filter(Boolean);
  return t.length >= 3 ? `${t[0]} ${t.slice(-2).join(' ')}` : t.join(' ');
}
const sinTildes = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
// Lee una fila: Nombres, Apellidos, Correo y, si vienen, Función, Perfil en la app y Perfil de cordada (mismo orden del Excel).
function leerFila(l) {
  const p = l.split(/\t|;/).map((x) => x.trim());
  const c = p.findIndex((x) => x.includes('@'));
  if (c < 0) return { linea: p.filter(Boolean).slice(0, 4).join(' '), motivo: 'Falta el correo' };
  if (c < 2 || !p[c - 1] || !p[c - 2]) return { linea: l, motivo: 'Faltan datos (se esperan Nombres;Apellidos;Correo)' };
  const f = { nombre: tituloNombre(p[c - 2] + ' ' + p[c - 1]), email: p[c].toLowerCase() };
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(f.email)) return { ...f, motivo: 'Correo no válido (revisa tildes o espacios)' };
  const [fun, perfil, cor] = [p[c + 1], p[c + 2], p[c + 3]];
  if (fun) {
    f.cargo = CARGOS.find((x) => sinTildes(x) === sinTildes(fun));
    if (!f.cargo) return { ...f, motivo: `Función desconocida: ${fun}` };
  }
  if (perfil) {
    f.rol = Object.keys(ROLES).find((k) => sinTildes(ROLES[k]) === sinTildes(perfil));
    if (!f.rol) return { ...f, motivo: `Perfil en la app desconocido: ${perfil}` };
    if (f.rol === 'admin') return { ...f, motivo: 'El perfil Administrador no se asigna por lista' };
  }
  if (cor && sinTildes(cor) !== 'sin asignar') {
    const cat = CATEGORIAS.find((x) => sinTildes(x.nombre) === sinTildes(cor));
    if (!cat) return { ...f, motivo: `Perfil de cordada desconocido: ${cor}` };
    f.cordada = cat.id;
  }
  return f;
}
// Diferencias entre la lista y la ficha actual. "Sin asignar" o vacío no borra lo que ya está en la app.
function cambiosDe(f, n) {
  const c = [];
  if (f.cargo && f.cargo !== n.cargo) c.push(['cargo', 'Función', n.cargo, f.cargo, f.cargo]);
  if (f.rol && f.rol !== rolSel(n.rol)) c.push(['rol', 'Perfil en la app', ROLES[rolSel(n.rol)], ROLES[f.rol], f.rol]);
  if (f.cordada && f.cordada !== n.cordada) c.push(['cordada', 'Perfil de cordada', CAT_NOMBRE[n.cordada] || 'Sin asignar', CAT_NOMBRE[f.cordada], f.cordada]);
  return c;
}
function revisarImportacion() {
  const lineas = S.f.impTexto.split(/\r?\n/).filter((l) => /[a-záéíóúñ]/i.test(l) && !/^(n\S*[\t;])?nombres[\t;]/i.test(l.trim()));
  if (!lineas.length) throw new Error('Pega la lista primero.');
  const vistos = new Set(); const unicos = new Set();
  S.imp = lineas.map((l) => {
    const f = leerFila(l);
    if (f.motivo) return { ...f, estado: 'error' };
    if (vistos.has(f.email)) return { ...f, estado: 'error', motivo: 'Correo repetido en la lista' };
    vistos.add(f.email);
    if (CARGOS_UNICOS.includes(f.cargo)) {
      if (unicos.has(f.cargo)) return { ...f, estado: 'error', motivo: `${f.cargo} está repetida en la lista` };
      unicos.add(f.cargo);
    }
    const n = S.nomina.find((x) => x.email === f.email);
    if (n) {
      const cambios = n.rol === 'admin' ? [] : cambiosDe(f, n);
      return { ...f, estado: cambios.length ? 'cambia' : 'mismo', cambios };
    }
    const previo = S.nomina.find((x) => claveNombre(x.nombre) === claveNombre(f.nombre));
    if (previo) return { ...f, estado: 'otroCorreo', previo: previo.email, previoNombre: previo.nombre };
    const ocupado = cargoOcupado(f.cargo, f.email);
    if (ocupado) return { ...f, estado: 'error', motivo: `La función ${f.cargo} ya la tiene ${ocupado.nombre}` };
    return { ...f, estado: 'nuevo' };
  });
}
// Aplica a una ficha existente los cambios que trae la lista.
async function aplicarCambios(idx) {
  const x = S.imp[idx];
  const ocupado = cargoOcupado(x.cargo, x.email);
  if (ocupado) throw new Error(`La función ${x.cargo} ya la tiene ${ocupado.nombre}. Cámbiale la función primero.`);
  await updateDoc(doc(db, 'nomina', x.email), Object.fromEntries(x.cambios.map((c) => [c[0], c[4]])));
  x.estado = 'cambiado';
  S.msg = `${x.nombre}: ficha actualizada.`;
}
async function importarNuevos() {
  const nuevos = (S.imp || []).filter((x) => x.estado === 'nuevo');
  if (!nuevos.length) throw new Error('No hay integrantes nuevos para agregar.');
  for (let i = 0; i < nuevos.length; i += 400) {
    const b = writeBatch(db);
    nuevos.slice(i, i + 400).forEach((x) => b.set(doc(db, 'nomina', x.email), { nombre: x.nombre, cargo: x.cargo || 'Operador de Rescate', rol: x.rol || 'rescatista', cordada: x.cordada || null, activo: true }));
    await b.commit();
  }
  nuevos.forEach((x) => { x.estado = 'agregado'; });
  S.msg = `${nuevos.length} integrante(s) agregados.`;
}
// Cambia el correo de un integrante que ya existía, manteniendo su nombre, función, perfil y foto.
async function cambiarCorreo(idx) {
  const x = S.imp[idx];
  const n = S.nomina.find((m) => m.email === x.previo);
  if (!n) throw new Error('No se encontró la ficha anterior.');
  if (!confirm(`¿Cambiar el correo de ${n.nombre}?\n\n${n.email}  →  ${x.email}\n\nSe mantienen su función, perfil y foto. Deberá crear su cuenta con el correo nuevo.`)) return;
  const b = writeBatch(db);
  b.set(doc(db, 'nomina', x.email), { nombre: n.nombre, cargo: n.cargo, rol: rolSel(n.rol), cordada: n.cordada || null, activo: true });
  b.delete(doc(db, 'nomina', n.email));
  if (S.fotos[n.email]) { b.set(doc(db, 'fotos', x.email), { img: S.fotos[n.email] }); b.delete(doc(db, 'fotos', n.email)); }
  await b.commit();
  x.estado = 'cambiado';
  S.msg = `Correo de ${n.nombre} actualizado.`;
}
function vistaImportar() {
  const I = S.imp;
  const ETQ = { nuevo: ['p-si', 'NUEVO'], mismo: ['p-sr', 'YA ESTÁ'], otroCorreo: ['p-vence', 'OTRO CORREO'], error: ['p-no', 'REVISAR'], cambia: ['p-vence', 'CON CAMBIOS'], agregado: ['p-si', 'AGREGADO'], cambiado: ['p-si', 'ACTUALIZADO'] };
  const n = I ? I.filter((x) => x.estado === 'nuevo').length : 0;
  const lista = I ? `<ul class="lista">${I.map((x, i) => `<li>
      <div><div class="nom">${esc(x.nombre || x.linea)}</div><small>${esc(x.email || '')}${x.motivo ? ' · ' + esc(x.motivo) : ''}${x.estado === 'otroCorreo' ? ` · En la nómina como ${esc(x.previoNombre)} (${esc(x.previo)})` : ''}${x.estado === 'cambia' ? x.cambios.map((c) => `<br>${esc(c[1])}: ${esc(c[2])} → <b>${esc(c[3])}</b>`).join('') : ''}</small></div>
      <div class="der"><span class="pill ${ETQ[x.estado][0]}">${ETQ[x.estado][1]}</span>
      ${x.estado === 'otroCorreo' ? `<button class="editar" data-act="impCambiar" data-v="${i}">USAR ESTE CORREO</button>` : ''}
      ${x.estado === 'cambia' ? `<button class="editar" data-act="impAplicar" data-v="${i}">APLICAR</button>` : ''}</div></li>`).join('')}</ul>
    ${n ? `<button class="principal" data-act="impAgregar" ${S.ocupado ? 'disabled' : ''}>AGREGAR ${n} NUEVO(S)</button>` : ''}` : '';
  return `<details class="importar" ${I ? 'open' : ''}><summary>IMPORTAR LISTA DE INTEGRANTES</summary>
    <p class="suave">Copia las filas del Excel y pégalas aquí, desde Nombres hasta Perfil de cordada. También sirve solo <b>Nombres;Apellidos;Correo</b>: quedan como Rescatista y Operador de Rescate. A los que ya están no se les cambia nada hasta que toques APLICAR.</p>
    <div class="campo"><label for="impTexto">Lista</label><textarea id="impTexto" rows="6" data-bind="impTexto">${esc(S.f.impTexto)}</textarea></div>
    <button class="neutro" data-act="impRevisar" ${S.ocupado ? 'disabled' : ''}>REVISAR LISTA</button>
    ${lista}
  </details>`;
}

async function guardarIntegrante() {
  const email = S.f.nEmail.trim().toLowerCase();
  const nombre = S.f.nNombre.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { S.err = 'Escribe un correo válido.'; return; }
  if (!nombre) { S.err = 'Escribe el nombre.'; return; }
  const ocupado = cargoOcupado(S.f.nCargo, email);
  if (ocupado) { S.err = `La función ${S.f.nCargo} ya la tiene ${ocupado.nombre}. Cámbiale la función primero.`; return; }
  const b = writeBatch(db);
  b.set(doc(db, 'nomina', email), { nombre, cargo: S.f.nCargo, rol: S.f.nRol, cordada: S.f.nCordada || null, activo: true });
  await b.commit();
  S.msg = `${nombre} agregado. Debe crear su cuenta en la app con ${email}.`;
  S.f.nEmail = ''; S.f.nNombre = ''; S.f.nCargo = 'Operador de Rescate'; S.f.nRol = 'rescatista'; S.f.nCordada = '';
}

// Reduce la foto a 240×240 (recorte centrado) para guardarla liviana en la base de datos.
async function subirFoto(email, archivo) {
  if (!archivo) return;
  if (!archivo.type.startsWith('image/')) throw new Error('El archivo debe ser una imagen.');
  const bmp = await createImageBitmap(archivo);
  const lado = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas'); c.width = 240; c.height = 240;
  c.getContext('2d').drawImage(bmp, (bmp.width - lado) / 2, (bmp.height - lado) / 2, lado, lado, 0, 0, 240, 240);
  let url = c.toDataURL('image/jpeg', 0.8);
  if (url.length > 150000) url = c.toDataURL('image/jpeg', 0.6);
  await setDoc(doc(db, 'fotos', email), { img: url });
  S.msg = 'Foto guardada.';
}

async function configurarAdmin() {
  const nombre = S.f.nombre.trim();
  if (!nombre) { S.err = 'Escribe tu nombre.'; return; }
  const b = writeBatch(db);
  b.set(doc(db, 'nomina', S.email), { nombre, cargo: 'Administrador', rol: 'admin', activo: true });
  b.set(doc(db, 'config', 'inicial'), { por: S.email, en: serverTimestamp() });
  await b.commit();
}

// ---------- Vistas ----------
function iniciales(n) { return String(n || '?').split(' ').filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase(); }
function avatar(email, nombre, px) {
  const src = S.fotos[email];
  const st = `width:${px}px;height:${px}px`;
  return src ? `<img class="foto" src="${esc(src)}" alt="" style="${st}">`
    : `<span class="foto ini" style="${st};font-size:${Math.round(px * 0.4)}px" aria-hidden="true">${esc(iniciales(nombre))}</span>`;
}
function encabezado() {
  const p = S.perfil;
  return `<header class="top">
    <div class="marca">${LOGOS}</div>
    ${S.user ? `<div class="quien">${p ? `${esc(nombreCorto(p.nombre))}<small>${esc(etiquetaPerfil(p))}</small>` : ''}
      <button class="salir" data-act="salir">Cerrar sesión</button></div>` : ''}
  </header>`;
}

function tabsDisponibles() {
  if (esAdmin()) return [{ id: 'tablero', txt: 'Panel' }, { id: 'nomina', txt: 'Nómina de integrantes' }, { id: 'fichas', txt: 'Fichas médicas' }];
  const t = [{ id: 'estado', txt: 'Mi estado' }];
  if (esLider()) t.push({ id: 'tablero', txt: 'Panel' });
  else if (esGerencia()) t.push({ id: 'resumen', txt: 'Resumen' });
  if (esMedico()) t.push({ id: 'fichas', txt: 'Fichas' });
  return t;
}

function pestanas() {
  const t = tabsDisponibles();
  if (t.length < 2) return '';
  return `<nav class="tabs" aria-label="Secciones">${t.map((x) =>
    `<button data-act="tab" data-v="${x.id}" class="${S.tab === x.id ? 'on' : ''}" aria-current="${S.tab === x.id ? 'page' : 'false'}">${x.txt}</button>`).join('')}</nav>`;
}

function banda(l, conPlazo = true) {
  const t = aFecha(l.creadoEn);
  const plazo = aFecha(l.plazoSNO);
  // Hora y fecha de inicio, y lugar del incidente.
  const linea = [t ? hhmm(t) : '…', t ? t.toLocaleDateString('es-CL', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }) : '', l.lugar && l.lugar.nombre ? esc(l.lugar.nombre) : ''].filter(Boolean).join(' · ');
  let sno = '';
  if (conPlazo && plazo && l.fase === 'alerta') {
    const resto = plazo.getTime() - Date.now();
    sno = resto > 0 ? `Reporte al SNO en ${dur(resto)} (${hhmm(plazo)})` : 'Plazo de reporte al SNO cumplido';
  }
  return `<section class="fase fase-${l.fase}">
    <div class="fila"><h2>FASE DE ${FASES[l.fase]}</h2><span class="nivel">${esc(NIVELES[l.nivel].toUpperCase())}</span></div>
    <p>${esc(l.descripcion)}</p>
    <small>${linea}</small>${sno ? `<small>${sno}</small>` : ''}
  </section>`;
}

function avisos() {
  return `${S.err ? `<p class="error" role="alert">${esc(S.err)}</p>` : ''}${S.msg ? `<p class="ok-msg">${esc(S.msg)}</p>` : ''}`;
}

function pie() { return ''; }

function vistaSinConfig() {
  return `${encabezado()}<main><h3>Falta conectar la base de datos</h3>
    <p class="suave">Pega el bloque firebaseConfig del proyecto en el archivo config.js.</p></main>`;
}

function vistaLogin() {
  return `${encabezado()}<main>
    <h3>Ingresar</h3>
    <div class="campo"><label for="email">Correo</label><input id="email" type="email" autocomplete="email" inputmode="email" data-bind="email" value="${esc(S.f.email)}"></div>
    <div class="campo"><label for="clave">Contraseña</label><input id="clave" type="password" autocomplete="current-password" data-bind="clave" value="${esc(S.f.clave)}"></div>
    ${avisos()}
    <button class="principal" data-act="ingresar" ${S.ocupado ? 'disabled' : ''}>INGRESAR</button>
    <button class="contorno" data-act="crear" ${S.ocupado ? 'disabled' : ''}>CREAR MI CUENTA</button>
    <button class="enlace" data-act="olvide">Olvidé mi contraseña</button>
    <p class="suave">Usa el mismo correo que entregaste al Líder de la Unidad.</p>
  </main>${pie()}`;
}

function vistaVerificar() {
  return `${encabezado()}<main>
    <h3>Confirma tu correo</h3>
    <p>Te enviamos un enlace a <b>${esc(S.email)}</b>. Ábrelo (revisa también Spam) y luego vuelve aquí.</p>
    ${avisos()}
    <button class="principal" data-act="yaVerifique">YA CONFIRMÉ MI CORREO</button>
    <button class="contorno" data-act="reenviar">REENVIAR CORREO</button>
    <button class="enlace" data-act="salir">Salir</button>
  </main>`;
}

function vistaSinNomina() {
  if (S.bootstrapLibre) {
    return `${encabezado()}<main>
      <h3>Configuración inicial</h3>
      <p>Aún no hay administrador. Si eres quien está instalando el sistema, regístrate como <b>Administrador</b>. Esto solo se puede hacer una vez.</p>
      <div class="campo"><label for="nombre">Tu nombre completo</label><input id="nombre" list="nombres" data-bind="nombre" value="${esc(S.f.nombre)}"></div>
      <datalist id="nombres">${NOMBRES.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
      ${avisos()}
      <button class="principal" data-act="configAdmin" ${S.ocupado ? 'disabled' : ''}>SOY EL ADMINISTRADOR</button>
      <button class="enlace" data-act="salir">Salir</button>
    </main>`;
  }
  return `${encabezado()}<main>
    <h3>Correo no registrado</h3>
    <p><b>${esc(S.email)}</b> no está en la nómina URAC. Pide al Administrador que te agregue con este correo exacto.</p>
    <button class="enlace" data-act="salir">Salir</button>
  </main>`;
}

function vistaInactivo() {
  return `${encabezado()}<main><h3>Cuenta desactivada</h3>
    <p>Tu ficha está desactivada en la nómina URAC. Consulta con el Líder de la Unidad.</p>
    <button class="enlace" data-act="salir">Salir</button></main>`;
}

// --- Mi estado (todos) ---
function ficha() {
  const p = S.perfil;
  return `<div class="ficha">${avatar(S.email, p.nombre, 44)}
    <div class="ficha-txt"><b>${esc(p.nombre)}</b><small>${esc(p.cargo)}</small></div></div>`;
}

function vistaClima() {
  asegurarClima();
  const l = S.llamado;
  const lugar = lugarClima();
  const local = !l || l.nivel === 'local';
  const c = S.clima;
  let cuerpo = '';
  if (c.err && !c.datos) cuerpo = `<p class="error">${esc(c.err)}</p>`;
  else if (!c.datos) cuerpo = '<p class="suave">Cargando pronóstico…</p>';
  else if (local) {
    const p = proximas24(c.datos);
    cuerpo = `<p class="clima-res">Mín <b>${p.res.tmin}°</b> · Máx <b>${p.res.tmax}°</b> · Lluvia hasta <b>${p.res.lluviaMax}%</b>${p.res.mm ? ` (${p.res.mm} mm)` : ''} · Ráfagas hasta <b>${p.res.rafagaMax} km/h</b> · Isoterma 0° desde <b>${p.res.isoMin} m</b></p>
      ${p.alertas.length ? `<div class="alertas">${p.alertas.map((a) => `<span class="pill p-vence">${esc(a)}</span>`).join('')}</div>` : ''}
      <div class="horas" data-desliza="horas">${p.bloques.map((b) => `<div class="hb"><small>${b.hora}</small>${iconoClima(b.cod, b.dia)}<b>${b.temp}°</b><span>${esc(b.desc)}</span><small>Lluvia ${b.lluvia}%</small><small>Viento ${b.viento}/${b.rafaga}</small></div>`).join('')}</div>
      <p class="suave" style="font-size:12px">Viento: promedio/ráfaga en km/h.</p>`;
  } else {
    const dias = proximos5(c.datos);
    cuerpo = `<ul class="dias">${dias.map((d) => `<li>
      <div class="con-icono">${iconoClima(d.cod, true)}<div class="d1"><b>${esc(d.nombre)}</b><span>${esc(d.desc)}</span></div></div>
      <div class="d2"><b>${d.tmin}° / ${d.tmax}°</b><small>Lluvia ${d.lluvia}%${d.mm ? ' · ' + d.mm + ' mm' : ''}</small><small>Ráfagas ${d.rafaga} km/h${d.isoMin !== null ? ' · Iso 0° ' + d.isoMin + ' m' : ''} · UV ${d.uv}</small>
      ${d.alertas.length ? `<span class="pill p-vence">${esc(d.alertas[0])}</span>` : ''}</div></li>`).join('')}</ul>`;
  }
  return `<section class="clima">
    <div class="clima-top"><h3>${local ? 'Clima · próximas 24 h' : 'Clima · próximos 5 días'}</h3><small>${esc(lugar.nombre)}</small></div>
    ${cuerpo}
    <small class="suave" style="font-size:12px">Pronóstico: <a href="https://open-meteo.com" target="_blank" rel="noopener">Open-Meteo.com</a>${c.en ? ' · actualizado ' + hhmm(new Date(c.en)) : ''}</small>
  </section>`;
}

// Clima (solo en Monitoreo, Alerta y Movilización) e imagen georreferencial del lugar.
function terreno(l) {
  const clima = FASES_CLIMA.includes(l.fase) ? vistaClima() : '';
  const lugar = l.lugar && typeof l.lugar.lat === 'number' ? l.lugar : null;
  const enlaceMapa = lugar ? `<a href="https://www.google.com/maps?q=${lugar.lat},${lugar.lon}" target="_blank" rel="noopener">Ver ${esc(lugar.nombre)} en el mapa</a>` : '';
  const im = S.mapas;
  let mapa = '';
  if (im.length || esLider()) {
    mapa = `<section class="clima">
      <div class="clima-top"><h3>Lugar de operación</h3>${lugar ? `<small>${esc(lugar.nombre)}</small>` : ''}</div>
      ${im.length ? `${im.length > 1 ? `<small class="suave">${im.length} imágenes · desliza hacia el lado para verlas</small>` : ''}
      <div class="galeria ${im.length > 1 ? 'varias' : ''}" data-desliza="galeria" ${im.length > 1 ? 'tabindex="0"' : ''}>${im.map((m, i) => `<figure>
        <img class="mapa-img" src="${esc(m.img)}" alt="Imagen ${i + 1} de ${im.length} del lugar de operación">
        <figcaption><small class="suave">${im.length > 1 ? `<b>${i + 1} de ${im.length}</b> · ` : ''}Cargada por ${esc(nombreCorto(m.nombre))}${aFecha(m.en) ? ' · ' + cuando(aFecha(m.en)) : ''}</small>
        ${esLider() ? `<button class="eliminar" data-act="eliminarImagen" data-v="${esc(m.id)}" aria-label="Eliminar imagen ${i + 1}">ELIMINAR</button>` : ''}</figcaption></figure>`).join('')}</div>`
      : '<p class="suave">Aún no hay imagen del lugar.</p>'}
      ${enlaceMapa}
      ${esLider() && im.length < MAX_IMAGENES ? `<label class="boton-archivo">${im.length ? 'AGREGAR OTRA IMAGEN' : 'AGREGAR IMAGEN DEL LUGAR'}<input type="file" accept="image/*" data-mapa="1" class="oculto"></label>` : ''}
    </section>`;
  } else if (enlaceMapa) {
    mapa = `<p>${enlaceMapa}</p>`;
  }
  return clima + mapa;
}

// Selector de disponibilidad: primero el día (7 días) y luego la hora. Solo ofrece horas que aún no pasan.
const claveDia = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const diaLargo = (d) => d.toLocaleDateString('es-CL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: TZ }).replace(',', '');
function diasElegibles() {
  const hoy = new Date();
  return [0, 1, 2, 3, 4, 5, 6].map((n) => new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() + n))
    .filter((d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23).getTime() > Date.now());
}
function hastaElegido() {
  const dias = diasElegibles();
  const dia = dias.find((d) => claveDia(d) === S.f.dDia) || dias[0];
  const horaOk = S.f.dHora !== '' && new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), Number(S.f.dHora)).getTime() > Date.now();
  return { dias, dia, hasta: horaOk ? new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), Number(S.f.dHora)) : null };
}
function selectorHasta() {
  const { dias, dia, hasta } = hastaElegido();
  const hoy = claveDia(new Date()); const man = claveDia(new Date(Date.now() + 24 * H));
  const boton = (d) => {
    const k = claveDia(d); const on = k === claveDia(dia);
    const sem = k === hoy ? 'HOY' : k === man ? 'MAÑANA' : d.toLocaleDateString('es-CL', { weekday: 'short' }).replace('.', '').toUpperCase();
    return `<button data-act="set" data-k="dDia" data-v="${k}" class="${on ? 'on' : ''}" aria-pressed="${on}" aria-label="${esc(diaLargo(d))}"><small>${sem}</small><b>${d.getDate()}</b></button>`;
  };
  const horas = Array.from({ length: 24 }, (_, h) => {
    const pasada = new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), h).getTime() <= Date.now();
    const on = !!hasta && Number(S.f.dHora) === h;
    return `<button data-act="set" data-k="dHora" data-v="${h}" class="${on ? 'on' : ''}" aria-pressed="${on}" ${pasada ? 'disabled' : ''}>${String(h).padStart(2, '0')}:00</button>`;
  }).join('');
  return `<h3>¿Hasta qué día y hora estás disponible?</h3>
    <div><label>1. Día</label><div class="sel-dias">${dias.map(boton).join('')}</div></div>
    <div><label>2. Hora</label><div class="sel-horas">${horas}</div></div>
    <button class="principal confirmar" data-act="hastaElegido" ${!hasta || S.ocupado ? 'disabled' : ''}>${hasta ? 'CONFIRMAR' : 'ELIGE UNA HORA'}${hasta ? `<small>Disponible hasta las ${hhmm(hasta)} del ${esc(diaLargo(hasta))}</small>` : ''}</button>
    <button class="enlace" data-act="paso" data-v="">Volver</button>`;
}
// Mensajes a los integrantes: uno vigente por cargo. Se muestran juntos en un solo recuadro, el más reciente primero.
const MAX_MENSAJE = 400;
const AREAS = {
  lider: ['Líder', 'Ej.: Presentarse en el Cuartel con equipo personal completo.'],
  operaciones: ['Jefe de Operaciones', 'Ej.: Instrucciones de la operación.'],
  planificacion: ['Jefe de Planificación', 'Ej.: Lugar y hora de reunión.'],
  lumed: ['LUMED', 'Ej.: Consideraciones de salud.']
};
// Área con que publica cada persona: su cargo o, si maneja incidentes, "lider". Los demás no publican.
function miArea() {
  const p = S.perfil; if (!p) return '';
  const k = Object.keys(AREAS).find((x) => x !== 'lider' && AREAS[x][0] === p.cargo);
  return k || (esLider() ? 'lider' : '');
}
function mensajesHtml() {
  const l = Object.entries(S.mensajes).filter(([k, m]) => AREAS[k] && m.texto)
    .sort(([, a], [, b]) => (aFecha(b.en)?.getTime() || Infinity) - (aFecha(a.en)?.getTime() || Infinity) || 0);
  if (!l.length) return '';
  return `<section class="mensajes" aria-label="Mensajes a los integrantes">${l.map(([k, m]) => `<article>
    <div class="msj-top"><b>${AREAS[k][0]}</b><small>${aFecha(m.en) ? cuando(aFecha(m.en)) : ''}</small></div><p>${esc(m.texto)}</p></article>`).join('')}</section>`;
}
// En el Panel y en el Resumen: ver los mensajes y publicar, editar o eliminar el propio.
function editorMensaje() {
  const a = miArea();
  if (!a) return mensajesHtml();
  if (!S.msgEditar) {
    return `${mensajesHtml()}${S.mensajes[a] ? `<div class="dos"><button class="discreto" data-act="msgEditar">Editar mi mensaje</button><button class="discreto" data-act="msgEliminar" ${S.ocupado ? 'disabled' : ''}>Eliminar mi mensaje</button></div>`
      : '<button class="discreto" data-act="msgEditar">Publicar un mensaje a los integrantes</button>'}`;
  }
  return `<div class="campo"><label for="msgTexto">Mensaje de ${AREAS[a][0]} a los integrantes</label>
      <textarea id="msgTexto" rows="3" maxlength="${MAX_MENSAJE}" data-bind="msgTexto" placeholder="${AREAS[a][1]}">${esc(S.f.msgTexto)}</textarea></div>
    <div class="dos"><button class="neutro" data-act="msgCancelar">CANCELAR</button><button class="principal chico-alto" data-act="msgPublicar" ${S.ocupado ? 'disabled' : ''}>PUBLICAR</button></div>`;
}
async function guardarMensaje(texto) {
  const l = S.llamado; const a = miArea();
  if (!a || !l) return;
  const t = texto.trim().slice(0, MAX_MENSAJE);
  const b = writeBatch(db);
  const ref = doc(db, 'llamados', l.id, 'mensajes', a);
  if (t) b.set(ref, { texto: t, nombre: S.perfil.nombre, en: serverTimestamp() }); else b.delete(ref);
  evento(b, l.id, 'mensaje', l.fase, t ? `Mensaje de ${AREAS[a][0]}: "${t}"` : `Mensaje de ${AREAS[a][0]} eliminado`);
  await b.commit();
  S.msgEditar = false; S.f.msgTexto = '';
}
function vistaEstado() {
  const l = S.llamado;
  if (!l) {
    return `${ficha()}<main>
      ${avisos()}
      ${esLider() ? '<button class="principal" data-act="tab" data-v="abrir">ABRIR INCIDENTE</button>' : ''}
      <div class="hueco"></div>
    </main>`;
  }
  const r = S.miResp;
  let cuerpo = '';
  if (S.paso === 'tiempo') {
    cuerpo = selectorHasta();
  } else if (r && S.paso !== 'cambiar') {
    const c = clasificar(r);
    const cambiar = '<button class="cambiar" data-act="paso" data-v="cambiar">CAMBIAR MI ESTADO</button>';
    if (c === 'no') {
      cuerpo = `<div class="estado no"><div><b>NO DISPONIBLE</b><small>El Líder verá que no puedes concurrir en este incidente.</small></div>${cambiar}</div>`;
    } else if (c === 'vencida') {
      cuerpo = `<div class="estado" style="background: var(--gris)"><div><b>DISPONIBILIDAD VENCIDA</b>
        <small>Venció a las ${hhmm(aFecha(r.hasta))} del ${diaLargo(aFecha(r.hasta))}. Actualiza tu estado.</small></div>${cambiar}</div>`;
    } else {
      const hasta = aFecha(r.hasta);
      cuerpo = `<div class="estado si"><div><b>DISPONIBLE</b>
        <span>${hasta ? 'Hasta las ' + hhmm(hasta) + ' del ' + diaLargo(hasta) : 'Hasta nuevo aviso'}</span></div>${cambiar}</div>
        <p class="suave">${hasta ? 'Al cumplirse ese día y hora, tu estado cambiará automáticamente.' : 'Sigues disponible hasta que cambies tu estado.'}</p>`;
    }
  } else {
    cuerpo = `<h3>¿Estás disponible?</h3>
      <button class="gigante si" data-act="disponible" ${S.ocupado ? 'disabled' : ''}>DISPONIBLE</button>
      <button class="gigante no" data-act="noDisponible" ${S.ocupado ? 'disabled' : ''}>NO DISPONIBLE</button>
      ${S.paso === 'cambiar' ? '<button class="enlace" data-act="paso" data-v="">Volver</button>' : ''}`;
  }
  return `${ficha()}${banda(l)}<main>${avisos()}${cuerpo}
    ${mensajesHtml()}
    ${terreno(l)}
    <div class="hueco"></div></main>`;
}

// --- Abrir llamado (Líder) ---
function vistaAbrir() {
  if (S.llamado) return vistaTablero();
  const seg = (campo, opciones, clase) => `<div class="${Object.keys(opciones).length === 4 ? 'dos' : 'tres'} seg">${Object.entries(opciones).map(([k, v]) =>
    `<button data-act="set" data-k="${campo}" data-v="${k}" class="${S.f[campo] === k ? 'on' : ''} ${clase ? clase + k : ''}" aria-pressed="${S.f[campo] === k}">${v}</button>`).join('')}</div>`;
  const plazo = S.f.nivel === 'sno' && S.f.fase === 'alerta';
  return `<main>
    <h3>Abrir incidente</h3>
    <div><label>Fase</label>${seg('fase', FASES_APERTURA, 'f-')}</div>
    <div><label>Nivel</label>${seg('nivel', NIVELES)}</div>
    <div class="campo"><label for="desc">Descripción breve del incidente</label>
      <textarea id="desc" rows="3" data-bind="desc" placeholder="Ej.: Búsqueda de persona desaparecida, sector cordillerano.">${esc(S.f.desc)}</textarea></div>
    <div class="campo"><label for="lugarQ">Lugar del incidente</label>
      <div class="fila-input"><input id="lugarQ" data-bind="lugarQ" value="${esc(S.f.lugarQ)}" placeholder="Ej.: Cerro Chena, San José de Maipo">
      <button class="neutro" style="width:auto;padding:0 16px" data-act="buscarLugar" ${S.ocupado ? 'disabled' : ''}>Buscar</button></div>
      <p class="suave" style="margin-top:6px">Seleccionado: <b>${esc((S.f.lugar || SAN_BERNARDO).nombre)}</b></p>
      ${S.lugares.map((x, i) => `<button class="opcion-lugar" data-act="elegirLugar" data-v="${i}">${esc(x.nombre)}${x.altura ? ' · ' + Math.round(x.altura) + ' m' : ''}</button>`).join('')}
    </div>
    <p class="suave">Activación Local: clima de 24 h. Regional o SNO: clima de 5 días.</p>
    ${plazo ? `<p class="suave">Se marcará el plazo de ${PLAZO_SNO_H} h para reportar disponibilidad al SNO.</p>` : ''}
    ${avisos()}
    <button class="principal" data-act="abrirLlamado" ${S.ocupado ? 'disabled' : ''}>ABRIR INCIDENTE</button>
    <button class="enlace" data-act="tab" data-v="tablero">Cancelar</button>
  </main>`;
}

// --- Tablero (Líder) ---
function filasTablero() {
  const ahora = Date.now();
  return integrantes().map((n) => {
    const r = S.respuestas[n.email];
    const c = clasificar(r, ahora);
    return { ...n, r, c };
  });
}

function contar(filas) {
  const k = { si: 0, no: 0, sr: 0 };
  filas.forEach((f) => { if (f.c === 'si' || f.c === 'vence') k.si++; else if (f.c === 'no') k.no++; else k.sr++; });
  return k;
}

function cordadaHtml(n) {
  if (!n) return ''; // Sin disponibles no se muestra el aviso.
  const ok = n >= CORDADA_MIN;
  return `<div class="cordada ${ok ? 'ok' : 'falta'}">${ok ? CHECK : EQUIS}
    <span>${ok ? `Cordada mínima (${CORDADA_MIN}) alcanzada${n > CORDADA_MIN ? ' · ' + n + ' disponibles' : ''}` : `Faltan ${CORDADA_MIN - n} para la cordada mínima (${CORDADA_MIN})`}</span></div>`;
}

// Puesto de Comando: Líder de Unidad, jefes y LUMED, con su estado.
function puestoComandoHtml(miembros, conFoto) {
  const EST = { si: ['p-si', 'DISPONIBLE'], vence: ['p-vence', 'VENCE PRONTO'], no: ['p-no', 'NO DISPONIBLE'], sr: ['p-sr', 'SIN RESPUESTA'], vencida: ['p-sr', 'VENCIDA'] };
  const disp = miembros.filter((m) => m.c === 'si' || m.c === 'vence').length;
  const filas = CARGOS_PUESTO_COMANDO.map((cargo) => {
    const m = miembros.find((x) => x.cargo === cargo);
    if (!m) return `<li><span class="cat">${esc(cargo)}</span><span class="suave">${conFoto ? 'Sin asignar' : 'Sin respuesta'}</span></li>`;
    const est = EST[m.c] || EST.sr;
    return `<li><span class="cat">${esc(cargo)}</span><span class="per">${conFoto ? avatar(m.email, m.nombre, 28) : ''}<span>${esc(nombreCorto(m.nombre))}</span>
      <span class="pill ${est[0]}">${est[1]}</span></span></li>`;
  }).join('');
  return `<div class="cordada-box pc"><div class="cb-top"><b>GERENCIA</b><span class="pill ${disp ? 'p-si' : 'p-sr'}">${disp}/${CARGOS_PUESTO_COMANDO.length}</span></div>
    <ul class="puestos">${filas}</ul></div>`;
}

function cordadasHtml(res, conNombres) {
  const cajas = res.cordadas.map((c) => {
    const n = c.miembros.length;
    const cab = `<div class="cb-top"><b>CORDADA ${c.nombre.toUpperCase()}</b><span class="pill ${c.completa ? 'p-si' : 'p-vence'}">${n}/${TAM_CORDADA}</span></div>`;
    const estado = c.completa ? '' : `<small class="suave">Faltan ${TAM_CORDADA - n} para completarla.</small>`;
    if (!conNombres) return `<div class="cordada-box">${cab}${estado || '<small>Completa</small>'}</div>`;
    return `<div class="cordada-box">${cab}
      <ol class="miembros-cordada">${c.miembros.map((m) => `<li><span class="per">${avatar(m.email, m.nombre, 28)}<span>${esc(nombreCorto(m.nombre))}</span></span>${m.cat ? `<small class="suave">${esc(CAT_NOMBRE[m.cat] || '')}</small>` : ''}</li>`).join('')}</ol>
      ${estado}</div>`;
  }).join('');
  const reserva = res.reserva.length ? `<p class="suave">En reserva: ${conNombres ? esc(res.reserva.map((x) => nombreCorto(x.nombre)).join(', ')) : res.reserva.length}</p>` : '';
  return `${cajas || '<p class="suave">Aún no hay disponibles para armar una cordada.</p>'}${reserva}`;
}

// Tablero sin llamado activo: abrir llamado e informes de llamados cerrados.
function listaInformes() {
  return S.cerrados.map((c) => {
    const a = aFecha(c.creadoEn); const z = aFecha(c.cerradoEn);
    const nuevo = c.id === S.ultimoCerrado;
    return `<li class="${nuevo ? 'destacado' : ''}"><div><div class="nom">${a ? cuando(a) : ''} · ${esc(NIVELES[c.nivel] || '')}</div>
      <small>${esc(c.descripcion || '')}${a && z ? ' · duró ' + dur(z - a) : ''}</small></div>
      <div class="acciones-inf"><button class="${nuevo ? 'principal' : 'contorno'} chico" data-act="informe" data-v="${c.id}">INFORME</button>
      ${puedeEliminarInforme() ? `<button class="eliminar" data-act="eliminarInforme" data-v="${c.id}" aria-label="Eliminar informe">ELIMINAR</button>` : ''}</div></li>`;
  }).join('');
}

function vistaInicioLider() {
  const filas = listaInformes();
  return `<main>
    ${avisos()}
    <button class="principal" data-act="tab" data-v="abrir">ABRIR INCIDENTE</button>
    ${S.cerrados.length ? `<h3>Informes de incidentes</h3><ul class="lista informes">${filas}</ul>` : ''}
  </main>`;
}

function vistaTablero() {
  const l = S.llamado;
  if (!l) return vistaInicioLider();
  const filas = filasTablero();
  const k = contar(filas);
  const PILL = { si: ['p-si', 'DISPONIBLE'], vence: ['p-vence', 'VENCE PRONTO'], no: ['p-no', 'NO DISPONIBLE'], sr: ['p-sr', 'SIN RESPUESTA'], vencida: ['p-sr', 'VENCIDA'] };
  const orden = { si: 0, vence: 1, no: 2, vencida: 3, sr: 4 };
  let lista = filas.filter((f) => S.filtro === 'todos'
    || (S.filtro === 'si' && (f.c === 'si' || f.c === 'vence'))
    || (S.filtro === 'no' && f.c === 'no')
    || (S.filtro === 'sr' && (f.c === 'sr' || f.c === 'vencida')));
  lista.sort((a, b) => orden[a.c] - orden[b.c] || a.nombre.localeCompare(b.nombre, 'es'));
  const detalle = (f) => {
    if (!f.r) return '—';
    if (f.c === 'no') return 'resp. ' + (aFecha(f.r.en) ? hhmm(aFecha(f.r.en)) : '');
    const h = aFecha(f.r.hasta);
    return f.c === 'vencida' ? 'venció ' + hhmm(h) : (h ? 'hasta ' + cuando(h) : 'hasta nuevo aviso');
  };
  const fil = (id, txt) => `<button data-act="filtro" data-v="${id}" class="${S.filtro === id ? 'on' : ''}" aria-pressed="${S.filtro === id}">${txt}</button>`;
  const otrasFases = Object.keys(FASES).filter((f) => f !== l.fase);
  return `${banda(l)}<main>
    ${avisos()}
    <div class="tres">
      <div class="cont si"><b>${k.si}</b><span>Disponibles</span></div>
      <div class="cont no"><b>${k.no}</b><span>No disponibles</span></div>
      <div class="cont gris"><b>${k.sr}</b><span>Sin respuesta</span></div>
    </div>
    ${editorMensaje()}
    ${cordadaHtml(k.si)}
    ${puestoComandoHtml(filas.filter((f) => esPC(f.cargo)).map((f) => ({ email: f.email, nombre: f.nombre, cargo: f.cargo, c: f.c, hasta: f.r && aFecha(f.r.hasta) })), true)}
    ${cordadasHtml(armarCordadas(filas.filter((f) => f.c === 'si' || f.c === 'vence')
        .sort((a, b) => (aFecha(a.r.en)?.getTime() || 0) - (aFecha(b.r.en)?.getTime() || 0))
        .map((f) => ({ email: f.email, nombre: f.nombre, cat: f.cordada || null, cargo: f.cargo }))), true)}
    <div class="filtros" role="group" aria-label="Filtro">${fil('todos', 'Todos ' + filas.length)}${fil('si', 'Disp.')}${fil('no', 'No disp.')}${fil('sr', 'Sin resp.')}</div>
    <ul class="lista compacta">${lista.map((f) => `<li>
      <div class="con-foto">${avatar(f.email, f.nombre, 36)}<div><div class="nom">${esc(nombreCorto(f.nombre))}</div><small>${esc(f.cordada ? CAT_NOMBRE[f.cordada] || f.cargo : f.cargo)}</small></div></div>
      <div class="der"><span class="pill ${PILL[f.c][0]}">${PILL[f.c][1]}</span>${f.r ? `<small>${esc(detalle(f))}</small>` : ''}
        ${S.fichas[f.email] && (esMedico() || (esLider() && (f.c === 'si' || f.c === 'vence'))) ? `<button class="editar" data-act="verFicha" data-v="${esc(f.email)}" aria-label="Ver ficha médica de ${esc(f.nombre)}">FICHA MÉDICA</button>` : ''}
        <button class="editar" data-act="manualPara" data-v="${esc(f.email)}" aria-expanded="${S.manual.email === f.email}" aria-label="Ingresar o editar disponibilidad de ${esc(f.nombre)}">${S.manual.email === f.email ? 'CERRAR' : 'EDITAR'}</button></div>
    </li>${S.manual.email === f.email ? `<li class="editor-fila">${editorManual(f)}</li>` : ''}`).join('') || '<li><span class="suave">Nadie en este filtro.</span></li>'}</ul>
    <button class="discreto" data-act="compartir">Compartir incidente (WhatsApp)</button>
    ${terreno(l)}
    <label>Cambiar fase</label>
    <div class="dos">${otrasFases.map((f) => `<button class="${f === 'movilizacion' ? 'peligro' : 'neutro'}" data-act="fase" data-v="${f}" ${S.ocupado ? 'disabled' : ''}>PASAR A ${FASES[f]}</button>`).join('')}</div>
    <button class="${l.fase === 'desmovilizacion' ? 'principal' : 'neutro'}" data-act="cerrar" ${S.ocupado ? 'disabled' : ''}>CERRAR INCIDENTE</button>
    <button class="contorno" data-act="informe" data-v="${l.id}">GENERAR INFORME (A LA FECHA)</button>
  </main>`;
}

// Ingreso manual (Líder/Administrador), dentro de la fila del integrante: las mismas opciones que tiene cada operador.
function editorManual(sel) {
  const M = S.manual;
  const r = sel.r; const h = r && aFecha(r.hasta);
  const actual = !r ? 'Sin respuesta' : sel.c === 'no' ? 'No disponible'
    : sel.c === 'vencida' ? 'Disponibilidad vencida' : 'Disponible ' + (h ? 'hasta ' + cuando(h) : 'hasta nuevo aviso');
  if (M.paso === 'tiempo') {
    return `<div class="manual">
      <p class="suave">¿Hasta cuándo está disponible ${esc(nombreCorto(sel.nombre))}?</p>
      <div class="opciones">
        <button class="opcion" data-act="mHoras" data-v="2">2 h</button>
        <button class="opcion" data-act="mHoras" data-v="4">4 h</button>
        <button class="opcion" data-act="mHoras" data-v="8">8 h</button>
        <button class="opcion" data-act="mHoras" data-v="24">24 h</button>
        <button class="opcion ancha" data-act="mHoras" data-v="0">HASTA NUEVO AVISO</button>
      </div>
      <div class="fila-input"><label for="horaManual" class="oculto">Hora exacta</label><input id="horaManual" type="time" data-bind="horaManual" value="${esc(S.f.horaManual)}">
        <button class="neutro" style="width:auto;padding:0 16px" data-act="mHoraExacta" ${S.ocupado ? 'disabled' : ''}>HASTA ESA HORA</button></div>
      <button class="enlace" data-act="mPaso" data-v="">Volver</button>
    </div>`;
  }
  return `<div class="manual">
    <p class="suave">Ingreso manual · Estado actual: <b>${esc(actual)}</b></p>
    <div class="dos"><button class="si grande-btn" data-act="mPaso" data-v="tiempo">DISPONIBLE</button>
      <button class="no grande-btn" data-act="mNo" ${S.ocupado ? 'disabled' : ''}>NO DISPONIBLE</button></div>
  </div>`;
}

// --- Resumen (Gerencia): solo totales ---
function vistaResumen() {
  const l = S.llamado;
  const informes = S.cerrados.length ? `<h3>Informes de incidentes cerrados</h3><ul class="lista informes">${listaInformes()}</ul>` : '';
  if (!l) return `<main>${avisos()}${informes}</main>`;
  const entradas = Object.values((S.resumen && S.resumen.r) || {});
  const ahora = Date.now();
  let si = 0, no = 0;
  const vig = { 2: 0, 6: 0, 12: 0 };
  const disp = [];
  entradas.forEach((e) => {
    const c = clasificar(e, ahora);
    if (c === 'si' || c === 'vence') {
      si++; disp.push({ cat: e.c || null, nombre: e.n || 'Integrante', hasta: aFecha(e.h), cargo: e.g || '' });
      const h = aFecha(e.h);
      [2, 6, 12].forEach((x) => { if (!h || h.getTime() > ahora + x * H) vig[x]++; });
    } else if (c === 'no') no++;
  });
  const total = l.total || entradas.length;
  const sr = Math.max(total - si - no, 0);
  return `${banda(l)}<main>
    ${avisos()}
    <div class="grande si"><b>${si}</b><span>rescatistas disponibles de ${total}</span></div>
    <div class="dos"><div class="cont no"><b>${no}</b><span>No disponibles</span></div>
      <div class="cont gris"><b>${sr}</b><span>Sin respuesta</span></div></div>
    <div class="barra" role="img" aria-label="${si} disponibles, ${no} no disponibles, ${sr} sin respuesta">
      <div style="flex:${si}; background: var(--verde)"></div><div style="flex:${no}; background: var(--rojo)"></div><div style="flex:${sr}; background:#3A3A3A"></div></div>
    ${editorMensaje()}
    ${cordadaHtml(si)}
    ${puestoComandoHtml(entradas.filter((e) => esPC(e.g)).map((e) => ({ nombre: e.n || '', cargo: e.g, c: clasificar(e, ahora) })), false)}
    ${cordadasHtml(armarCordadas(disp), true)}
    <label>Disponibles que siguen vigentes</label>
    <div class="tres">${[2, 6, 12].map((x) => `<div class="cont panel"><b>${vig[x]}</b><span>en ${x} h</span></div>`).join('')}</div>
    <label>Integrantes disponibles</label>
    <ul class="lista">${disp.slice().sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')).map((d) => `<li>
      <div><div class="nom">${esc(nombreCorto(d.nombre))}</div><small>${esc(d.cat ? CAT_NOMBRE[d.cat] || d.cat : 'Sin perfil de cordada')}</small></div>
      <div class="der"><span class="pill p-si">DISPONIBLE</span><small>${d.hasta ? 'hasta ' + esc(cuando(d.hasta)) : 'hasta nuevo aviso'}</small></div></li>`).join('') || '<li><span class="suave">Aún no hay disponibles.</span></li>'}</ul>
    ${informes}
  </main>`;
}

// --- Nómina (Líder/Administrador) ---
function vistaNomina() {
  const activos = integrantes().length;
  const opcCordada = (sel) => `<option value="">Sin asignar</option>${CATEGORIAS.map((c) => `<option value="${c.id}" ${sel === c.id ? 'selected' : ''}>${esc(c.nombre)}</option>`).join('')}`;
  const sinPerfil = integrantes().filter((n) => !n.cordada).length;
  return `<main>
    ${avisos()}
    ${esAdmin() ? vistaImportar() : ''}
    <h3>Agregar integrante</h3>
    <div class="campo"><label for="nNombre">Nombre</label><input id="nNombre" list="nombres" data-bind="nNombre" value="${esc(S.f.nNombre)}"></div>
    <datalist id="nombres">${NOMBRES.filter((n) => !S.nomina.some((x) => x.nombre === n)).map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
    <div class="campo"><label for="nEmail">Correo (con el que creará su cuenta)</label><input id="nEmail" type="email" inputmode="email" data-bind="nEmail" value="${esc(S.f.nEmail)}"></div>
    <div class="dos">
      <div class="campo"><label for="nCargo">Función</label><select id="nCargo" data-bind="nCargo">${CARGOS.map((c) => `<option ${S.f.nCargo === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
      <div class="campo"><label for="nRol">Perfil en la app</label><select id="nRol" data-bind="nRol">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${S.f.nRol === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
    </div>
    <p class="suave">El acceso de Gerencia se asigna solo según la función (jefes, Líder Alfa, Líder Bravo y LUMED). Las funciones de mando no se pueden repetir.</p>
    <div class="campo"><label for="nCordada">Perfil de cordada</label><select id="nCordada" data-bind="nCordada">${opcCordada(S.f.nCordada)}</select></div>
    <button class="principal" data-act="agregar" ${S.ocupado ? 'disabled' : ''}>AGREGAR</button>
    <h3>Nómina URAC (${activos} activos)</h3>
    ${sinPerfil ? `<p class="aviso">${sinPerfil} integrante(s) activos sin perfil de cordada: igual entran a las cordadas por orden de disponibilidad.</p>` : ''}
    <ul class="miembros">${S.nomina.map((n, i) => `<li class="miembro">
      <div class="m-top">${avatar(n.email, n.nombre, 52)}
        <div><div class="nom" style="${n.activo ? '' : 'color: var(--texto-suave); text-decoration: line-through'}">${esc(n.nombre)}</div><small>${esc(n.cargo)} · ${esc(etiquetaPerfil(n))} · ${esc(n.email)}</small></div></div>
      <div class="dos">
        <div class="campo"><label for="car-${i}">Función</label><select id="car-${i}" data-act-change="cargo" data-email="${esc(n.email)}">${(CARGOS.includes(n.cargo) ? CARGOS : [n.cargo, ...CARGOS]).map((c) => `<option ${n.cargo === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
        <button class="neutro" style="align-self:end" data-act="editarNombre" data-email="${esc(n.email)}">EDITAR NOMBRE</button>
      </div>
      <div class="dos">
        <div class="campo"><label for="rol-${i}">Perfil en la app</label><select id="rol-${i}" data-act-change="rol" data-email="${esc(n.email)}">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${rolSel(n.rol) === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        ${n.rol === 'admin' ? '<p class="suave">Administrador del sistema: no integra la URAC ni cuenta en cordadas.</p>'
          : `<div class="campo"><label for="cor-${i}">Perfil de cordada</label><select id="cor-${i}" data-act-change="cordada" data-email="${esc(n.email)}">${opcCordada(n.cordada || '')}</select></div>`}
      </div>
      <div class="dos">
        <label class="boton-archivo">${S.fotos[n.email] ? 'CAMBIAR FOTO' : 'AGREGAR FOTO'}<input type="file" accept="image/*" data-foto="${esc(n.email)}" class="oculto"></label>
        ${n.email === S.email ? '<span></span>' : `<button class="eliminar" style="min-height:50px" data-act="eliminarUsuario" data-email="${esc(n.email)}">ELIMINAR</button>`}
      </div></li>`).join('')}</ul>
  </main>`;
}

// --- Informe del llamado (Líder/Administrador) ---
function describirEvento(e) {
  const quien = esc(e.nombre || e.por || '');
  switch (e.tipo) {
    case 'apertura': return `<b>Apertura en FASE DE ${esc(FASES[e.fase] || e.fase)}</b> por ${quien}. ${esc(e.detalle)}`;
    case 'fase': return `<b>Cambio de fase</b> (${esc(e.detalle)}) por ${quien}`;
    case 'respuesta': return `${quien}: <b>${esc(e.detalle)}</b>`;
    case 'ficha': return `${esc(e.detalle)} por ${quien}`;
    case 'manual': return `<b>Ingreso manual</b> por ${quien} · ${esc(e.detalle)}`;
    case 'mensaje':
    case 'mapa': return `${esc(e.detalle)} por ${quien}`;
    case 'cierre': return `<b>${esc(e.detalle)}</b> por ${quien}`;
    default: return `${esc(e.detalle)} · ${quien}`;
  }
}

function vistaInforme() {
  const I = S.informe;
  if (!I || I.cargando) return '<main><p class="suave">Preparando informe…</p></main>';
  const l = I.l;
  const ini = aFecha(l.creadoEn); const fin = aFecha(l.cerradoEn);
  const corte = fin ? fin.getTime() : Date.now();
  const fecha = (d) => d ? d.toLocaleString('es-CL', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
  const nombreDe = (email) => (S.nomina.find((n) => n.email === email) || {}).nombre || email;
  // Fases y su duración, desde la bitácora.
  const hitos = I.eventos.filter((e) => e.tipo === 'apertura' || e.tipo === 'fase').map((e) => ({ fase: e.fase, en: aFecha(e.en) }));
  if (!hitos.length && ini) hitos.push({ fase: l.fase, en: ini });
  const fases = hitos.map((h, i) => {
    const hasta = i + 1 < hitos.length ? hitos[i + 1].en : (fin || new Date(corte));
    return `<tr><td>${esc(FASES[h.fase] || h.fase)}</td><td>${fecha(h.en)}</td><td>${hasta && hasta !== fin && i + 1 < hitos.length ? fecha(hasta) : (fin ? fecha(fin) : 'En curso')}</td></tr>`;
  }).join('');
  // Disponibilidad al cierre.
  const filas = integrantes().map((n) => ({ ...n, r: I.respuestas[n.email], c: clasificar(I.respuestas[n.email], corte) }));
  const k = contar(filas);
  const EST = { si: 'Disponible', vence: 'Disponible', no: 'No disponible', sr: 'Sin respuesta', vencida: 'Disponibilidad vencida' };
  const disponibles = filas.filter((f) => f.c === 'si' || f.c === 'vence')
    .sort((a, b) => (aFecha(a.r.en)?.getTime() || 0) - (aFecha(b.r.en)?.getTime() || 0))
    .map((f) => ({ email: f.email, nombre: f.nombre, cat: f.cordada || null, cargo: f.cargo }));
  const cord = armarCordadas(disponibles);
  const tablaPC = CARGOS_PUESTO_COMANDO.map((cargo) => {
    const f = filas.find((x) => x.cargo === cargo);
    return `<tr><td>${esc(cargo)}</td><td>${f ? esc(f.nombre) : '—'}</td><td>${f ? EST[f.c] : 'Sin asignar'}</td></tr>`;
  }).join('');
  const tablaCordadas = cord.cordadas.map((c) => `<p><b>Cordada ${c.nombre}</b> (${c.miembros.length}/${TAM_CORDADA})</p>
    <table><tr><th>N°</th><th>Integrante</th><th>Perfil de cordada</th></tr>${c.miembros.map((m, i) => `<tr><td>${i + 1}</td><td>${esc(m.nombre)}</td><td>${esc(m.cat ? CAT_NOMBRE[m.cat] || '' : '—')}</td></tr>`).join('')}</table>`).join('')
    || '<p>No hubo disponibles suficientes para armar una cordada.</p>';
  const orden = { si: 0, vence: 0, no: 1, vencida: 2, sr: 3 };
  const tablaPersonal = filas.sort((a, b) => orden[a.c] - orden[b.c] || a.nombre.localeCompare(b.nombre, 'es')).map((f) => {
    const h = f.r && aFecha(f.r.hasta);
    return `<tr><td>${esc(f.nombre)}</td><td>${esc(f.cordada ? CAT_NOMBRE[f.cordada] : '—')}</td><td>${EST[f.c]}${(f.c === 'si' || f.c === 'vence') ? (h ? ' hasta ' + esc(cuando(h)) : ' (hasta nuevo aviso)') : ''}</td><td>${f.r && aFecha(f.r.en) ? hhmm(aFecha(f.r.en)) : '—'}</td></tr>`;
  }).join('');
  const bitacora = I.eventos.map((e) => `<tr><td>${fecha(aFecha(e.en))}</td><td>${esc(FASES[e.fase] || '')}</td><td>${describirEvento(e)}</td></tr>`).join('')
    || '<tr><td colspan="3">Este incidente no tiene bitácora registrada.</td></tr>';
  return `<main>
    <div class="no-print dos"><button class="principal" data-act="imprimir">IMPRIMIR / GUARDAR PDF</button><button class="neutro" data-act="tab" data-v="${esc(S.tabPrevio || 'tablero')}">VOLVER</button></div>
    <article class="informe">
      <div class="inf-logos">${LOGOS}</div>
      <h1>Informe de incidente · URAC${fin ? '' : ' (preliminar)'}</h1>
      <p class="inf-sub">Unidad de Rescate Agreste Chena · Cuerpo de Bomberos de San Bernardo</p>
      <table class="datos">
        <tr><th>Nivel de activación</th><td>${esc(NIVELES[l.nivel] || l.nivel)}</td></tr>
        <tr><th>Descripción</th><td>${esc(l.descripcion)}</td></tr>
        <tr><th>Lugar</th><td>${l.lugar ? `${esc(l.lugar.nombre)} (${Number(l.lugar.lat).toFixed(4)}, ${Number(l.lugar.lon).toFixed(4)})` : '—'}</td></tr>
        <tr><th>Apertura</th><td>${fecha(ini)} · ${esc(nombreDe(l.creadoPor))}</td></tr>
        <tr><th>Cierre</th><td>${fin ? fecha(fin) + ' · ' + esc(nombreDe(l.cerradoPor)) : 'En curso · FASE DE ' + esc(FASES[l.fase] || l.fase)}</td></tr>
      </table>
      <h2>Fases</h2>
      <table><tr><th>Fase</th><th>Inicio</th><th>Término</th></tr>${fases}</table>
      <h2>Disponibilidad ${fin ? 'al cierre' : 'al momento del informe'}</h2>
      <p>Disponibles: <b>${k.si}</b> · No disponibles: <b>${k.no}</b> · Sin respuesta o vencida: <b>${k.sr}</b> · Total integrantes: <b>${filas.length}</b></p>
      <table><tr><th>Integrante</th><th>Perfil de cordada</th><th>Estado</th><th>Resp.</th></tr>${tablaPersonal}</table>
      <h2>Gerencia</h2>
      <table><tr><th>Función</th><th>Integrante</th><th>Estado</th></tr>${tablaPC}</table>
      <h2>Cordadas ${fin ? 'al cierre' : 'al momento del informe'}</h2>
      ${tablaCordadas}
      ${I.mapas.length ? `<h2>${I.mapas.length > 1 ? 'Imágenes' : 'Imagen'} del lugar</h2>${I.mapas.map((m) => `<img class="mapa-img" src="${esc(m.img)}" alt="Imagen georreferencial del lugar">`).join('')}` : ''}
      <h2>Bitácora de movimientos</h2>
      <table><tr><th>Fecha y hora</th><th>Fase</th><th>Movimiento</th></tr>${bitacora}</table>
      <p class="inf-pie">Generado el ${fecha(I.generado)} por ${esc(S.perfil.nombre)}. Documento de apoyo para la Reunión Posterior al Incidente y el Informe Final del Incidente.</p>
    </article>
  </main>`;
}

// ---------- Fichas médicas (PDF guardado en partes dentro de la base de datos) ----------
const FICHA_MAX = 5 * 1024 * 1024;
const FICHA_PARTE = 800000;
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
const idParte = (i) => String(i).padStart(2, '0');
function tamTexto(b) { return b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }

function leerBase64(archivo) {
  return new Promise((ok, err) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] || '');
    r.onerror = () => err(new Error('No se pudo leer el archivo.'));
    r.readAsDataURL(archivo);
  });
}

async function subirFicha(email, archivo) {
  if (!archivo) return;
  if (archivo.type !== 'application/pdf' && !/\.pdf$/i.test(archivo.name)) throw new Error('La ficha médica debe ser un archivo PDF.');
  if (archivo.size > FICHA_MAX) throw new Error(`El PDF pesa ${tamTexto(archivo.size)}. El máximo es 5 MB.`);
  const n = integrantes().find((x) => x.email === email);
  const previo = S.fichas[email];
  if (previo && !confirm(`¿Reemplazar la ficha médica de ${n ? n.nombre : email}?`)) return;
  const b64 = await leerBase64(archivo);
  const partes = [];
  for (let i = 0; i < b64.length; i += FICHA_PARTE) partes.push(b64.slice(i, i + FICHA_PARTE));
  const b = writeBatch(db);
  partes.forEach((d, i) => b.set(doc(db, 'fichas', email, 'partes', idParte(i)), { d }));
  b.set(doc(db, 'fichasMeta', email), { nombre: archivo.name.slice(0, 120), bytes: archivo.size, partes: partes.length, en: serverTimestamp(), por: S.perfil.nombre });
  await b.commit();
  if (previo && previo.partes > partes.length) {
    const b2 = writeBatch(db);
    for (let i = partes.length; i < previo.partes; i++) b2.delete(doc(db, 'fichas', email, 'partes', idParte(i)));
    await b2.commit();
  }
  S.msg = `Ficha médica de ${n ? nombreCorto(n.nombre) : email} guardada.`;
}

async function eliminarFicha(email) {
  const meta = S.fichas[email];
  if (!meta) return;
  const n = integrantes().find((x) => x.email === email);
  if (!confirm(`¿Eliminar la ficha médica de ${n ? n.nombre : email}? No se puede deshacer.`)) return;
  const b = writeBatch(db);
  for (let i = 0; i < meta.partes; i++) b.delete(doc(db, 'fichas', email, 'partes', idParte(i)));
  b.delete(doc(db, 'fichasMeta', email));
  await b.commit();
  S.msg = 'Ficha médica eliminada.';
}

async function bajarFicha(email) {
  const meta = S.fichas[email];
  if (!meta) throw new Error('Este integrante no tiene ficha médica.');
  const qs = await getDocs(collection(db, 'fichas', email, 'partes'));
  const partes = [];
  qs.forEach((d) => partes.push({ id: d.id, d: d.data().d }));
  partes.sort((a, b) => a.id.localeCompare(b.id));
  if (partes.length < meta.partes) throw new Error('La ficha está incompleta. Vuelve a cargarla.');
  const bin = atob(partes.map((p) => p.d).join(''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function cargarPdfJs() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
  return new Promise((ok, err) => {
    const sc = document.createElement('script');
    sc.src = PDFJS;
    sc.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; ok(window.pdfjsLib); };
    sc.onerror = () => err(new Error('No se pudo cargar el visor de PDF. Revisa tu conexión.'));
    document.head.appendChild(sc);
  });
}

// Visor a pantalla completa, fuera de la app (no se borra al refrescar). Solo LUMED/Admin ven "Descargar".
function cerrarVisor() { const v = document.getElementById('visor'); if (v) v.remove(); document.body.style.overflow = ''; }
async function abrirVisor(email) {
  const n = integrantes().find((x) => x.email === email) || { nombre: email };
  cerrarVisor();
  const v = document.createElement('div');
  v.id = 'visor'; v.setAttribute('role', 'dialog'); v.setAttribute('aria-modal', 'true'); v.setAttribute('aria-label', 'Ficha médica de ' + n.nombre);
  v.innerHTML = `<div class="visor-top"><div><b>FICHA MÉDICA</b><small>${esc(n.nombre)} · confidencial</small></div>
    <div class="visor-acc">${esMedico() ? '<button class="editar" data-v-act="bajar">DESCARGAR</button>' : ''}<button class="editar" data-v-act="cerrar">CERRAR</button></div></div>
    <div class="visor-cuerpo"><p class="suave">Cargando ficha…</p></div>`;
  document.body.appendChild(v); document.body.style.overflow = 'hidden';
  let bytes = null;
  v.addEventListener('click', (e) => {
    const a = e.target.closest('[data-v-act]'); if (!a) return;
    if (a.dataset.vAct === 'cerrar') cerrarVisor();
    if (a.dataset.vAct === 'bajar' && bytes) {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      const link = document.createElement('a');
      link.href = url; link.download = `Ficha medica - ${n.nombre}.pdf`;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  });
  const cuerpo = v.querySelector('.visor-cuerpo');
  try {
    const [datos, lib] = await Promise.all([bajarFicha(email), cargarPdfJs()]);
    bytes = datos;
    const pdf = await lib.getDocument({ data: datos.slice() }).promise;
    cuerpo.innerHTML = '';
    const ancho = Math.min(cuerpo.clientWidth || 360, 900);
    for (let i = 1; i <= pdf.numPages; i++) {
      const pag = await pdf.getPage(i);
      const base = pag.getViewport({ scale: 1 });
      const esc2 = (ancho / base.width) * (window.devicePixelRatio || 1);
      const vp = pag.getViewport({ scale: esc2 });
      const c = document.createElement('canvas');
      c.width = vp.width; c.height = vp.height; c.style.width = '100%';
      c.setAttribute('aria-label', `Página ${i} de ${pdf.numPages}`);
      cuerpo.appendChild(c);
      await pag.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    }
    if (S.llamado && !esMedico()) {
      const b = writeBatch(db);
      evento(b, S.llamado.id, 'ficha', S.llamado.fase, `Ficha médica de ${n.nombre} consultada`);
      b.commit().catch(() => {});
    }
  } catch (e) {
    cuerpo.innerHTML = `<p class="error">${esc(e && e.code === 'permission-denied'
      ? 'No tienes acceso a esta ficha. El Líder solo puede verla mientras el integrante esté disponible en un incidente activo.'
      : errTexto(e))}</p>`;
  }
}

function vistaFichas() {
  const lista = integrantes().slice().sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  const con = lista.filter((n) => S.fichas[n.email]).length;
  return `<main>
    ${avisos()}
    <h3>Fichas médicas</h3>
    <p class="suave">Confidencial. Solo LUMED y Administrador cargan, ven, descargan y eliminan. El Líder solo puede verla mientras el integrante esté disponible en un incidente. PDF de hasta 5 MB.</p>
    <p class="suave">${con} de ${lista.length} integrantes con ficha cargada.</p>
    <ul class="miembros">${lista.map((n) => {
      const m = S.fichas[n.email];
      const f = m && aFecha(m.en);
      return `<li class="miembro">
        <div class="m-top"><div><div class="nom">${esc(n.nombre)}</div>
          <small>${m ? `Ficha cargada · ${esc(tamTexto(m.bytes))}${f ? ' · ' + esc(cuando(f)) : ''}${m.por ? ' · por ' + esc(nombreCorto(m.por)) : ''}` : 'Sin ficha médica'}</small></div></div>
        <div class="dos">
          ${m ? `<button class="neutro" data-act="verFicha" data-v="${esc(n.email)}">VER / DESCARGAR</button>` : ''}
          <label class="boton-archivo">${m ? 'REEMPLAZAR' : 'CARGAR PDF'}<input type="file" accept="application/pdf,.pdf" data-ficha="${esc(n.email)}" class="oculto"></label>
          ${m ? `<button class="eliminar" style="min-height:50px" data-act="eliminarFicha" data-v="${esc(n.email)}">ELIMINAR</button>` : ''}
        </div></li>`;
    }).join('')}</ul>
  </main>`;
}

// ---------- Render ----------
let renderPendiente = false;
function render() {
  const a = document.activeElement;
  if (a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) && $app.contains(a)) { renderPendiente = true; return; }
  renderPendiente = false;
  let html;
  if (!configurado) html = vistaSinConfig();
  else if (S.cargando) html = `${encabezado()}<main><p class="suave">Cargando…</p></main>`;
  else if (!S.user) html = vistaLogin();
  else if (!S.user.emailVerified) html = vistaVerificar();
  else if (S.sinNomina) html = vistaSinNomina();
  else if (!S.perfil) html = `${encabezado()}<main><p class="suave">Cargando…</p>${avisos()}</main>`;
  else if (!S.perfil.activo) html = vistaInactivo();
  else {
    let vista;
    if ((S.tab === 'tablero' || (S.tab === 'estado' && esAdmin())) && esLider()) vista = vistaTablero();
    else if (S.tab === 'informe' && puedeInforme()) vista = vistaInforme();
    else if (S.tab === 'fichas' && esMedico()) vista = vistaFichas();
    else if (S.tab === 'abrir' && esLider()) vista = vistaAbrir();
    else if (S.tab === 'nomina' && puedeEditarNomina()) vista = vistaNomina();
    else if (S.tab === 'resumen' && esGerencia()) vista = vistaResumen();
    else vista = vistaEstado();
    html = encabezado() + pestanas() + vista + (S.tab === 'estado' ? pie() : '');
  }
  // Al redibujar se conserva la posición de lo que se desliza hacia el lado (imágenes y horas del clima).
  const pos = {};
  $app.querySelectorAll('[data-desliza]').forEach((x) => { pos[x.dataset.desliza] = x.scrollLeft; });
  $app.innerHTML = html;
  $app.querySelectorAll('[data-desliza]').forEach((x) => { if (pos[x.dataset.desliza]) x.scrollLeft = pos[x.dataset.desliza]; });
}

// ---------- Eventos ----------
$app.addEventListener('input', (e) => {
  const k = e.target.dataset.bind;
  if (k) {
    S.f[k] = e.target.value;
    if (k === 'nNombre' && SUGERIDO[e.target.value]) {
      S.f.nCargo = SUGERIDO[e.target.value].cargo; S.f.nRol = SUGERIDO[e.target.value].rol;
      const c = document.getElementById('nCargo'); const r = document.getElementById('nRol');
      if (c) c.value = S.f.nCargo; if (r) r.value = S.f.nRol;
    }
  }
});
$app.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.bind) S.f[t.dataset.bind] = t.value;
  if (t.dataset.actChange === 'rol') {
    const email = t.dataset.email;
    accion(() => updateDoc(doc(db, 'nomina', email), { rol: t.value }));
  }
  if (t.dataset.actChange === 'manualPara') { S.manual = { email: t.value, paso: null }; S.err = ''; S.msg = ''; t.blur(); render(); }
  if (t.dataset.actChange === 'cargo') {
    const email = t.dataset.email;
    const ocupado = cargoOcupado(t.value, email);
    if (ocupado) {
      S.err = `La función ${t.value} ya la tiene ${ocupado.nombre}. Cámbiale la función primero.`;
      t.blur(); render();
    } else {
      accion(async () => { await updateDoc(doc(db, 'nomina', email), { cargo: t.value }); S.msg = 'Función actualizada.'; });
    }
  }
  if (t.dataset.actChange === 'cordada') {
    const email = t.dataset.email;
    accion(() => updateDoc(doc(db, 'nomina', email), { cordada: t.value || null }));
  }
  if (t.dataset.ficha) {
    const email = t.dataset.ficha; const archivo = t.files && t.files[0];
    t.blur();
    if (esMedico()) accion(() => subirFicha(email, archivo));
  }
  if (t.dataset.mapa) {
    const archivo = t.files && t.files[0];
    t.blur();
    accion(() => subirMapa(archivo));
  }
  if (t.dataset.foto) {
    const email = t.dataset.foto; const archivo = t.files && t.files[0];
    t.blur();
    accion(() => subirFoto(email, archivo));
  }
});
// Si llegó un cambio mientras se escribía, se dibuja al salir del campo (con margen para no perder un toque).
$app.addEventListener('focusout', () => { setTimeout(() => { if (renderPendiente) render(); }, 350); });

$app.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  const act = b.dataset.act; const v = b.dataset.v;
  switch (act) {
    case 'tab': S.tab = v; S.err = ''; S.msg = ''; render(); break;
    case 'set': S.f[b.dataset.k] = v; render(); break;
    case 'paso': S.paso = v || null; S.err = ''; render(); break;
    case 'filtro': S.filtro = v; render(); break;
    case 'ingresar': accion(() => signInWithEmailAndPassword(auth, S.f.email.trim().toLowerCase(), S.f.clave)); break;
    case 'crear': accion(async () => {
      const c = await createUserWithEmailAndPassword(auth, S.f.email.trim().toLowerCase(), S.f.clave);
      await sendEmailVerification(c.user);
    }); break;
    case 'olvide': accion(async () => {
      if (!S.f.email.trim()) throw new Error('Escribe tu correo arriba y vuelve a tocar "Olvidé mi contraseña".');
      await sendPasswordResetEmail(auth, S.f.email.trim().toLowerCase());
      S.msg = 'Te enviamos un correo para crear una nueva contraseña.';
    }); break;
    case 'reenviar': accion(async () => { await sendEmailVerification(auth.currentUser); S.msg = 'Correo reenviado.'; }); break;
    case 'yaVerifique': accion(async () => {
      await auth.currentUser.reload(); await auth.currentUser.getIdToken(true);
      S.user = auth.currentUser;
      if (S.user.emailVerified) { S.cargando = true; iniciarSesion(); } else S.err = 'Aún no aparece confirmado. Abre el enlace del correo e inténtalo de nuevo.';
    }); break;
    case 'salir': cortarTodo(); signOut(auth); break;
    case 'configAdmin': accion(configurarAdmin); break;
    case 'disponible': S.paso = 'tiempo'; S.f.dDia = ''; S.f.dHora = ''; render(); break;
    case 'noDisponible': accion(() => guardarRespuesta({ estado: 'no' })); break;
    case 'hastaElegido': accion(async () => {
      const { hasta } = hastaElegido();
      if (!hasta) throw new Error('Elige una hora que aún no haya pasado.');
      await guardarRespuesta({ estado: 'si', hasta });
    }); break;
    case 'manualPara': S.manual = { email: S.manual.email === v ? '' : v, paso: null }; S.err = ''; S.msg = ''; render(); break;
    case 'mPaso': S.manual.paso = v || null; render(); break;
    case 'mNo': accion(() => guardarRespuesta({ estado: 'no', para: fichaManual() })); break;
    case 'mHoras': accion(() => { const h = Number(v); return guardarRespuesta({ estado: 'si', hasta: h ? new Date(Date.now() + h * H) : null, para: fichaManual() }); }); break;
    case 'mHoraExacta': accion(() => guardarRespuesta({ estado: 'si', hasta: horaDesde(S.f.horaManual), para: fichaManual() })); break;
    case 'informe': accion(async () => {
      try { await cargarInforme(v); } catch (err) { S.informe = null; S.tab = S.tabPrevio || 'estado'; throw err; }
    }); break;
    case 'msgEditar': S.msgEditar = true; S.f.msgTexto = (S.mensajes[miArea()] || {}).texto || ''; render(); break;
    case 'msgCancelar': S.msgEditar = false; S.f.msgTexto = ''; render(); break;
    case 'msgPublicar': accion(async () => {
      if (!S.f.msgTexto.trim()) throw new Error('Escribe el mensaje.');
      await guardarMensaje(S.f.msgTexto);
    }); break;
    case 'msgEliminar': if (confirm('¿Eliminar el mensaje? Los integrantes dejarán de verlo.')) accion(() => guardarMensaje('')); break;
    case 'eliminarImagen': accion(() => eliminarImagen(v)); break;
    case 'imprimir': window.print(); break;
    case 'eliminarInforme': accion(() => eliminarInforme(v)); break;
    case 'abrirLlamado': accion(abrirLlamado); break;
    case 'fase': accion(() => cambiarFase(v)); break;
    case 'cerrar': accion(cerrarLlamado); break;
    case 'compartir': abrirWhatsApp(mensajeLlamado(S.llamado)); break;
    case 'agregar': accion(guardarIntegrante); break;
    case 'buscarLugar': accion(async () => {
      const q = S.f.lugarQ.trim();
      if (q.length < 3) throw new Error('Escribe al menos 3 letras del lugar.');
      S.lugares = await buscarLugares(q);
      if (!S.lugares.length) S.err = 'No se encontró ese lugar. Prueba con otro nombre o la comuna.';
    }); break;
    case 'elegirLugar': S.f.lugar = S.lugares[Number(v)]; S.lugares = []; S.f.lugarQ = ''; render(); break;
    case 'editarNombre': {
      const n = S.nomina.find((x) => x.email === b.dataset.email);
      if (!n) break;
      const nuevo = (prompt('Nombre completo del integrante:', n.nombre) || '').trim();
      if (nuevo && nuevo !== n.nombre) {
        if (nuevo.length < 2 || nuevo.length > 100) { S.err = 'El nombre debe tener entre 2 y 100 caracteres.'; render(); break; }
        accion(async () => { await updateDoc(doc(db, 'nomina', n.email), { nombre: nuevo }); S.msg = 'Nombre actualizado.'; });
      }
      break;
    }
    case 'impRevisar': if (esAdmin()) accion(async () => revisarImportacion()); break;
    case 'impAplicar': if (esAdmin()) accion(() => aplicarCambios(Number(v))); break;
    case 'impAgregar': if (esAdmin()) accion(importarNuevos); break;
    case 'impCambiar': if (esAdmin()) accion(() => cambiarCorreo(Number(v))); break;
    case 'verFicha': abrirVisor(v); break;
    case 'eliminarFicha': if (esMedico()) accion(() => eliminarFicha(v)); break;
    case 'eliminarUsuario': {
      const n = S.nomina.find((x) => x.email === b.dataset.email);
      if (!n || n.email === S.email) break;
      if (!confirm(`¿Eliminar a ${n.nombre} de la nómina URAC?\n\nYa no podrá ingresar a la app. Sus respuestas en informes anteriores se mantienen. No se puede deshacer.`)) break;
      accion(async () => {
        const b2 = writeBatch(db);
        b2.delete(doc(db, 'nomina', n.email));
        if (S.fotos[n.email]) b2.delete(doc(db, 'fotos', n.email));
        const fm = S.fichas[n.email];
        if (fm && esMedico()) { for (let i = 0; i < fm.partes; i++) b2.delete(doc(db, 'fichas', n.email, 'partes', idParte(i))); b2.delete(doc(db, 'fichasMeta', n.email)); }
        await b2.commit();
        S.msg = `${n.nombre} fue eliminado de la nómina.`;
      });
      break;
    }
  }
});

// Refresca cuentas regresivas y vencimientos cada 30 s.
setInterval(() => { if (S.user && S.perfil) render(); }, 30000);

// ---------- Inicio ----------
if (!configurado) {
  S.cargando = false; render();
} else {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  auth.languageCode = 'es';
  db = getFirestore(app);
  onAuthStateChanged(auth, (user) => {
    cortarTodo();
    S.user = user; S.err = ''; S.msg = ''; S.tab = 'estado'; S.paso = null;
    if (!user) { S.cargando = false; S.perfil = null; return render(); }
    S.email = (user.email || '').toLowerCase();
    if (!user.emailVerified) { S.cargando = false; return render(); }
    S.cargando = true; render();
    iniciarSesion();
  });
}
