# Media FFmpeg Service

API REST para almacenamiento permanente y procesamiento multimedia asíncrono con FFmpeg, MongoDB/GridFS y BullMQ.

## Requisitos

- Node.js 22+
- MongoDB
- Redis

## Configuración

Copiar `.env.example` a `.env` y ajustar los valores de entorno.

`API_KEYS` es obligatorio: el servicio no arranca sin al menos una key de 32 caracteres o más. Acepta varias keys separadas por coma para rotarlas sin cortar el servicio (agregar la nueva, actualizar los clientes y después quitar la anterior). Para generar una:

```bash
openssl rand -hex 32
```

Todas las rutas, excepto `GET /api/v1/health`, requieren la key en `x-api-key: <key>` o en `Authorization: Bearer <key>`.

### Directorio temporal

`TMP_DIR` guarda las subidas en curso y los archivos de trabajo de FFmpeg. En Docker es el volumen en disco `media_tmp`. Un job necesita libre unas 3 veces el tamaño del archivo de origen; si no hay espacio, falla de inmediato con `INSUFFICIENT_TMP_SPACE`.

Al arrancar, el servicio borra de `TMP_DIR` lo que tenga más de `TMP_CLEANUP_MAX_AGE_HOURS` horas (6 por defecto), por ejemplo restos de un reinicio forzado. Solo limpia un directorio vacío o marcado como propio (archivo `.media-ffmpeg-service-tmp`); si `TMP_DIR` ya tiene otros archivos, solo muestra un aviso.

## Comandos

```bash
npm install
npm run dev
npm run lint
npm test
```

## Rutas principales

Todas las rutas están bajo `/api/v1`.

- `POST /media/upload`
- `GET /media`
- `GET /media/:mediaId`
- `GET /media/:mediaId/metadata`
- `POST /media/:mediaId/metadata/extract`
- `POST /media/:mediaId/validate`
- `GET /media/:mediaId/download`
- `GET /media/:mediaId/artifacts`
- `DELETE /media/:mediaId`
- `DELETE /media/:mediaId?includeArtifacts=true`
- `POST /audio/:mediaId/transcode`
- `POST /audio/:mediaId/chunk`
- `POST /audio/:mediaId/normalize`
- `POST /audio/:mediaId/remove-silence`
- `POST /video/:mediaId/extract-audio`
- `POST /video/:mediaId/transcode`
- `POST /video/:mediaId/compress`
- `POST /video/:mediaId/split`
- `POST /video/:mediaId/extract-frames`
- `POST /video/:mediaId/detect-scenes`
- `POST /video/:mediaId/generate-thumbnails`
- `POST /jobs`
- `GET /jobs`
- `GET /jobs/:jobId`
- `POST /jobs/:jobId/cancel`
- `POST /jobs/:jobId/retry`
- `GET /artifacts/:artifactId/download`
- `DELETE /artifacts/:artifactId`
- `DELETE /artifacts/:artifactId?includeChildren=true`
- `POST /artifacts/:artifactId/audio/chunk`
- `POST /artifacts/:artifactId/audio/transcode`
- `POST /artifacts/:artifactId/audio/normalize`
- `POST /artifacts/:artifactId/audio/remove-silence`
- `POST /artifacts/:artifactId/video/extract-frames`
- `POST /artifacts/:artifactId/video/extract-audio`

## Documentación

- Contrato OpenAPI: `docs/openapi.yaml`
- Formatos y opciones multimedia: `docs/media-formats.md`
