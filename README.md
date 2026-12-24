# Monitor Hidrológico — Río Paraguay (DMH)

Página estática para seguir los niveles diarios y el historial del río Paraguay a partir de los datos públicos de la Dirección de Meteorología e Hidrología (DMH - DINAC).

- **Sitio en vivo (GitHub Pages):** https://martino1972.github.io/monitor-rio-paraguay/
- **Fuente oficial de datos:** https://www.meteorologia.gov.py/nivel-rio/indexconvencional.php

## Estructura del repositorio

```text
.
├── index.html                           # Interfaz web del monitor
├── assets/
│   ├── styles.css                       # Estilos responsivos (escritorio/móvil, tema claro/oscuro)
│   └── app.js                           # Detector de dispositivo, gráficos SVG 1:1 e interactividad
├── data/
│   └── datos_rio_paraguay.json          # Base de datos (estaciones, cotas y series históricas)
├── scripts/
│   └── actualizar_dmh.py                # Script en Python 3 (sin dependencias externas) para actualizar el JSON
└── .github/
    └── workflows/
        └── actualizar-dmh.yml           # Actualización automática diaria en GitHub Actions
```

## Uso local

Para abrir la página en tu computadora sin bloqueos de lectura de archivos del navegador (CORS):

```bash
python3 -m http.server 8000
```

Luego abrí `http://localhost:8000` en el navegador.

## Actualización de datos

- **Automática:** el flujo `.github/workflows/actualizar-dmh.yml` corre cada 3 horas desde las 09:00 hora de Paraguay (09:00, 12:00, 15:00, 18:00, 21:00, 00:00, 03:00 y 06:00 UTC−3) y solo guarda un commit si hay cambios reales en la DMH. También puede ejecutarse manualmente desde la pestaña **Actions** de GitHub.
- **Manual (local):**

```bash
python3 scripts/actualizar_dmh.py
```
