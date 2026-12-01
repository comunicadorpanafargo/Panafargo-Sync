// ============================================================
// rappi/net-tracker.js
// ============================================================
// Se inyecta en el mundo "MAIN" de Mi Tienda (document_start) para
// poder ver las subidas reales que hace la propia página de Rappi
// (fetch / XMLHttpRequest). No modifica ninguna petición: solo
// cuenta cuántas escrituras (subida de imágenes, creación, etc.)
// siguen en curso, cuántas terminaron bien y cuántas fallaron.
//
// El content script (mundo aislado) lee el resultado desde el
// atributo data-panafargo-net de <html>. Sirve para dos cosas:
//   1. NUNCA recargar la pestaña mientras haya subidas en curso
//      (recargar a ciegas cortaba las imágenes que seguían subiendo).
//   2. Dejar evidencia: cuántas subidas hubo y cuáles fallaron.
// Solo se guarda host + ruta de cada URL (sin parámetros/tokens).
// ============================================================
(() => {
  if (window.__panafargoNetInstalado) return;
  window.__panafargoNetInstalado = true;

  const ATRIBUTO = "data-panafargo-net";
  const TELEMETRIA = /sentry|datadog|segment|amplitude|google-analytics|googletagmanager|doubleclick|facebook|hotjar|clarity\.ms|newrelic|rudderstack|mixpanel|braze|appsflyer|branch\.io|intercom|fullstory|logrocket|clevertap/i;
  const RUTA_RELEVANTE = /image|imagen|upload|file|media|asset|bulk|catalog|product|zip|s3|storage|blob/i;

  const S = { w: 0, wOk: 0, wFail: 0, wEnVuelo: 0, ultimaActividad: Date.now(), eventos: [], fallas: [] };
  let programado = false;

  function publicar() {
    if (programado) return;
    programado = true;
    setTimeout(() => {
      programado = false;
      const raiz = document.documentElement;
      if (!raiz) return publicar();
      try {
        raiz.setAttribute(
          ATRIBUTO,
          JSON.stringify({
            w: S.w, wOk: S.wOk, wFail: S.wFail, wEnVuelo: S.wEnVuelo,
            ultimaActividad: S.ultimaActividad, fallas: S.fallas, eventos: S.eventos,
          })
        );
      } catch (_) {}
    }, 200);
  }

  function limpiarUrl(u) {
    try {
      const x = new URL(String(u), location.href);
      return (x.host + x.pathname).slice(0, 140);
    } catch (_) {
      return String(u).slice(0, 140);
    }
  }

  function describirCuerpo(body) {
    try {
      if (body == null) return { bytes: 0, binario: false };
      if (typeof body === "string") return { bytes: body.length, binario: false };
      if (body instanceof Blob) return { bytes: body.size, binario: true };
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return { bytes: body.byteLength, binario: true };
      if (body instanceof FormData) {
        let bytes = 0;
        let binario = false;
        for (const [, v] of body.entries()) {
          if (v instanceof Blob) { bytes += v.size; binario = true; } else bytes += String(v).length;
        }
        return { bytes, binario };
      }
      if (body instanceof URLSearchParams) return { bytes: body.toString().length, binario: false };
    } catch (_) {}
    return { bytes: 0, binario: false };
  }

  function esRelevante(metodo, url, cuerpo) {
    if (metodo === "GET" || metodo === "HEAD" || metodo === "OPTIONS") return false;
    if (TELEMETRIA.test(url)) return false;
    return cuerpo.binario || cuerpo.bytes > 4000 || RUTA_RELEVANTE.test(url);
  }

  function iniciar(metodo, url, cuerpo) {
    const rel = esRelevante(metodo, String(url), cuerpo);
    const info = { m: metodo, u: limpiarUrl(url), b: cuerpo.bytes, rel, t0: Date.now() };
    if (rel) {
      S.w++;
      S.wEnVuelo++;
      S.ultimaActividad = Date.now();
      publicar();
    }
    return info;
  }

  function terminar(info, status, error) {
    if (!info.rel) return;
    S.wEnVuelo = Math.max(0, S.wEnVuelo - 1);
    S.ultimaActividad = Date.now();
    if (status >= 200 && status < 400) {
      S.wOk++;
    } else {
      S.wFail++;
      S.fallas.push({ m: info.m, u: info.u, s: status, e: error, t: Date.now() });
      if (S.fallas.length > 30) S.fallas.shift();
    }
    S.eventos.push({ m: info.m, u: info.u, s: status, b: info.b, d: Date.now() - info.t0 });
    if (S.eventos.length > 200) S.eventos.shift();
    publicar();
  }

  const fetchOriginal = window.fetch;
  if (typeof fetchOriginal === "function") {
    window.fetch = function (input, init) {
      let info = null;
      try {
        const esRequest = typeof Request !== "undefined" && input instanceof Request;
        const metodo = String((init && init.method) || (esRequest ? input.method : "GET")).toUpperCase();
        const url = esRequest ? input.url : input;
        info = iniciar(metodo, url, describirCuerpo(init && init.body));
      } catch (_) {}
      const promesa = fetchOriginal.apply(this, arguments);
      if (!info) return promesa;
      return promesa.then(
        (respuesta) => { terminar(info, respuesta.status); return respuesta; },
        (error) => { terminar(info, 0, String((error && error.message) || error)); throw error; }
      );
    };
  }

  const abrirOriginal = XMLHttpRequest.prototype.open;
  const enviarOriginal = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (metodo, url) {
    try { this.__pfg = { m: String(metodo || "GET").toUpperCase(), u: String(url) }; } catch (_) {}
    return abrirOriginal.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (cuerpo) {
    try {
      const meta = this.__pfg;
      if (meta) {
        const info = iniciar(meta.m, meta.u, describirCuerpo(cuerpo));
        let cerrado = false;
        this.addEventListener("loadend", () => {
          if (cerrado) return;
          cerrado = true;
          terminar(info, this.status || 0, this.status ? undefined : "sin respuesta");
        });
      }
    } catch (_) {}
    return enviarOriginal.apply(this, arguments);
  };

  publicar();
})();
