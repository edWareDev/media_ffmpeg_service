import express from 'express';
import helmet from 'helmet';
import { env } from '../config/env.js';
import { connectMongoDB } from './infrastructure/services/mongoDB.client.js';
import { startMediaWorker } from './workers/mediaWorker.js';
import { mediaRouter } from './adapters/routers/mediaRouter.js';
import { audioRouter } from './adapters/routers/audioRouter.js';
import { videoRouter } from './adapters/routers/videoRouter.js';
import { jobsRouter } from './adapters/routers/jobsRouter.js';
import { artifactsRouter } from './adapters/routers/artifactsRouter.js';
import { healthRouter } from './adapters/routers/healthRouter.js';
import { apiKeyMiddleware } from './adapters/web/middlewares/apiKeyMiddleware.js';
import { routeNotFoundMiddleware } from './adapters/web/middlewares/routeNotFoundMiddleware.js';
import { errorMiddleware } from './adapters/web/middlewares/errorMiddleware.js';
import { cleanStaleTmpEntries, ensureTmpDir } from './utils/fileSystem.js';

export const app = express();

app.use(helmet());
app.use('/api/v1', healthRouter);
// Authenticate before parsing bodies or accepting uploads; only the health check stays public.
app.use('/api/v1', apiKeyMiddleware);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.use('/api/v1/media', mediaRouter);
app.use('/api/v1/audio', audioRouter);
app.use('/api/v1/video', videoRouter);
app.use('/api/v1/jobs', jobsRouter);
app.use('/api/v1/artifacts', artifactsRouter);

app.use(routeNotFoundMiddleware);
app.use(errorMiddleware);

// Best-effort housekeeping: a cleanup failure is logged and never blocks startup.
const cleanTmpDirOnStartup = async () => {
    try {
        const cleanup = await cleanStaleTmpEntries({ maxAgeMs: env.TMP_CLEANUP_MAX_AGE_HOURS * 60 * 60 * 1000 });
        if (!cleanup.owned) {
            console.warn(`TMP_DIR ${env.TMP_DIR} no está vacío ni marcado como propio: no se limpiarán entradas viejas. Vaciarlo una vez para habilitar la limpieza.`);
        } else if (cleanup.removed > 0 || cleanup.failed > 0) {
            console.info(`Limpieza de TMP_DIR: ${cleanup.removed} entradas viejas eliminadas, ${cleanup.failed} no se pudieron eliminar.`);
        }
    } catch (error) {
        console.warn(`No se pudo limpiar TMP_DIR al arrancar: ${error.code || error.message}`);
    }
};

const start = async () => {
    if (env.API_KEYS.length === 0) throw new Error('API_KEYS is required.');
    await ensureTmpDir();
    await cleanTmpDirOnStartup();
    await connectMongoDB();
    startMediaWorker();
    app.listen(env.API_PORT, () => {
        console.info(`API REST escuchando en puerto ${env.API_PORT}.`);
    });
};

if (process.env.NODE_ENV !== 'test') {
    start().catch((error) => {
        console.error('No se pudo iniciar el servicio.', error.message);
        process.exit(1);
    });
}
