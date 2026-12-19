import { parentPort, workerData } from 'node:worker_threads';
import { ApiError, apiError } from '../shared/errors.ts';
import { parseDocumentBytesSafe } from '../tools/document-reader.ts';

try {
  const { bytes, extension, maxChars }: {
    bytes: Uint8Array; extension: '.docx' | '.pdf'; maxChars: number;
  } = workerData;
  const value = await parseDocumentBytesSafe(bytes, extension, maxChars);
  parentPort!.postMessage({ ok: true, value });
} catch (error) {
  const normalized = apiError(error);
  parentPort!.postMessage({
    ok: false,
    code: error instanceof ApiError ? error.code : normalized.code,
    message: normalized.message,
  });
}
