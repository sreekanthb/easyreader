// Messages between the page and the agent worker.
//   page → worker: {id, type, payload}, without id for notifications; {cancel: id}
//   worker → page: {id, event}*, then {id, result} or {id, error}; {push: type, payload}

/** The page's side. */
export function createAgent(worker) {
  const pending = new Map();
  const handlers = new Map();
  let lastId = 0;

  worker.addEventListener('message', ({ data }) => {
    if (data.push) {
      handlers.get(data.push)?.(data.payload);
      return;
    }
    const request = pending.get(data.id);
    if ('event' in data) {
      request.onEvent(data.event);
      return;
    }
    pending.delete(data.id);
    if (data.error) request.reject(Object.assign(new Error(data.error.message), data.error));
    else request.resolve(data.result);
  });

  function send(type, payload, onEvent) {
    const id = ++lastId;
    const { promise, resolve, reject } = Promise.withResolvers();
    pending.set(id, { resolve, reject, onEvent });
    worker.postMessage({ id, type, payload });
    return { id, promise };
  }

  return {
    call: (type, payload) => send(type, payload, () => {}).promise,
    notify: (type, payload) => worker.postMessage({ type, payload }),
    run(type, payload, onEvent) {
      const { id, promise } = send(type, payload, onEvent);
      return { done: promise, cancel: () => worker.postMessage({ cancel: id }) };
    },
    on: (pushType, handler) => handlers.set(pushType, handler),
  };
}

/** The worker's side: `handlers[type](payload, {emit, signal})`. */
export function serveAgent(scope, handlers) {
  const running = new Map();
  scope.addEventListener('message', async ({ data }) => {
    if (data.cancel !== undefined) {
      running.get(data.cancel)?.abort();
      return;
    }
    const { id, type, payload } = data;
    const controller = new AbortController();
    if (id !== undefined) running.set(id, controller);
    const emit = event => {
      if (!controller.signal.aborted) scope.postMessage({ id, event });
    };
    try {
      const result = await handlers[type](payload, { emit, signal: controller.signal });
      if (id !== undefined) scope.postMessage({ id, result });
    } catch (error) {
      console.error(error);
      if (id !== undefined) {
        const { code = 'internal', message, action = null } = error;
        scope.postMessage({ id, error: { code, message, action } });
      }
    } finally {
      running.delete(id);
    }
  });
}
