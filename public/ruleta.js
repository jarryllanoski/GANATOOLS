const Ruleta = (() => {
  const GIRO_MS = 8000;
  const PAUSA_GANADOR_MS = 5500;
  const PAUSA_SUPLENTE_MS = 3500;
  const VUELTAS = 7;
  const MAX_ETIQUETAS = 72;
  const TIC_MIN_MS = 45;
  const COLORES = [
    { fondo: '#4f8ef7', texto: '#ffffff' },
    { fondo: '#1f2a44', texto: '#ffffff' },
    { fondo: '#eab308', texto: '#111111' },
    { fondo: '#2c2c44', texto: '#ffffff' },
  ];
  const DOS_PI = Math.PI * 2;
  const ARRIBA = -Math.PI / 2;

  const escaparHtml = (texto) =>
    String(texto ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const modulo = (a, n) => ((a % n) + n) % n;
  const frenado = (p) => 1 - Math.pow(1 - p, 4);

  const indicesPagados = (snap) => {
    const lista = [];
    for (let i = 0; i < String(snap || '').length; i++) if (snap[i] === '1') lista.push(i);
    return lista;
  };

  const desfaseDentroDelGajo = (numero, k) => ((((numero + 1) * 7919 + k * 104729) % 1000) / 1000 - 0.5) * 0.6;

  function etapas(resultado) {
    const lista = [];
    let pozo = indicesPagados(resultado.snap);
    let inicio = resultado.inicio || 0;
    resultado.picks.forEach((pick, k) => {
      const esGanador = k < resultado.g;
      const indice = pozo.indexOf(pick.n);
      const gajo = DOS_PI / Math.max(1, pozo.length);
      const anguloFinal = DOS_PI * VUELTAS + (DOS_PI - (indice + 0.5 + desfaseDentroDelGajo(pick.n, k)) * gajo);
      const pausa = esGanador ? PAUSA_GANADOR_MS : PAUSA_SUPLENTE_MS;
      lista.push({ k, pick, esGanador, pozo, gajo, anguloFinal, inicio, paraEn: inicio + GIRO_MS, fin: inicio + GIRO_MS + pausa });
      pozo = pozo.filter((n) => n !== pick.n);
      inicio += GIRO_MS + pausa;
    });
    return lista;
  }

  const finDelSorteo = (resultado) => {
    if (!resultado || !resultado.inicio) return 0;
    const lista = etapas(resultado);
    return lista.length ? lista[lista.length - 1].fin : resultado.inicio;
  };

  function prepararLienzo(lienzo, lado) {
    const densidad = Math.min(window.devicePixelRatio || 1, 2);
    lienzo.width = Math.round(lado * densidad);
    lienzo.height = Math.round(lado * densidad);
    lienzo.style.width = `${lado}px`;
    lienzo.style.height = `${lado}px`;
    const ctx = lienzo.getContext('2d');
    ctx.setTransform(densidad, 0, 0, densidad, 0, 0);
    return ctx;
  }

  function dibujarRueda(ctx, lado, etiquetas, angulo) {
    const radio = lado / 2 - 4;
    const centro = lado / 2;
    const gajo = DOS_PI / Math.max(1, etiquetas.length);
    ctx.clearRect(0, 0, lado, lado);
    ctx.save();
    ctx.translate(centro, centro);
    etiquetas.forEach((texto, i) => {
      const color = COLORES[etiquetas.length % COLORES.length === 1 && i === etiquetas.length - 1 && i > 0 ? 2 : i % COLORES.length];
      const desde = ARRIBA + i * gajo + angulo;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, radio, desde, desde + gajo);
      ctx.closePath();
      ctx.fillStyle = color.fondo;
      ctx.fill();
      if (etiquetas.length <= MAX_ETIQUETAS) {
        ctx.save();
        ctx.rotate(desde + gajo / 2);
        ctx.fillStyle = color.texto;
        ctx.font = `700 ${Math.max(9, Math.min(18, radio * gajo * 0.55))}px Arial, sans-serif`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(texto, radio - 8, 0);
        ctx.restore();
      }
    });
    ctx.beginPath();
    ctx.arc(0, 0, radio, 0, DOS_PI);
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.restore();
  }

  const indiceBajoLaFlecha = (angulo, cantidad) => Math.floor(modulo(-angulo, DOS_PI) / (DOS_PI / Math.max(1, cantidad))) % Math.max(1, cantidad);

  let estilosListos = false;
  function ponerEstilos() {
    if (estilosListos) return;
    estilosListos = true;
    const estilo = document.createElement('style');
    estilo.textContent = `
      .rl-capa { position: fixed; inset: 0; z-index: 900; display: flex; align-items: flex-start; justify-content: center; padding: 16px; background: radial-gradient(900px 600px at 50% 30%, #1c2333, #080810 70%); color: #f0f0f8; text-align: center; overflow: auto; }
      .rl-caja { margin: auto; width: 100%; max-width: 560px; display: flex; flex-direction: column; align-items: center; gap: 10px; }
      .rl-envivo { font-size: 12px; font-weight: 800; letter-spacing: 2px; color: #f87171; }
      .rl-titulo { font-size: clamp(16px, 4vw, 24px); font-weight: 800; }
      .rl-puesto { font-size: clamp(18px, 5vw, 30px); font-weight: 800; color: #eab308; min-height: 1.3em; }
      .rl-rueda { position: relative; }
      .rl-rueda canvas { display: block; border-radius: 50%; box-shadow: 0 10px 40px rgba(0, 0, 0, .5); }
      .rl-flecha { position: absolute; top: -6px; left: 50%; width: 0; height: 0; transform: translateX(-50%); border-left: 16px solid transparent; border-right: 16px solid transparent; border-top: 30px solid #f87171; filter: drop-shadow(0 2px 3px rgba(0, 0, 0, .6)); }
      .rl-centro { position: absolute; left: 50%; top: 50%; width: 36%; aspect-ratio: 1; transform: translate(-50%, -50%); border-radius: 50%; background: #080810; border: 4px solid #ffffff; display: flex; flex-direction: column; align-items: center; justify-content: center; }
      .rl-centro small { font-size: 10px; letter-spacing: 2px; color: #7c8494; }
      .rl-centro b { font-size: clamp(26px, 9vw, 54px); line-height: 1; font-variant-numeric: tabular-nums; }
      .rl-centro.gano { border-color: #22c55e; box-shadow: 0 0 0 6px rgba(34, 197, 94, .35); }
      .rl-centro.gano b { color: #22c55e; }
      .rl-estado { font-size: 15px; color: #7c8494; min-height: 1.4em; }
      .rl-nombre { font-size: clamp(20px, 6vw, 34px); font-weight: 800; min-height: 1.3em; opacity: 0; transform: translateY(8px); transition: opacity .25s, transform .25s; }
      .rl-nombre.ver { opacity: 1; transform: none; }
      .rl-lista { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
      .rl-lista span { padding: 4px 10px; border-radius: 999px; background: #13131f; border: 1px solid #2c2c44; font-size: 13px; }
      .rl-cerrar { position: absolute; top: 12px; right: 12px; width: 40px; height: 40px; border-radius: 50%; border: 1px solid #2c2c44; background: #13131f; color: #f0f0f8; font-size: 18px; cursor: pointer; }
      .rl-boton { margin-top: 6px; padding: 12px 22px; border: 0; border-radius: 12px; background: #4f8ef7; color: #ffffff; font-size: 16px; font-weight: 800; cursor: pointer; }
      .rl-quieta { display: flex; align-items: center; gap: 14px; }
      .rl-quieta canvas { flex: none; border-radius: 50%; animation: rl-vuelta 40s linear infinite; }
      @keyframes rl-vuelta { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) { .rl-quieta canvas { animation: none; } .rl-nombre { transition: none; } }`;
    document.head.appendChild(estilo);
  }

  function quieta(contenedor, etiquetas, lado = 96) {
    ponerEstilos();
    const lienzo = document.createElement('canvas');
    contenedor.prepend(lienzo);
    dibujarRueda(prepararLienzo(lienzo, lado), lado, etiquetas.length ? etiquetas : [''], 0);
    return lienzo;
  }

  function reproducir({ resultado, formatear, titulo = '', premios = [], reloj = () => Date.now(), sonar = () => {}, celebrar = () => {}, pantallaCompleta = false, textoFinal = 'Ver resultado' }) {
    ponerEstilos();
    const lista = etapas(resultado);
    if (!lista.length) return Promise.resolve();
    const capa = document.createElement('div');
    capa.className = 'rl-capa';
    capa.setAttribute('role', 'dialog');
    capa.setAttribute('aria-label', 'Sorteo en vivo');
    capa.innerHTML = `
      <button class="rl-cerrar" type="button" aria-label="Cerrar" title="Cerrar">✕</button>
      <div class="rl-caja">
        <p class="rl-envivo">● SORTEO EN VIVO</p>
        <p class="rl-titulo">${escaparHtml(titulo)}</p>
        <p class="rl-puesto"></p>
        <div class="rl-rueda"><canvas></canvas><div class="rl-flecha"></div><div class="rl-centro"><small>NÚMERO</small><b>—</b></div></div>
        <p class="rl-estado" aria-live="polite"></p>
        <p class="rl-nombre" aria-live="polite"></p>
        <div class="rl-lista"></div>
      </div>`;
    document.body.appendChild(capa);
    if (pantallaCompleta) capa.requestFullscreen?.().catch(() => {});
    const lado = Math.round(Math.min(window.innerWidth * 0.86, window.innerHeight * 0.52, 460));
    const ctx = prepararLienzo(capa.querySelector('canvas'), lado);
    const puesto = capa.querySelector('.rl-puesto');
    const centro = capa.querySelector('.rl-centro');
    const numero = centro.querySelector('b');
    const estado = capa.querySelector('.rl-estado');
    const nombre = capa.querySelector('.rl-nombre');
    const listaGanadores = capa.querySelector('.rl-lista');
    const etiquetasDe = (etapa) => etapa.pozo.map((n) => formatear(n));
    const puestoDe = (etapa) => (etapa.esGanador ? `🏆 ${etapa.k + 1}° premio${premios[etapa.k] ? ` · ${premios[etapa.k]}` : ''}` : `🎗️ Suplente ${etapa.k - resultado.g + 1}`);

    return new Promise((terminar) => {
      let etapaDibujada = -1;
      let etiquetas = [];
      let ultimoIndice = -1;
      let ultimoTic = 0;
      const celebradas = new Set();
      let cuadro = 0;
      let cerrado = false;

      const cerrar = () => {
        if (cerrado) return;
        cerrado = true;
        cancelAnimationFrame(cuadro);
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        capa.remove();
        terminar();
      };
      capa.querySelector('.rl-cerrar').onclick = cerrar;

      const mostrarLista = (hasta) => {
        listaGanadores.innerHTML = lista
          .filter((e) => e.k < hasta)
          .map((e) => `<span>${e.esGanador ? '🏆' : '🎗️'} ${escaparHtml(formatear(e.pick.n))} · ${escaparHtml(e.pick.nom || '')}</span>`)
          .join('');
      };

      const cuadroSiguiente = () => {
        if (cerrado) return;
        const ahora = reloj();
        const primera = lista[0];
        if (ahora < primera.inicio) {
          if (etapaDibujada !== 0) {
            etapaDibujada = 0;
            etiquetas = etiquetasDe(primera);
            puesto.textContent = puestoDe(primera);
          }
          dibujarRueda(ctx, lado, etiquetas, 0);
          estado.textContent = `Empieza en ${Math.ceil((primera.inicio - ahora) / 1000)}…`;
          cuadro = requestAnimationFrame(cuadroSiguiente);
          return;
        }
        const etapa = lista.find((e) => ahora < e.fin);
        if (!etapa) {
          const ultima = lista[lista.length - 1];
          dibujarRueda(ctx, lado, etiquetasDe(ultima), ultima.anguloFinal);
          puesto.textContent = '🎉 ¡Sorteo terminado!';
          estado.textContent = '';
          nombre.classList.remove('ver');
          mostrarLista(lista.length);
          centro.classList.add('gano');
          if (!capa.querySelector('.rl-boton')) {
            const boton = document.createElement('button');
            boton.type = 'button';
            boton.className = 'rl-boton';
            boton.textContent = textoFinal;
            boton.onclick = cerrar;
            capa.querySelector('.rl-caja').appendChild(boton);
          }
          return;
        }
        if (etapaDibujada !== etapa.k) {
          etapaDibujada = etapa.k;
          etiquetas = etiquetasDe(etapa);
          puesto.textContent = puestoDe(etapa);
          nombre.classList.remove('ver');
          nombre.textContent = '';
          centro.classList.remove('gano');
          mostrarLista(etapa.k);
        }
        const avance = Math.min(1, Math.max(0, (ahora - etapa.inicio) / GIRO_MS));
        const angulo = etapa.anguloFinal * frenado(avance);
        dibujarRueda(ctx, lado, etiquetas, angulo);
        const indice = indiceBajoLaFlecha(angulo, etiquetas.length);
        numero.textContent = etiquetas[indice] ?? '—';
        if (avance < 1) {
          estado.textContent = 'Girando…';
          if (indice !== ultimoIndice && ahora - ultimoTic > TIC_MIN_MS) {
            sonar('tic');
            ultimoTic = ahora;
          }
          ultimoIndice = indice;
        } else {
          numero.textContent = formatear(etapa.pick.n);
          centro.classList.add('gano');
          estado.textContent = etapa.esGanador ? '¡Tenemos ganador!' : 'Suplente elegido';
          nombre.textContent = etapa.pick.nom || '';
          nombre.classList.add('ver');
          if (!celebradas.has(etapa.k)) {
            celebradas.add(etapa.k);
            sonar(etapa.esGanador ? 'premio' : 'exito');
            if (etapa.esGanador) celebrar(capa);
          }
        }
        cuadro = requestAnimationFrame(cuadroSiguiente);
      };
      cuadro = requestAnimationFrame(cuadroSiguiente);
    });
  }

  return { reproducir, quieta, etapas, finDelSorteo, indicesPagados, indiceBajoLaFlecha, GIRO_MS };
})();
