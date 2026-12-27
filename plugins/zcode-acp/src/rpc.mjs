// Newline-delimited JSON-RPC peer used on both sides of the bridge.
//
// ACP (the Clowder Host side) speaks JSON-RPC 2.0 and expects the "jsonrpc" member.
// ZCode Protocol uses the same request/response/notification shapes, but its strict
// schemas reject any message that carries "jsonrpc" (-32600 "Invalid ZCode Protocol
// message"), so outgoing messages are written per dialect.

export const RPC = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  TIMEOUT: -32098,
  CLOSED: -32099,
});

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function toWireError(error) {
  if (error instanceof RpcError) {
    return { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) };
  }
  return { code: RPC.INTERNAL, message: error instanceof Error ? error.message : String(error) };
}

export class NdjsonPeer {
  #writable;
  #dialect;
  #label;
  #onRequest;
  #onNotification;
  #log;
  #idPrefix;
  #pending = new Map();
  #nextId = 1;
  #buffer = '';
  #closed = false;
  #closeReason;
  #closeListeners = [];

  /**
   * @param {object} options
   * @param {import('node:stream').Readable} options.readable
   * @param {import('node:stream').Writable} options.writable
   * @param {'acp' | 'zcode'} options.dialect
   * @param {string} options.label used in logs and close errors
   * @param {(method: string, params: any, id: unknown) => Promise<unknown>} [options.onRequest]
   * @param {(method: string, params: any) => void} [options.onNotification]
   * @param {(line: string) => void} [options.log]
   * @param {string} [options.idPrefix] prefix for outgoing request ids (string ids when set)
   */
  constructor({ readable, writable, dialect, label, onRequest, onNotification, log, idPrefix }) {
    if (dialect !== 'acp' && dialect !== 'zcode') throw new TypeError(`unknown dialect: ${dialect}`);
    this.#writable = writable;
    this.#dialect = dialect;
    this.#label = label;
    this.#onRequest = onRequest ?? (async (method) => {
      throw new RpcError(RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
    });
    this.#onNotification = onNotification ?? (() => {});
    this.#log = log ?? (() => {});
    this.#idPrefix = idPrefix;
    readable.setEncoding('utf8');
    readable.on('data', (chunk) => this.#ingest(chunk));
    readable.on('end', () => this.close('input ended'));
    readable.on('error', (error) => this.close(`input error: ${error.message}`));
    writable.on?.('error', (error) => this.close(`output error: ${error.message}`));
  }

  get closed() {
    return this.#closed;
  }

  get closeReason() {
    return this.#closeReason;
  }

  /** Send a request; resolves with `result`, rejects with RpcError on an error response. */
  request(method, params = {}, { timeoutMs = 0 } = {}) {
    if (this.#closed) {
      return Promise.reject(new RpcError(RPC.CLOSED, `${this.#label} connection closed: ${this.#closeReason}`));
    }
    const id = this.#idPrefix ? `${this.#idPrefix}${this.#nextId++}` : this.#nextId++;
    return new Promise((resolve, reject) => {
      let timer;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new RpcError(RPC.TIMEOUT, `${this.#label} ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.#pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#send({ id, method, params });
    });
  }

  notify(method, params = {}) {
    this.#send({ method, params });
  }

  onClose(listener) {
    if (this.#closed) listener(this.#closeReason);
    else this.#closeListeners.push(listener);
  }

  close(reason = 'closed') {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeReason = reason;
    const error = new RpcError(RPC.CLOSED, `${this.#label} connection closed: ${reason}`);
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const listener of this.#closeListeners.splice(0)) listener(reason);
  }

  #send(message) {
    if (this.#closed || this.#writable.destroyed || this.#writable.writableEnded) return false;
    const wire = this.#dialect === 'acp' ? { jsonrpc: '2.0', ...message } : message;
    this.#writable.write(`${JSON.stringify(wire)}\n`);
    return true;
  }

  #ingest(chunk) {
    this.#buffer += chunk;
    let newline;
    while ((newline = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) this.#dispatch(line);
    }
  }

  #dispatch(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.#log(`${this.#label}: ignoring unparseable line (${error.message}): ${line.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.#log(`${this.#label}: ignoring non-object message`);
      return;
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (typeof message.method === 'string') {
      if (hasId) void this.#answer(message);
      else this.#notify(message);
      return;
    }
    if (hasId) {
      const pending = this.#pending.get(message.id);
      if (!pending) {
        this.#log(`${this.#label}: response for unknown id ${JSON.stringify(message.id)}`);
        return;
      }
      this.#pending.delete(message.id);
      if (message.error) {
        const { code = RPC.INTERNAL, message: text = 'Unknown error', data } = message.error;
        pending.reject(new RpcError(code, text, data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    this.#log(`${this.#label}: ignoring message without method or id`);
  }

  async #answer(message) {
    try {
      const result = await this.#onRequest(message.method, message.params ?? {}, message.id);
      this.#send({ id: message.id, result: result ?? null });
    } catch (error) {
      this.#send({ id: message.id, error: toWireError(error) });
    }
  }

  #notify(message) {
    try {
      this.#onNotification(message.method, message.params ?? {});
    } catch (error) {
      this.#log(`${this.#label}: notification handler for ${message.method} failed: ${error.message}`);
    }
  }
}
