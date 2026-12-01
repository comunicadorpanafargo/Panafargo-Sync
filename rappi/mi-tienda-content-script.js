// ============================================================
// rappi/mi-tienda-content-script.js
// ============================================================
// V4 — Automatización directa en Mi Tienda (mitienda.rappi.com.co).
//
// Se ejecuta DENTRO de la pestaña de Mi Tienda, usando la sesión ya
// iniciada por el empleado en su propio navegador. Nunca recibe,
// maneja ni almacena usuario/contraseña de Rappi — solo interactúa
// con el DOM de la página, igual que lo haría el empleado a mano.
//
// Recorrido completo automatizado (HTML real confirmado por el
// usuario, capturado navegando el flujo real una vez):
//   1. "Crea tus productos" (selección) → clic en "Personalizados"
//      selector: [data-cy="products_personalized_button"]
//   2. "Crea productos personalizados" (introducción) → clic en el
//      "Subir plantilla" de navegación (ese SÍ es solo un enlace,
//      no contiene el input real)
//      selector: [data-cy="products_catalog_upload_template_button"]
//   3. "Sube la plantilla" → coloca el .xlsx en el input real y
//      espera a que se habilite "Continuar"
//      input:    [data-cy="products_catalog_upload_file_button"] input
//      continuar:[data-cy="products_catalog_continue_button"]
//   4. "Carga las imágenes y revisa la información" → clic en
//      "¿Prefieres cargar múltiples imágenes a la vez? Cárgalas aquí"
//      (sin data-cy propio, se busca por texto exacto del enlace)
//   5. Drawer de carga masiva de imágenes → coloca el .zip y espera
//      a que se habilite el "Continuar" del drawer (también sin
//      data-cy propio — se busca por texto, acotado al drawer)
//      input: input[type="file"][accept=".zip"]
//   6. Continúa desde el drawer y crea los productos.
//      La asociación es un proceso independiente y no se inicia aquí.
// ============================================================

const SELECTOR_BOTON_PERSONALIZADOS = '[data-cy="products_personalized_button"]';
const SELECTOR_BOTON_IR_A_SUBIR_PLANTILLA = '[data-cy="products_catalog_upload_template_button"]';
const SELECTOR_INPUT_PLANTILLA = '[data-cy="products_catalog_upload_file_button"] input[type="file"]';
const SELECTOR_BOTON_CONTINUAR_PLANTILLA = '[data-cy="products_catalog_continue_button"]';
const SELECTOR_INPUT_ZIP =
  'input.file[type="file"][accept=".zip"], input[type="file"][accept*=".zip"], input[type="file"][accept*="zip"]';
const SELECTOR_DRAWER = "lib-drawer";
const TEXTO_LINK_MULTIPLES_IMAGENES = "Cárgalas aquí";
const TEXTO_TITULO_REVISION_IMAGENES = "Carga las imágenes y revisa la información";
const TEXTO_BOTON_CONTINUAR = "Continuar";
const TEXTO_BOTON_CREAR_PRODUCTOS = "Crear productos";
// ---- Corrida de subida: constantes y estado ----
const CLAVE_CORRIDA_SESSION = "panafargoSync:corrida"; // sobrevive a las recargas de la pestaña
const CLAVE_CORRIDA_STORAGE = "panafargo_corrida"; // espejo para el popup y el reporte
const FASES_TERMINALES = new Set(["completa", "abortada", "incompleta"]);
const MAX_ESPERA_VERIFICACION_MS = 20 * 60 * 1000; // tope total esperando que todo esté completo
const MAX_ESPERA_RED_MS = 15 * 60 * 1000; // tope esperando a que terminen las subidas en curso
const SONDEO_VERIFICACION_MS = 4000;
const RED_QUIETA_MS = 25000; // sin subidas en curso ni actividad => recargar no corta nada
const ESPERA_SIN_TRACKER_MS = 120000; // plan B si no hay lectura de red
const ESPACIO_ENTRE_RECARGAS_MS = 45000;
const MAX_RECARGAS = 8;
const VIGENCIA_CORRIDA_MS = 45 * 60 * 1000;
const ATRIBUTO_RED = "data-panafargo-net";
let datosCorridaActual = null;

const SELECTOR_INPUT_PLANTILLA_ASOCIACION =
  'input.file[type="file"][accept=".csv,.xlsx"], input[type="file"][accept*=".xlsx"]';
const TEXTO_BOTON_ASOCIAR_PRODUCTOS = "Asociar productos";

function esperarBotonHabilitadoConTexto(texto, timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      const el = buscarBotonPorTexto(texto);
      if (el && !el.disabled) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(el);
      }
    }, 300);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

/**
 * Si la pestaña se recargó en medio de una corrida (la recarga solo se
 * hace cuando NO hay subidas en curso, ver intentarRecargaSegura), se
 * retoma aquí: se vuelve a verificar la pantalla y SOLO se crean los
 * productos si todos están completos. Si la página se recargó justo
 * mientras se creaban, NO se vuelve a pulsar "Crear productos".
 */
(async function reanudarCorridaAlCargar() {
  const c = leerCorrida();
  if (!c || FASES_TERMINALES.has(c.fase)) return;
  if (Date.now() - (c.iniciada || 0) > VIGENCIA_CORRIDA_MS) {
    terminarCorrida(c, "abortada", "La corrida anterior caducó (más de 45 min). No se continuó ni se creó nada.", true);
    return;
  }
  if (c.fase === "creando") {
    terminarCorrida(
      c,
      "abortada",
      'La página se recargó mientras se creaban los productos. No se volvió a pulsar "Crear productos"; revisa el estado en Mi Tienda.',
      true
    );
    return;
  }
  await dormir(1500);
  const panel = mostrarProgresoCargaImagenes();
  try {
    await verificarYCrear(c, panel);
  } catch (err) {
    terminarCorrida(c, "abortada", `Fallo inesperado: ${err.message}. No se crearon productos.`, true);
  } finally {
    panel.quitar();
  }
})();

// ---------------- Corrida: estado persistente ----------------

function dormir(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extensionViva() {
  try {
    return Boolean(chrome.runtime?.id);
  } catch (_) {
    return false;
  }
}

function leerCorrida() {
  try {
    return JSON.parse(sessionStorage.getItem(CLAVE_CORRIDA_SESSION) || "null");
  } catch (_) {
    return null;
  }
}

function corridaEnCurso() {
  const c = leerCorrida();
  return Boolean(c && !FASES_TERMINALES.has(c.fase) && Date.now() - (c.iniciada || 0) < VIGENCIA_CORRIDA_MS);
}

function guardarCorrida(c, mensaje) {
  if (mensaje) c.mensaje = mensaje;
  c.actualizada = Date.now();
  try {
    sessionStorage.setItem(CLAVE_CORRIDA_SESSION, JSON.stringify(c));
  } catch (_) {}
  try {
    chrome.storage.local.set({ [CLAVE_CORRIDA_STORAGE]: c });
  } catch (_) {}
}

function anotar(c, texto) {
  if (!c.linea) c.linea = [];
  c.linea.push({ t: new Date().toISOString(), m: texto });
  if (c.linea.length > 200) c.linea.splice(0, c.linea.length - 200);
}

function terminarCorrida(c, fase, mensaje, esError) {
  c.fase = fase;
  c.red = resumenRed() || c.red || null;
  anotar(c, mensaje);
  guardarCorrida(c, mensaje);
  mostrarResultadoFinal(fase === "completa" ? "Productos creados" : "Subida detenida", mensaje, esError);
}

function mostrarResultadoFinal(titulo, detalle, esError) {
  document.getElementById("panafargo-resultado")?.remove();
  const caja = document.createElement("div");
  caja.id = "panafargo-resultado";
  Object.assign(caja.style, {
    position: "fixed",
    right: "16px",
    bottom: "16px",
    zIndex: "2147483647",
    width: "min(440px, calc(100vw - 32px))",
    padding: "16px 18px",
    borderRadius: "10px",
    background: "#fff",
    border: `2px solid ${esError ? "#b02a2a" : "#1e7a34"}`,
    boxShadow: "0 8px 28px rgba(0, 0, 0, 0.25)",
    color: "#222",
    font: "14px/1.45 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    cursor: "pointer",
  });
  const t = document.createElement("div");
  t.style.fontWeight = "600";
  t.textContent = titulo;
  const d = document.createElement("div");
  d.style.marginTop = "4px";
  d.textContent = detalle;
  const x = document.createElement("div");
  x.style.cssText = "margin-top:8px;font-size:12px;color:#666";
  x.textContent = "Clic para cerrar";
  caja.append(t, d, x);
  caja.addEventListener("click", () => caja.remove());
  document.body.appendChild(caja);
}

// ---------------- Lectura de red (ver rappi/net-tracker.js) ----------------

function leerRed() {
  try {
    const raw = document.documentElement.getAttribute(ATRIBUTO_RED);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function resumenRed() {
  const r = leerRed();
  if (!r) return null;
  return {
    enVuelo: r.wEnVuelo,
    escrituras: r.w,
    ok: r.wOk,
    fallidas: r.wFail,
    ultimasFallas: (r.fallas || []).slice(-10),
    ultimosEventos: (r.eventos || []).slice(-40),
  };
}

function detalleRed(r) {
  if (!r) return "Sin lectura de red; se usa una espera conservadora.";
  return `Subidas detectadas: ${r.ok} ok, ${r.fallidas} con error, ${r.enVuelo} en curso.`;
}

/**
 * Espera a que no haya subidas en curso NI actividad reciente. Solo
 * entonces es seguro recargar sin cortar imágenes que sigan subiendo.
 */
async function esperarRedQuieta(maxMs, alTick) {
  const inicio = Date.now();
  while (Date.now() - inicio < maxMs) {
    if (!extensionViva()) return { quieta: false };
    const r = leerRed();
    const ahora = Date.now();
    const quieta = r
      ? r.wEnVuelo === 0 && ahora - r.ultimaActividad >= RED_QUIETA_MS
      : ahora - inicio >= ESPERA_SIN_TRACKER_MS;
    if (alTick) alTick(resumenRed());
    if (quieta) return { quieta: true, sinTracker: !r };
    await dormir(1000);
  }
  return { quieta: false };
}

function redQuietaAhora(desde) {
  const r = leerRed();
  return r ? r.wEnVuelo === 0 && Date.now() - r.ultimaActividad >= RED_QUIETA_MS : Date.now() - desde >= ESPERA_SIN_TRACKER_MS;
}

function recargarParaRefrescar(c, motivo) {
  c.recargas = (c.recargas || 0) + 1;
  c.ultimaRecarga = Date.now();
  c.red = resumenRed();
  anotar(c, `${motivo} (recarga ${c.recargas}/${MAX_RECARGAS})`);
  guardarCorrida(c, `${motivo} (recarga ${c.recargas}/${MAX_RECARGAS})`);
  setTimeout(() => location.reload(), 300);
}

/** Recarga SOLO si las subidas terminaron. Devuelve true si programó la recarga. */
async function intentarRecargaSegura(c, panel) {
  if ((c.recargas || 0) >= MAX_RECARGAS) return false;
  if (Date.now() - (c.ultimaRecarga || 0) < ESPACIO_ENTRE_RECARGAS_MS) return false;
  const q = await esperarRedQuieta(MAX_ESPERA_RED_MS, (r) =>
    panel.actualizar("Esperando a que terminen las subidas de imágenes", `${detalleRed(r)} No se recarga ni se crea nada hasta que terminen.`)
  );
  if (!q.quieta) return false;
  recargarParaRefrescar(c, "Las subidas terminaron; recargando Mi Tienda para ver el estado real");
  return true;
}

// ---------------- Inspección de la pantalla de revisión ----------------

function escaparRegex(t) {
  return t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// El SKU debe aparecer como "palabra completa": 10495 no coincide con 10495-1.
function regexSku(sku) {
  return new RegExp(`(^|[^0-9A-Za-z-])${escaparRegex(String(sku))}($|[^0-9A-Za-z-])`);
}

function elementoVisible(el) {
  return Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
}

function dentroDeNuestraUI(el) {
  return Boolean(el.closest("#panafargo-resultado") || el.closest(SELECTOR_DRAWER));
}

function encontrarElementoConSku(re) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const nodo = walker.currentNode;
    const padre = nodo.parentElement;
    if (!padre || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(padre.tagName)) continue;
    if (dentroDeNuestraUI(padre)) continue;
    if (re.test(nodo.nodeValue || "") && elementoVisible(padre)) return padre;
  }
  for (const campo of document.querySelectorAll("input, textarea")) {
    if (re.test(campo.value || "") && elementoVisible(campo) && !dentroDeNuestraUI(campo)) return campo;
  }
  return null;
}

// La "fila" del producto es el ancestro más grande que contiene su SKU pero ningún otro SKU del lote.
function localizarFila(el, otrosRe) {
  const candidata = el.closest("tr, [role='row'], mat-row, li");
  if (candidata && !otrosRe.some((re) => re.test(candidata.textContent || ""))) return candidata;
  let fila = el;
  for (let i = 0; i < 8; i++) {
    const padre = fila.parentElement;
    if (!padre || padre === document.body || padre.tagName === "MAIN") break;
    if (otrosRe.length === 0 && i >= 3) break;
    if (otrosRe.some((re) => re.test(padre.textContent || ""))) break;
    fila = padre;
  }
  return fila;
}

const PATRON_IMAGEN_VACIA = /placeholder|default|no[-_]?image|sin[-_]?imagen|empty/i;

function filaTieneImagen(fila) {
  const hayMiniatura = Array.from(fila.querySelectorAll("img")).some(
    (img) => img.complete && img.naturalWidth > 1 && !PATRON_IMAGEN_VACIA.test(img.currentSrc || img.src || "")
  );
  if (hayMiniatura) return true;
  for (const el of fila.querySelectorAll("*")) {
    const fondo = getComputedStyle(el).backgroundImage;
    if (fondo && fondo.startsWith("url(") && !PATRON_IMAGEN_VACIA.test(fondo)) return true;
  }
  return false;
}

function filaTieneError(fila) {
  const texto = normalizarTexto(fila.textContent);
  if (/sin imagen|falta(n)? (la )?imagen|imagen obligatoria|imagen no (encontrada|cargada)|no se (pudo|encontro)|error|invalid/.test(texto)) {
    return true;
  }
  return Array.from(fila.querySelectorAll(".ng-invalid, [class*='error']")).some(elementoVisible);
}

/** @returns {Array<{sku, encontrado, tieneImagen, conError}>} un resultado por producto esperado */
function inspeccionarRevision(productos) {
  const regexes = productos.map((p) => regexSku(p.sku));
  return productos.map((p, i) => {
    const el = encontrarElementoConSku(regexes[i]);
    if (!el) return { sku: p.sku, encontrado: false, tieneImagen: false, conError: false };
    const fila = localizarFila(el, regexes.filter((_, j) => j !== i));
    return { sku: p.sku, encontrado: true, tieneImagen: filaTieneImagen(fila), conError: filaTieneError(fila) };
  });
}

function productoCompleto(s) {
  return s.encontrado && s.tieneImagen && !s.conError;
}

function describirFaltantes(estado) {
  return estado
    .filter((s) => !productoCompleto(s))
    .map((s) => `${s.sku} (${!s.encontrado ? "no aparece" : s.conError ? "con error" : "sin imagen"})`)
    .join(", ");
}

chrome.runtime.onMessage.addListener((mensaje, _sender, sendResponse) => {
  if (mensaje?.tipo === "RAPPI_LIMPIAR_SESION") {
    const cargaEnCurso = corridaEnCurso();
    if (!cargaEnCurso) sessionStorage.removeItem(CLAVE_CORRIDA_SESSION);
    sendResponse({ ok: true, cargaEnCurso });
    return;
  }

  if (mensaje?.tipo === "RAPPI_ESTADO_CORRIDA") {
    sendResponse({ ok: true, enCurso: corridaEnCurso(), corrida: leerCorrida() });
    return;
  }

  if (mensaje?.tipo === "RAPPI_SUBIR_LOTE") {
    ejecutarSubida(mensaje)
      .then((resultado) => sendResponse({ ok: true, ...resultado }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // indica respuesta asíncrona
  }

  if (mensaje?.tipo === "RAPPI_SUBIR_PLANTILLA_ASOCIACION_AHORA") {
    subirPlantillaAsociacionYaGenerada(mensaje.archivoBase64, mensaje.archivoNombre)
      .then((resultado) => sendResponse({ ok: true, ...resultado }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

/**
 * Sube un archivo de asociación YA ARMADO (el usuario lo subió tal
 * cual desde el popup) directo al input de "Subir plantilla" de
 * asociación de la pantalla actual — no rellena nada, no hace
 * matching por SKU, asume que el archivo ya viene listo. Pensado para
 * cuando la pestaña ya está parada en esa pantalla (manual o
 * reintento), sin pasar por todo el flujo de creación de productos.
 */
async function subirPlantillaAsociacionYaGenerada(archivoBase64, archivoNombre) {
  const input = await esperarSelector(SELECTOR_INPUT_PLANTILLA_ASOCIACION, 15000);
  if (!input) {
    throw new Error(
      'No encontré el input de "Subir plantilla" de asociación en esta pestaña. Verifica que estés parado en esa pantalla.'
    );
  }

  const archivo = base64AArchivo(
    archivoBase64,
    archivoNombre || `asociacion_${Date.now()}.xlsx`,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  asignarArchivosAInput(input, [archivo]);

  const botonAsociarFinal = await esperarBotonHabilitadoConTexto(TEXTO_BOTON_ASOCIAR_PRODUCTOS, 120000);
  if (!botonAsociarFinal) {
    return {
      mensaje:
        'La plantilla se cargó, pero "Asociar productos" no se habilitó en 2 minutos. Revisa el archivo en Mi Tienda.',
    };
  }
  return { mensaje: 'Plantilla lista. Revisa los datos y pulsa "Asociar productos" en Mi Tienda para finalizar.' };
}

async function ejecutarSubida({ xlsxBase64, xlsxNombre, imagenesZipBase64, imagenesZipNombre, productos, corridaId }) {
  datosCorridaActual = { productos, corridaId };
  let etapa = "inicio";
  try {
    etapa = "plantilla";
    return await ejecutarSubidaPorEtapas(
      { xlsxBase64, xlsxNombre, imagenesZipBase64, imagenesZipNombre },
      (nombreEtapa) => { etapa = nombreEtapa; }
    );
  } catch (err) {
    throw new Error(`Fallo en la etapa ${etapa}: ${err.message}`);
  }
}

async function ejecutarSubidaPorEtapas(
  { xlsxBase64, xlsxNombre, imagenesZipBase64, imagenesZipNombre },
  establecerEtapa
) {
  if (corridaEnCurso()) {
    throw new Error("Ya hay una subida en curso en esta pestaña. Espera a que termine (o cierra la pestaña de Mi Tienda para cancelarla).");
  }
  if (normalizarTexto(document.body?.innerText).includes("pagina no encontrada")) {
    throw new Error(
      'La pestaña de Mi Tienda ya estaba mostrando "página no encontrada" (residuo de un intento anterior) antes de empezar. Recarga esa pestaña (F5) y vuelve a intentar.'
    );
  }

  const estadoInicial = await esperarEstadoDelFlujo(20000);
  if (estadoInicial?.tipo === "imagenes") {
    establecerEtapa("continuar_desde_revision");
    return subirImagenes(
      imagenesZipBase64,
      imagenesZipNombre,
      establecerEtapa,
      estadoInicial.enlace,
      estadoInicial.inputZip
    );
  }

  if (estadoInicial?.tipo !== "plantilla") {
    throw new Error(
      "Mi Tienda no terminó de cargar la pantalla de plantilla ni la pantalla de imágenes. Recarga la pestaña e intenta nuevamente."
    );
  }

  // ---- Paso 1: "Crea tus productos" → elegir "Personalizados" ----
  const botonPersonalizados = document.querySelector(SELECTOR_BOTON_PERSONALIZADOS);
  if (botonPersonalizados) {
    botonPersonalizados.click();
    await esperarSelector(`${SELECTOR_BOTON_IR_A_SUBIR_PLANTILLA}, ${SELECTOR_INPUT_PLANTILLA}`, 10000);
  }

  // ---- Paso 2: pantalla de introducción → navegar a la real ----
  let inputPlantilla = document.querySelector(SELECTOR_INPUT_PLANTILLA);
  if (!inputPlantilla) {
    const botonIrASubir = document.querySelector(SELECTOR_BOTON_IR_A_SUBIR_PLANTILLA);
    if (botonIrASubir) {
      botonIrASubir.click();
      inputPlantilla = await esperarSelector(SELECTOR_INPUT_PLANTILLA, 10000);
    }
  }
  if (!inputPlantilla) {
    throw new Error(
      'No se encontró el formulario de carga de la plantilla. Verifica que estés dentro de Mi Tienda → Productos → creación por lotes.'
    );
  }

  // ---- Paso 3: subir la plantilla .xlsx y esperar "Continuar" ----
  const archivoXlsx = base64AArchivo(
    xlsxBase64,
    xlsxNombre,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  asignarArchivosAInput(inputPlantilla, [archivoXlsx]);

  const resultadoEsperaPlantilla = await esperarContinuarPlantillaOAvance(60000);
  if (!resultadoEsperaPlantilla) {
    return {
      paso: "plantilla_subida_sin_continuar",
      mensaje:
        'Se subió la plantilla, pero el botón "Continuar" no se habilitó en 60s ni la pantalla avanzó a la carga de imágenes. Revisa manualmente si el archivo es válido.',
    };
  }
  if (resultadoEsperaPlantilla.tipo === "boton") {
    resultadoEsperaPlantilla.el.click();
  }
  // Si resultadoEsperaPlantilla.tipo === "avanzo", Rappi ya pasó solo a
  // la pantalla de imágenes (sin necesidad de un clic en "Continuar")
  // y no hace falta hacer nada más aquí.

  return subirImagenes(imagenesZipBase64, imagenesZipNombre, establecerEtapa);
}

function detectarEstadoDelFlujo() {
  const enlace = buscarElementoPorTexto("a, button, [role='button']", TEXTO_LINK_MULTIPLES_IMAGENES);
  const inputZip = document.querySelector(SELECTOR_INPUT_ZIP);
  const tituloRevision = buscarElementoPorTexto("h1, h2, h3, p", TEXTO_TITULO_REVISION_IMAGENES);
  if (enlace || inputZip || tituloRevision) return { tipo: "imagenes", enlace, inputZip };

  if (document.querySelector(SELECTOR_INPUT_PLANTILLA) || document.querySelector(SELECTOR_BOTON_PERSONALIZADOS)) {
    return { tipo: "plantilla" };
  }
  return null;
}

function esperarEstadoDelFlujo(timeoutMs) {
  return new Promise((resolve) => {
    const revisar = () => detectarEstadoDelFlujo();
    const estadoInicial = revisar();
    if (estadoInicial) return resolve(estadoInicial);

    const intervalo = setInterval(() => {
      const estado = revisar();
      if (estado) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(estado);
      }
    }, 200);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

async function subirImagenes(
  imagenesZipBase64,
  imagenesZipNombre,
  establecerEtapa,
  enlaceInicial = null,
  inputInicial = null
) {
  // ---- Paso 4: pantalla de revisión → abrir carga múltiple de imágenes ----
  establecerEtapa("abrir_carga_de_imagenes");
  const linkMultiples = enlaceInicial || await esperarElementoPorTexto(
    "a, button, [role='button']",
    TEXTO_LINK_MULTIPLES_IMAGENES,
    15000
  );
  let inputZip = inputInicial;
  if (!inputZip && linkMultiples) {
    linkMultiples.click();
    inputZip = await esperarSelector(SELECTOR_INPUT_ZIP, 15000);
  }
  if (!inputZip) {
    return {
      paso: "imagenes_formulario_no_encontrado",
      mensaje:
        'La plantilla sí fue procesada, pero no apareció el formulario de imágenes masivas (.zip). Revisa la pantalla de imágenes en Mi Tienda.',
    };
  }

  // ---- Paso 5: subir el .zip y esperar "Continuar" del drawer ----
  establecerEtapa("asignar_zip");
  const archivoZip = base64AArchivo(imagenesZipBase64, imagenesZipNombre, "application/zip");
  asignarArchivosAInput(inputZip, [archivoZip]);
  const archivoAsignado = await esperarArchivosAsignados(inputZip, 5000);
  if (!archivoAsignado) {
    return {
      paso: "zip_no_asignado",
      mensaje: "Mi Tienda no detectó el archivo ZIP de imágenes. Intenta nuevamente desde el enlace Cárgalas aquí.",
    };
  }

  // ---- Paso 5b: la corrida sigue en segundo plano ----
  // Ya NO se espera aquí con un contador fijo: se crea el estado de la
  // corrida y se responde al popup; el seguimiento (espera real, verificación
  // y creación) corre aparte y sobrevive a recargas de la pestaña.
  establecerEtapa("seguimiento");
  const datos = datosCorridaActual || {};
  const corrida = {
    id: datos.corridaId || `corrida_${Date.now()}`,
    fase: "subiendo_imagenes",
    iniciada: Date.now(),
    productos: datos.productos || [],
    recargas: 0,
    linea: [],
  };
  anotar(corrida, "ZIP entregado a Mi Tienda.");
  guardarCorrida(corrida, "ZIP entregado a Mi Tienda. Esperando a que Rappi procese todas las imágenes…");

  if (corrida.productos.length === 0) {
    const mensaje =
      "La extensión no recibió la lista de productos esperados, así que no puede verificar el lote. No se creó nada.";
    terminarCorrida(corrida, "abortada", mensaje, true);
    return { paso: "sin_lista_de_productos", mensaje };
  }

  seguirCorridaTrasZip(corrida).catch((err) =>
    terminarCorrida(corrida, "abortada", `Fallo inesperado: ${err.message}. No se crearon productos.`, true)
  );
  return {
    paso: "corrida_iniciada",
    mensaje:
      "ZIP entregado. La extensión espera a que TODAS las imágenes y productos estén completos antes de crear nada; el avance aparece aquí.",
  };
}

function mostrarProgresoCargaImagenes() {
  const overlay = document.createElement("div");
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    zIndex: "2147483647",
    display: "grid",
    placeItems: "center",
    padding: "20px",
    background: "rgba(15, 23, 42, 0.28)",
    pointerEvents: "none",
  });

  const tarjeta = document.createElement("div");
  Object.assign(tarjeta.style, {
    width: "min(520px, calc(100vw - 40px))",
    padding: "24px",
    border: "1px solid #d8dee8",
    borderRadius: "10px",
    background: "#fff",
    boxShadow: "0 8px 28px rgba(0, 0, 0, 0.25)",
    color: "#222",
    font: "16px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    textAlign: "center",
  });

  const titulo = document.createElement("div");
  titulo.textContent = "Cargando imágenes para crear productos";
  titulo.style.fontWeight = "600";

  const detalle = document.createElement("div");
  detalle.textContent = "Rappi está procesando las imágenes. Esta operación puede tardar varios minutos.";
  detalle.style.margin = "6px 0 18px";

  const pista = document.createElement("div");
  Object.assign(pista.style, {
    height: "20px",
    overflow: "hidden",
    borderRadius: "999px",
    background: "#e5e7eb",
  });
  pista.setAttribute("role", "progressbar");
  pista.setAttribute("aria-label", "Rappi está procesando las imágenes");
  pista.setAttribute("aria-valuetext", "Procesando imágenes");

  const progreso = document.createElement("div");
  Object.assign(progreso.style, {
    width: "38%",
    height: "100%",
    borderRadius: "inherit",
    background: "#2c7be5",
  });
  pista.appendChild(progreso);
  tarjeta.append(titulo, detalle, pista);
  overlay.appendChild(tarjeta);
  document.body.appendChild(overlay);

  const animacion = progreso.animate(
    [{ transform: "translateX(-110%)" }, { transform: "translateX(270%)" }],
    { duration: 1300, iterations: Infinity, easing: "ease-in-out" }
  );

  return {
    actualizar(nuevoTitulo, nuevoDetalle) {
      titulo.textContent = nuevoTitulo;
      detalle.textContent = nuevoDetalle;
    },
    quitar() {
      animacion.cancel();
      overlay.remove();
    },
  };
}

async function continuarDrawer() {
  const drawer = Array.from(document.querySelectorAll(SELECTOR_DRAWER)).find((elemento) => elemento.offsetParent !== null);
  if (!drawer) return;
  const botonContinuar = await esperarBotonContinuarDrawer(drawer, 120000);
  if (!botonContinuar) {
    throw new Error('Las imágenes se procesaron, pero "Continuar" no se habilitó en el panel de carga.');
  }
  botonContinuar.click();
  await dormir(1500);
}

/**
 * Sigue la corrida después de entregar el ZIP. Reemplaza al contador fijo
 * de 1 minuto: espera señales reales y nunca crea sin verificar.
 */
async function seguirCorridaTrasZip(c) {
  const panel = mostrarProgresoCargaImagenes();
  try {
    c.fase = "subiendo_imagenes";
    const r = await esperarResultadoProcesamientoZip(10 * 60 * 1000);
    c.traza = describirTraza(r);
    anotar(c, `Resultado de la espera del ZIP: ${r.estado} a los ${r.segundos}s. ${c.traza}`);

    if (r.estado === "error_rappi") {
      terminarCorrida(c, "abortada", `Rappi rechazó el ZIP (peso/formato) a los ${r.segundos}s. No se creó nada. ${c.traza}`, true);
      return;
    }
    if (r.estado === "exito") {
      panel.actualizar("Imágenes procesadas", "Continuando para verificar el lote completo.");
      await continuarDrawer();
    } else if (r.estado === "pagina_404") {
      // Falla visual conocida de Mi Tienda: la vista se rompe pero las subidas
      // siguen. NO se recarga a ciegas: primero se espera a que terminen.
      anotar(c, 'Mi Tienda mostró "página no encontrada"; se espera a que terminen las subidas antes de recargar.');
      if (await intentarRecargaSegura(c, panel)) return; // la corrida se retoma tras la recarga
    }
    // "timeout" o recarga no posible: igual se verifica; nada se crea sin pasar la verificación.
    await verificarYCrear(c, panel);
  } finally {
    panel.quitar();
  }
}

/**
 * Compuerta de seguridad: solo pulsa "Crear productos" cuando TODOS los
 * productos esperados aparecen en pantalla, con imagen y sin error. Si
 * no se logra en el tiempo máximo, se detiene sin crear nada.
 */
async function verificarYCrear(c, panel) {
  const total = c.productos.length;
  if (total === 0) {
    terminarCorrida(c, "abortada", "No hay lista de productos esperados; no se puede verificar. No se creó nada.", true);
    return;
  }
  const inicio = c.inicioVerificacion || (c.inicioVerificacion = Date.now());
  c.fase = "verificando";
  guardarCorrida(c, "Verificando que todos los productos y sus imágenes estén completos en Mi Tienda…");
  let estables = 0;
  let sinRastro = 0;

  while (Date.now() - inicio < MAX_ESPERA_VERIFICACION_MS) {
    if (!extensionViva()) return;
    const texto = normalizarTexto(document.body?.innerText);

    if (texto.includes("pagina no encontrada")) {
      estables = 0;
      if (await intentarRecargaSegura(c, panel)) return;
      await dormir(SONDEO_VERIFICACION_MS);
      continue;
    }
    if (texto.includes("verifica que el peso de cada imagen")) {
      terminarCorrida(c, "abortada", "Rappi rechazó imágenes por peso/formato. No se crearon productos.", true);
      return;
    }

    const estado = inspeccionarRevision(c.productos);
    c.estadoSku = estado;
    const completos = estado.filter(productoCompleto).length;
    panel.actualizar(
      `Verificando productos: ${completos} de ${total} completos`,
      `${detalleRed(resumenRed())} No se creará nada hasta que estén todos.`
    );

    if (completos === total) {
      estables++;
      if (estables >= 2) {
        const resultado = await crearProductosVerificado(c, panel);
        if (resultado === "terminado") return;
        estables = 0;
      }
      await dormir(2000);
      continue;
    }
    estables = 0;

    // Si Mi Tienda volvió al inicio del flujo, los productos ya no están en pantalla.
    if (!estado.some((s) => s.encontrado) && detectarEstadoDelFlujo()?.tipo === "plantilla") {
      sinRastro++;
      if (sinRastro * SONDEO_VERIFICACION_MS >= 30000) {
        terminarCorrida(
          c,
          "abortada",
          "Mi Tienda volvió al inicio del flujo y los productos ya no están en pantalla. No se creó nada; revisa Mi Tienda.",
          true
        );
        return;
      }
    } else {
      sinRastro = 0;
    }

    // Trae el estado real del servidor, pero solo si no hay subidas en curso.
    if (
      (c.recargas || 0) < MAX_RECARGAS &&
      Date.now() - (c.ultimaRecarga || 0) >= ESPACIO_ENTRE_RECARGAS_MS &&
      redQuietaAhora(inicio)
    ) {
      recargarParaRefrescar(c, `Faltan por completar: ${describirFaltantes(estado)}; se refresca el estado`);
      return;
    }
    await dormir(SONDEO_VERIFICACION_MS);
  }

  const faltan = describirFaltantes(c.estadoSku || inspeccionarRevision(c.productos));
  terminarCorrida(
    c,
    "abortada",
    `No se creó ningún producto: pasaron ${Math.round(MAX_ESPERA_VERIFICACION_MS / 60000)} min y siguen incompletos: ${faltan}. Revisa Mi Tienda; si todo se ve bien, puedes pulsar "Crear productos" a mano.`,
    true
  );
}

/** Lee "Creaste N productos" de la pantalla; null si no aparece. */
function leerConteoCreados() {
  const m = normalizarTexto(document.body?.innerText).match(/creaste\s+(\d+)\s+producto/);
  return m ? Number(m[1]) : null;
}

/** Sondea el conteo hasta que alcance el total o se agote el tiempo; devuelve el mayor valor visto. */
async function esperarConteoCreados(total, timeoutMs) {
  const inicio = Date.now();
  let maximo = null;
  while (Date.now() - inicio < timeoutMs) {
    const n = leerConteoCreados();
    if (n !== null && (maximo === null || n > maximo)) maximo = n;
    if (maximo !== null && maximo >= total) break;
    await dormir(500);
  }
  return maximo;
}


/** Pulsa "Crear productos" (solo con la verificación aprobada) y confirma el conteo que reporta Rappi. */
async function crearProductosVerificado(c, panel) {
  const total = c.productos.length;
  const boton = await esperarBotonHabilitadoConTexto(TEXTO_BOTON_CREAR_PRODUCTOS, 60000);
  if (!boton) {
    anotar(c, '"Crear productos" no está habilitado todavía.');
    return "reintentar";
  }
  // Última comprobación justo antes del clic: la pantalla pudo cambiar.
  if (!inspeccionarRevision(c.productos).every(productoCompleto)) return "reintentar";
  const red = leerRed();
  if (red && red.wEnVuelo > 0) return "reintentar";

  c.fase = "creando";
  panel.actualizar("Creando productos en Rappi", "Todos los productos y sus imágenes están completos.");
  guardarCorrida(c, `Verificados ${total} de ${total}. Pulsando "Crear productos"…`);
  boton.click();

  const pantalla = await esperarBotonPorTexto(TEXTO_BOTON_ASOCIAR_PRODUCTOS, 180000);
  if (!pantalla) {
    terminarCorrida(
      c,
      "abortada",
      'Se pulsó "Crear productos" pero Mi Tienda no confirmó que terminó. Revisa su estado; no se reintentó y la asociación no se inició.',
      true
    );
    return "terminado";
  }
  // El contador de Rappi ("Creaste N productos") puede mostrar 0 un instante y
  // actualizarse después: se espera a que llegue al total (o se estabilice).
  panel.actualizar("Confirmando con Rappi", "Esperando el conteo final de productos creados.");
  const creados = await esperarConteoCreados(total, 30000);
  c.creadosRappi = creados;
  if (creados !== null && creados > 0 && creados < total) {
    terminarCorrida(
      c,
      "incompleta",
      `Rappi reportó ${creados} de ${total} productos creados. Revisa cuáles faltan en Mi Tienda; la asociación queda pendiente.`,
      true
    );
  } else if (creados === null || creados === 0) {
    terminarCorrida(
      c,
      "completa",
      `Se pulsó "Crear productos" con los ${total} verificados, pero Rappi no mostró un conteo confiable (${creados === 0 ? "marcó 0" : "sin conteo"}). Confirma en Mi Tienda cuántos quedaron; la asociación queda pendiente.`,
      false
    );
  } else {
    terminarCorrida(
      c,
      "completa",
      `Rappi creó ${creados} de ${total} productos. La asociación queda pendiente para que la hagas por separado.`,
      false
    );
  }
  return "terminado";
}

function normalizarTexto(t) {
  return (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function describirTraza(r) {
  const prog = r.progresos.length
    ? "Progreso observado: " + r.progresos.map((p) => `${p.pct} (${p.segundos}s)`).join(" → ") + "."
    : "No se observó ninguna barra de progreso.";
  const url = r.cambioUrl
    ? ` La URL cambió a ${r.cambioUrl.url} a los ${r.cambioUrl.segundos}s.`
    : " La URL no cambió.";
  return prog + url;
}

/**
 * Sondea la pantalla cada 500 ms hasta ver: éxito ("Carpeta cargada con
 * éxito" / "Procesamiento completado"), error de Rappi (peso/formato),
 * página 404, o agotar el tiempo. Registra porcentajes y cambios de URL.
 */
function esperarResultadoProcesamientoZip(timeoutMs) {
  return new Promise((resolve) => {
    const inicio = Date.now();
    const urlInicial = location.href;
    let cambioUrl = null;
    const progresos = [];

    const terminar = (estado) => {
      clearInterval(intervalo);
      clearTimeout(timer);
      resolve({ estado, segundos: Math.round((Date.now() - inicio) / 1000), cambioUrl, progresos });
    };

    const intervalo = setInterval(() => {
      const segundos = Math.round((Date.now() - inicio) / 1000);
      if (!cambioUrl && location.href !== urlInicial) cambioUrl = { url: location.href, segundos };

      const pct = Array.from(document.querySelectorAll(".progress-bar-title"))
        .map((e) => e.textContent.trim())
        .filter(Boolean)
        .join(" / ");
      if (pct && progresos[progresos.length - 1]?.pct !== pct) progresos.push({ pct, segundos });

      const texto = normalizarTexto(document.body?.innerText);
      if (texto.includes("pagina no encontrada")) return terminar("pagina_404");
      if (texto.includes("carpeta cargada con exito") || texto.includes("procesamiento completado")) {
        return terminar("exito");
      }
      if (texto.includes("verifica que el peso de cada imagen")) return terminar("error_rappi");
    }, 500);

    const timer = setTimeout(() => terminar("timeout"), timeoutMs);
  });
}

// ---------------- Utilidades de archivos ----------------

function base64AArchivo(base64, nombre, tipoMime) {
  const binario = atob(base64);
  const buffer = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) buffer[i] = binario.charCodeAt(i);
  return new File([buffer], nombre, { type: tipoMime, lastModified: Date.now() });
}

function asignarArchivosAInput(input, archivos) {
  const dt = new DataTransfer();
  archivos.forEach((a) => dt.items.add(a));
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set;
  if (setter) {
    setter.call(input, dt.files);
  } else {
    input.files = dt.files;
  }
  // Solo se dispara "change" — igual que una selección real de archivo
  // en el navegador. Antes también se disparaban "input" y un focus()
  // previo; si el manejador de Rappi no es idempotente, procesar el
  // mismo archivo dos veces podía dejar su estado interno roto casi
  // al instante (consistente con el crash a 1s, sin cambio de URL,
  // que se observó en pruebas).
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function esperarArchivosAsignados(input, timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      if (input.files?.length > 0 && input.files[0].size > 0) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(input.files[0]);
      }
    }, 100);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

// ---------------- Búsqueda de elementos por texto ----------------

function buscarElementoPorTexto(selector, texto, ambito) {
  const elementos = (ambito || document).querySelectorAll(selector);
  for (const el of elementos) {
    // El mismo texto puede aparecer en botones de pasos anteriores que
    // Angular no elimina del DOM, solo oculta. offsetParent === null
    // es una forma simple y barata de detectar "no visible" (display:
    // none, o un ancestro oculto) y así no hacer clic en un botón de
    // una pantalla ya superada.
    if (el.offsetParent === null) continue;
    if (el.textContent && el.textContent.trim().includes(texto)) return el;
  }
  return null;
}

function buscarBotonPorTextoEnAmbito(ambito, texto) {
  const directo = buscarElementoPorTexto("button, [role='button']", texto, ambito);
  if (directo) return directo;
  // A veces el texto vive en un <span> hijo del botón real.
  const span = buscarElementoPorTexto("span", texto, ambito);
  return span ? span.closest("button, [role='button']") : null;
}

function buscarBotonContinuarDrawer(ambito) {
  const botones = ambito.querySelectorAll("button");
  return Array.from(botones).find((boton) => {
    const texto = (boton.textContent || "").trim();
    return boton.offsetParent !== null && texto.includes(TEXTO_BOTON_CONTINUAR) && !boton.disabled;
  }) || null;
}

function esperarBotonContinuarDrawer(drawer, timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      const boton = buscarBotonContinuarDrawer(drawer);
      if (boton) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(boton);
      }
    }, 300);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

function buscarBotonPorTexto(texto) {
  return buscarBotonPorTextoEnAmbito(document, texto);
}

// ---------------- Esperas (MutationObserver / polling) ----------------

function esperarSelector(selector, timeoutMs) {
  return new Promise((resolve) => {
    const existente = document.querySelector(selector);
    if (existente) return resolve(existente);

    const observer = new MutationObserver(() => {
      const encontrado = document.querySelector(selector);
      if (encontrado) {
        observer.disconnect();
        resolve(encontrado);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
  });
}

function esperarElementoPorTexto(selector, texto, timeoutMs) {
  return new Promise((resolve) => {
    const existente = buscarElementoPorTexto(selector, texto);
    if (existente) return resolve(existente);

    const observer = new MutationObserver(() => {
      const encontrado = buscarElementoPorTexto(selector, texto);
      if (encontrado) {
        observer.disconnect();
        resolve(encontrado);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
  });
}

function esperarBotonPorTexto(texto, timeoutMs) {
  return new Promise((resolve) => {
    const existente = buscarBotonPorTexto(texto);
    if (existente) return resolve(existente);

    const observer = new MutationObserver(() => {
      const encontrado = buscarBotonPorTexto(texto);
      if (encontrado) {
        observer.disconnect();
        resolve(encontrado);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
  });
}

function esperarBotonHabilitadoConTexto(texto, timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      const boton = buscarBotonPorTexto(texto);
      if (boton && !boton.disabled) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(boton);
      }
    }, 300);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

/**
 * Espera a que un elemento (por selector) exista Y no esté deshabilitado
 * (propiedad .disabled), sondeando cada 300ms — más confiable que un
 * MutationObserver de atributos cuando Angular controla el estado
 * mediante bindings.
 */
/**
 * Espera a que se habilite "Continuar" en la pantalla de la
 * plantilla, O a que la pantalla ya haya avanzado sola a la de
 * imágenes (Rappi a veces salta directo sin un clic explícito, y en
 * ese caso el botón de la plantilla desaparece del DOM antes de que
 * lo alcancemos a ver habilitado).
 */
function esperarContinuarPlantillaOAvance(timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      const boton = document.querySelector(SELECTOR_BOTON_CONTINUAR_PLANTILLA);
      if (boton && !boton.disabled) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve({ tipo: "boton", el: boton });
        return;
      }
      const estado = detectarEstadoDelFlujo();
      if (estado?.tipo === "imagenes") {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve({ tipo: "avanzo" });
      }
    }, 300);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

function esperarBotonHabilitado(selector, timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      const el = document.querySelector(selector);
      if (el && !el.disabled) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(el);
      }
    }, 300);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}

/** Igual que esperarBotonHabilitado, pero buscando por texto dentro de un ámbito. */
function esperarBotonHabilitadoPorTexto(ambito, texto, timeoutMs) {
  return new Promise((resolve) => {
    const intervalo = setInterval(() => {
      const el = ambito.querySelector(SELECTOR_DRAWER)
        ? buscarBotonContinuarDrawer(ambito)
        : buscarBotonPorTextoEnAmbito(ambito, texto);
      if (el && !el.disabled) {
        clearInterval(intervalo);
        clearTimeout(timer);
        resolve(el);
      }
    }, 300);
    const timer = setTimeout(() => {
      clearInterval(intervalo);
      resolve(null);
    }, timeoutMs);
  });
}
