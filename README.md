# Horarios de Barcelona Transporte

Dos veces al día, una tarea de GitHub Actions descarga los horarios abiertos de Barcelona, los
convierte al formato de la app, los revisa y, si han cambiado, los publica en la versión `horarios`
de este repositorio:

- **Bus**: autobuses de TMB y autobuses metropolitanos (AMB).
- **Tren**: Metro de TMB, FGC, TRAM (Trambaix y Trambesòs) y Rodalies de Catalunya (Renfe).

Ficheros publicados:

- `horarios.json`: hasta qué fecha llega cada red, su versión y los avisos de la revisión.
- `emt.json.gz` (bus), `metro.json.gz` (trenes): los horarios comprimidos.

La app los descarga sola, también en segundo plano con la app cerrada.

Si la revisión encuentra algo raro (una línea sin viajes, una línea que desaparece, muchos menos
viajes que antes, datos que caducan), abre una incidencia.

Datos: TMB (copia pública de Mobility Database), Àrea Metropolitana de Barcelona, FGC (CC BY 4.0),
TRAM Barcelona y Renfe (datos abiertos), explotados por esta app. Proyecto no oficial.
