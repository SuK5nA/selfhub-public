import websocket, { type WebSocket } from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { verifyAccessToken } from './auth.js';

export function registerEventStream(app: FastifyInstance) {
  const subscribers = new Map<WebSocket, number>();

  app.register(websocket, { options: { maxPayload: 256 * 1024 } });
  app.register(async (scope) => {
    scope.get('/api/events/stream', {
      websocket: true,
      async preValidation(request, reply) {
        if (request.headers.origin !== request.protocol + '://' + request.host) {
          return reply.code(403).send({ ok: false, error: { code: 'invalid_origin', message: '连接来源无效' } });
        }
      },
    }, (socket, request) => {
      const closeUnauthorized = () => socket.close(4401, 'Unauthorized');
      let deadline = setTimeout(closeUnauthorized, 5000);
      socket.on('error', () => socket.terminate());
      socket.on('message', (data) => {
        if (Buffer.byteLength(data.toString()) > 4096) socket.close(1009, 'Message too large');
      });
      socket.once('close', () => {
        clearTimeout(deadline);
        subscribers.delete(socket);
      });
      socket.once('message', async (data, isBinary) => {
        try {
          if (socket.readyState !== socket.OPEN) return;
          const access = isBinary ? undefined : await verifyAccessToken(data.toString());
          if (socket.readyState !== socket.OPEN) return;
          if (!access || access.expiresAt <= Date.now()) return closeUnauthorized();
          clearTimeout(deadline);
          deadline = setTimeout(closeUnauthorized, access.expiresAt - Date.now());
          subscribers.set(socket, access.expiresAt);
          socket.send('ready');
        } catch {
          request.log.warn('事件通知鉴权失败');
          socket.close(1011, 'Authentication failed');
        }
      });
    });
  });

  return function notifyNotesChanged() {
    const now = Date.now();
    for (const [socket, expiresAt] of subscribers) {
      if (socket.readyState !== socket.OPEN || expiresAt <= now) continue;
      try {
        if (socket.bufferedAmount > 16_384) {
          socket.terminate();
          continue;
        }
        socket.send('notes.changed', (error) => { if (error) socket.terminate(); });
      } catch {
        // 通知失败不能改变已提交动作的 HTTP 返回结果。
        socket.terminate();
      }
    }
  };
}
