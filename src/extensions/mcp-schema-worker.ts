import { parentPort } from "node:worker_threads";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/client";

// Untrusted schemas may contain expensive regular expressions or recursive refs.
// The host owns a deadline and can terminate this thread without blocking its UI.
parentPort?.once("message", (request: { schemas: JsonSchemaType[]; value?: unknown; validate: boolean }) => {
  try {
    const provider = new AjvJsonSchemaValidator();
    const validators = request.schemas.map((schema) => provider.getValidator(schema));
    const valid = !request.validate || validators.every((validator) => validator(request.value).valid);
    parentPort?.postMessage({ ok: true, valid });
  } catch {
    parentPort?.postMessage({ ok: false, valid: false });
  } finally {
    parentPort?.close();
  }
});
