import { parentPort } from 'node:worker_threads';
import { createLanePilotHandler } from './lane-pilot.mts';

if (parentPort) {
  const port = parentPort;
  const receive = createLanePilotHandler(
    (message) => port.postMessage(message),
    () => {
      port.off('message', receive);
      port.close();
    },
  );
  port.on('message', receive);
}
