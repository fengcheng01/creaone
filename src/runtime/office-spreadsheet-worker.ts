import { parentPort, workerData } from 'node:worker_threads';
import { ApiError, apiError } from '../shared/errors.ts';
import { parseSpreadsheetBytesSafe } from '../tools/spreadsheet-reader.ts';

try {
  const { bytes, extension, sheet, maxRows }: {
    bytes: Uint8Array; extension: '.xlsx'; sheet?: string; maxRows: number;
  } = workerData;
  const value = await parseSpreadsheetBytesSafe(bytes, extension, sheet, maxRows);
  parentPort!.postMessage({ ok: true, value });
} catch (error) {
  const normalized = apiError(error);
  parentPort!.postMessage({
    ok: false,
    code: error instanceof ApiError ? error.code : normalized.code,
    message: normalized.message,
  });
}
