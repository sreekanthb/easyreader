// Client for the background server. Used by the page and by the agent worker.

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function send(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(0, 'offline', 'The background server is not running.');
  }
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({}));
  throw new ApiError(response.status, error?.code ?? `http_${response.status}`,
    error?.message ?? `The server answered with HTTP ${response.status}.`);
}

const jsonRequest = (method, body, signal) => ({
  method,
  signal,
  ...(body !== undefined && {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
});

export async function api(method, path, body, signal) {
  return (await send(path, jsonRequest(method, body, signal))).json();
}

export async function uploadPdf(file) {
  const response = await send('/api/papers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent(file.name) },
    body: file,
  });
  return response.json();
}

export async function downloadPdf(id) {
  return (await send(`/api/papers/${id}/file`, { method: 'GET' })).arrayBuffer();
}

/** Posts `body` and yields the JSON events of the streamed answer. */
export async function* stream(path, body, signal) {
  const response = await send(path, jsonRequest('POST', body, signal));
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const frames = (buffer + value).split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) yield JSON.parse(frame.slice('data: '.length));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
