/**
 * A server of the outside world, such as an identity provider or the receiver
 * of a webhook, for the specs that need one.
 *
 * @author Luca Ostinelli
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';

type Answer = (request: { url: URL; headers: IncomingMessage['headers']; body: string }, response: ServerResponse) => void;

/** Starts it on a free port. `E2E_HOST` is where a backend in a container finds this machine. */
export async function startOutsideServer(answer: Answer): Promise<{ origin: string; stop: () => void }> {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    answer({ url: new URL(request.url!, 'http://outside'), headers: request.headers, body }, response);
  });
  const host = process.env.E2E_HOST ?? '127.0.0.1';
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return {
    origin: `http://${host}:${(server.address() as AddressInfo).port}`,
    stop: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
