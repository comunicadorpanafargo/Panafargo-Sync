/**
 * La ficha se prepara en el popup de la extensión. Un template inerte
 * permite leer el texto y las entidades sin insertar el HTML en la página.
 * Rappi admite saltos LF en la celda de descripción del Excel.
 */
export function limpiarHtml(html) {
  if (typeof html !== "string" || !html.trim()) return null;

  const plantilla = document.createElement("template");
  plantilla.innerHTML = html;
  const raiz = plantilla.content;
  const bloques = new Set([
    "p", "div", "section", "article", "header", "footer", "blockquote",
    "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "figure", "figcaption",
  ]);
  const omitir = new Set(["script", "style", "template", "noscript"]);
  let nivelCasosDeUso = 0;
  let seccionFinalizada = false;

  function leer(nodos) {
    let texto = "";
    function salto(forzado = false) {
      texto = texto.replace(/[ \t]+$/, "");
      if (forzado || (texto && !texto.endsWith("\n"))) texto += "\n";
    }
    for (const nodo of nodos) {
      if (seccionFinalizada) break;
      if (nodo.nodeType === 3) {
        texto += nodo.nodeValue.replace(/[ \t\f\r\n\u00a0]+/g, " ");
        continue;
      }
      if (nodo.nodeType !== 1) continue;
      const etiqueta = nodo.localName.toLowerCase();
      if (omitir.has(etiqueta)) continue;
      const encabezado = /^h([1-6])$/.exec(etiqueta);
      if (encabezado) {
        const nivel = Number(encabezado[1]);
        if (esCasosDeUso(nodo.textContent)) {
          nivelCasosDeUso = nivel;
        } else if (nivelCasosDeUso && nivel <= nivelCasosDeUso) {
          seccionFinalizada = true;
          break;
        }
      }

      if (etiqueta === "br" || etiqueta === "hr") {
        salto(true);
      } else if (etiqueta === "ul" || etiqueta === "ol") {
        const items = Array.from(nodo.children).filter(hijo => hijo.localName.toLowerCase() === "li");
        const paso = nodo.hasAttribute("reversed") ? -1 : 1;
        let numero = nodo.hasAttribute("start") ? Number(nodo.getAttribute("start")) : (paso === -1 ? items.length : 1);
        for (const item of items) {
          salto();
          if (item.hasAttribute("value")) numero = Number(item.getAttribute("value"));
          const marca = etiqueta === "ol" && Number.isInteger(numero) ? numero + ". " : "- ";
          texto += marca + leer(item.childNodes).trim();
          numero += paso;
        }
        salto();
      } else if (etiqueta === "tr") {
        salto();
        texto += Array.from(nodo.cells || nodo.children, celda => leer(celda.childNodes).trim()).join(" | ");
        salto();
      } else if (etiqueta === "pre") {
        salto();
        texto += nodo.textContent;
        salto();
      } else {
        const bloque = bloques.has(etiqueta);
        if (bloque) salto();
        texto += leer(nodo.childNodes);
        if (bloque) salto();
      }
    }
    return texto;
  }

  const texto = raiz.querySelector("*") ? leer(raiz.childNodes) : Array.from(raiz.childNodes, nodo => nodo.nodeType === 3 ? nodo.nodeValue : "").join("");
  const limpio = texto
    .replace(/(?:_x005f)?_x000d_/gi, "\r")
    .replace(/(?:_x005f)?_x000a_/gi, "\n")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cortarDespuesDeCasos(limpio);
}

function esCasosDeUso(titulo) {
  return /^casos\s+de\s+uso\s*[:,.]?$/i.test(titulo.trim());
}

function cortarDespuesDeCasos(texto) {
  const lineas = texto.split("\n");
  let nivelCasosMarkdown = 0;
  for (const [indice, linea] of lineas.entries()) {
    const encabezado = /^(#{1,6})[ \t]+(.+)$/.exec(linea.trim());
    const titulo = encabezado ? encabezado[2] : linea.trim();
    if (/^historia\s+(?:de\s+la\s+marca|del\s+producto)(?:\s*[:,.]\s*.*)?$/i.test(titulo)) {
      return lineas.slice(0, indice).join("\n").trim() || null;
    }
    if (encabezado) {
      const nivel = encabezado[1].length;
      if (esCasosDeUso(titulo)) {
        nivelCasosMarkdown = nivel;
      } else if (nivelCasosMarkdown && nivel <= nivelCasosMarkdown) {
        return lineas.slice(0, indice).join("\n").trim() || null;
      }
    }
  }
  return texto || null;
}
