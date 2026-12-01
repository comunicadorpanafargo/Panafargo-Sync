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

  function leer(nodos) {
    let texto = "";
    function salto(forzado = false) {
      texto = texto.replace(/[ \t]+$/, "");
      if (forzado || (texto && !texto.endsWith("\n"))) texto += "\n";
    }
    for (const nodo of nodos) {
      if (nodo.nodeType === 3) {
        texto += nodo.nodeValue.replace(/[ \t\f\r\n\u00a0]+/g, " ");
        continue;
      }
      if (nodo.nodeType !== 1) continue;
      const etiqueta = nodo.localName.toLowerCase();
      if (omitir.has(etiqueta)) continue;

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
  return limpio || null;
}
