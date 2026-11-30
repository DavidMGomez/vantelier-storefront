import { describe, expect, it } from "vitest";
import {
  BodyTooLargeError,
  readLimitedText,
} from "../src/shared/http/read-limited-body";

const encoder = new TextEncoder();

/** Cuerpo enviado por partes y sin Content-Length, como un envío chunked. */
function chunked(chunks: string[]) {
  let pulled = 0;
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled < chunks.length)
        controller.enqueue(encoder.encode(chunks[pulled++]));
      else controller.close();
    },
    cancel() {
      canceled = true;
    },
  });
  const request = new Request("http://localhost/api", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  return {
    request,
    pulled: () => pulled,
    canceled: () => canceled,
  };
}

describe("lectura de cuerpos con límite de bytes", () => {
  it("devuelve el texto cuando el cuerpo cabe en el límite", async () => {
    const { request } = chunked(['{"a":', '"b"}']);
    expect(request.headers.get("content-length")).toBeNull();
    await expect(readLimitedText(request, 9)).resolves.toBe('{"a":"b"}');
  });
  it("corta la lectura apenas supera el límite, sin leer el resto", async () => {
    const stream = chunked(["x".repeat(6), "x".repeat(6), "x".repeat(6)]);
    await expect(readLimitedText(stream.request, 10)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
    expect(stream.pulled()).toBeLessThan(3);
    expect(stream.canceled()).toBe(true);
  });
  it("cuenta bytes y no caracteres", async () => {
    // "ñ" ocupa 2 bytes en UTF-8: 5 caracteres son 10 bytes.
    await expect(
      readLimitedText(chunked(["ñññññ"]).request, 9),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
    await expect(readLimitedText(chunked(["ñññññ"]).request, 10)).resolves.toBe(
      "ñññññ",
    );
  });
  it("une caracteres multibyte partidos entre fragmentos", async () => {
    const bytes = encoder.encode("añb");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    });
    const request = new Request("http://localhost/api", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    await expect(readLimitedText(request, 10)).resolves.toBe("añb");
  });
  it("devuelve texto vacío sin cuerpo", async () => {
    await expect(
      readLimitedText(new Request("http://localhost/api"), 10),
    ).resolves.toBe("");
  });
});
