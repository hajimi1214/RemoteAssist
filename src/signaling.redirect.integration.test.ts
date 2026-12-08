import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import test from "node:test";
import { SignalingClient } from "./signaling.ts";

const loopback = "127.0.0.1";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, loopback, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string", "expected a TCP loopback listener");
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  server.closeAllConnections();
  await closed;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.once("error", reject);
  });
}

for (const status of [307, 308]) {
  test(`real Node Fetch rejects a cross-origin ${status} login redirect`, { timeout: 10_000 }, async () => {
    const sourceRequests: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];
    const targetRequests: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];
    let targetRequestCount = 0;

    const targetServer = createServer((request, response) => {
      targetRequestCount += 1;
      void readBody(request).then(body => {
        targetRequests.push({ method: request.method, url: request.url, body });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ accessToken: "unexpected-token" }));
      }).catch(error => {
        response.destroy(error);
      });
    });

    let sourceServer: Server | undefined;

    try {
      const targetPort = await listen(targetServer);
      const targetURL = `http://${loopback}:${targetPort}/collect`;

      sourceServer = createServer((request, response) => {
        void readBody(request).then(body => {
          sourceRequests.push({ method: request.method, url: request.url, body });
          response.writeHead(status, { Location: targetURL });
          response.end();
        }).catch(error => {
          response.destroy(error);
        });
      });

      const sourcePort = await listen(sourceServer);
      const sourceURL = `http://${loopback}:${sourcePort}`;
      const signaling = new SignalingClient(sourceURL);

      // Node's test runtime does not set import.meta.env.DEV. Override only the
      // instance URL guard so this transport test can use loopback HTTP while
      // retaining SignalingClient.login() and the real global Fetch implementation.
      Object.defineProperty(signaling, "getBaseURL", { value: () => sourceURL });

      let loginError: unknown;
      try {
        await signaling.login("alice", "test-only-value-42");
      } catch (error) {
        loginError = error;
      }

      assert.ok(loginError instanceof TypeError, "Fetch should reject the redirect response");
      assert.equal(sourceRequests.length, 1, "the source should receive exactly one login request");
      assert.equal(sourceRequests[0].method, "POST");
      assert.equal(sourceRequests[0].url, "/api/v1/auth/login");
      assert.deepEqual(JSON.parse(sourceRequests[0].body), {
        login: "alice",
        password: "test-only-value-42",
      });
      assert.equal(targetRequestCount, 0, "the redirect target must receive no request");
      assert.deepEqual(targetRequests, [], "the redirect target must receive no request body");
    } finally {
      await Promise.all([
        sourceServer ? close(sourceServer) : Promise.resolve(),
        close(targetServer),
      ]);
    }
  });
}
