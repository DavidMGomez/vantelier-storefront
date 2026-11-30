/** El cuerpo superó el máximo de bytes permitido para la ruta. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("Solicitud demasiado grande.");
  }
}

/**
 * Lee el cuerpo como texto UTF-8 contando bytes mientras llega, sin depender
 * de Content-Length: corta la lectura en cuanto supera `maxBytes`.
 */
export async function readLimitedText(
  request: Request,
  maxBytes: number,
): Promise<string> {
  if (!request.body) return "";
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body.cancel().catch(() => {});
    throw new BodyTooLargeError();
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
