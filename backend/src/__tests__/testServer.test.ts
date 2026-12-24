/**
 * Where supertest starts the server of a test. It calls 127.0.0.1, so the
 * server must listen there: on macOS a server on every interface can be given a
 * port that another program holds on 127.0.0.1, and that program then answers
 * the test (#717).
 *
 * @author Luca Ostinelli
 */

import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';

it('starts the server of a test on the address the request goes to', async () => {
  const server = http.createServer((_req, res) => res.end((server.address() as AddressInfo).address));
  expect((await request(server).get('/')).text).toBe('127.0.0.1');
});
