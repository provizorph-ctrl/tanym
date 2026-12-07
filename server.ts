import requestListener, {
  isExecutedDirectly,
  startLocalServer,
} from './scripts/dev-server';

// Корневая точка входа HTTP-сервера для Vercel (@vercel/backends) и локального запуска.
if (
  !process.env.VERCEL &&
  !process.env.NODE_TEST_CONTEXT &&
  isExecutedDirectly(import.meta.url)
) {
  startLocalServer();
}

export { requestListener } from './scripts/dev-server';
export default requestListener;
