import { useEffect, useState } from 'react';
import { isOnline, onNetworkChange, onPageVisible } from './platform';

type ConnectionStatus = 'offline' | 'connecting' | 'connected' | 'reconnecting';

const statusText: Record<ConnectionStatus, string> = {
  offline: '离线，仅可查看。',
  connecting: '正在连接实时同步…',
  connected: '实时同步已连接。',
  reconnecting: '实时同步已断开，正在重连…',
};

export function useNoteConnection(
  token: string | undefined, renewAccess: (token: string) => Promise<string>, requestSync: () => void,
) {
  const [online, setOnline] = useState(isOnline);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');

  useEffect(() => {
    if (!token) return;
    const currentToken = token;
    let socket: WebSocket | undefined;
    let retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let retryDelay = 1000;
    let renewOnConnect = false;
    let renewing = false;
    let stopped = false;

    function cancelRetry() {
      globalThis.clearTimeout(retryTimer);
      retryTimer = undefined;
    }

    function closeSocket() {
      if (!socket) return;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      socket = undefined;
    }

    function retry() {
      if (stopped || !isOnline()) return;
      setStatus('reconnecting');
      retryTimer = globalThis.setTimeout(() => {
        retryTimer = undefined;
        void connect();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15_000);
    }

    async function connect() {
      if (stopped || !isOnline() || socket || renewing) return;
      if (renewOnConnect) {
        renewing = true;
        try {
          if (await renewAccess(currentToken) !== currentToken) return;
          renewOnConnect = false;
        } catch {
          retry();
          return;
        } finally {
          renewing = false;
        }
        if (stopped || !isOnline()) return;
      }
      const connection = new WebSocket(new URL('/api/events/stream', globalThis.location.href));
      socket = connection;
      connection.onopen = () => connection.send(currentToken);
      connection.onmessage = ({ data }) => {
        if (data === 'ready') {
          retryDelay = 1000;
          setStatus('connected');
          requestSync();
        } else if (data === 'notes.changed') {
          requestSync();
        }
      };
      connection.onerror = () => {
        closeSocket();
        if (isOnline()) retry();
        else setStatus('offline');
      };
      connection.onclose = ({ code }) => {
        socket = undefined;
        renewOnConnect = code === 4401;
        if (isOnline()) retry();
        else setStatus('offline');
      };
    }

    function catchUp() {
      if (!isOnline()) return;
      requestSync();
      cancelRetry();
      void connect();
    }

    function becameOnline() {
      setOnline(true);
      if (!socket) setStatus('reconnecting');
      catchUp();
    }

    function becameOffline() {
      setOnline(false);
      setStatus('offline');
      cancelRetry();
      closeSocket();
    }

    const unsubscribeNetwork = onNetworkChange(becameOnline, becameOffline);
    const unsubscribeVisibility = onPageVisible(catchUp);
    if (isOnline()) {
      setOnline(true);
      setStatus('connecting');
      void connect();
    } else {
      becameOffline();
    }

    return () => {
      stopped = true;
      cancelRetry();
      closeSocket();
      unsubscribeNetwork();
      unsubscribeVisibility();
    };
  }, [token, renewAccess, requestSync]);

  return { online: Boolean(token) && online, status: statusText[token ? status : 'offline'] };
}
