import type { BrowserPlayerSession } from '../application/playerSession';
import { compressGameSave, expandGameSave } from '../application/publicSaveFormat';

type CodecRequest = { kind: 'compress'; session: BrowserPlayerSession } | { kind: 'expand'; bytes: ArrayBuffer };
type CodecResponse = { ok: true; result: ArrayBuffer | BrowserPlayerSession } | { ok: false; error: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CodecRequest>) => void) | null;
  postMessage: (response: CodecResponse, transfer?: Transferable[]) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    const result = data.kind === 'compress' ? await compressGameSave(data.session) : await expandGameSave(data.bytes);
    scope.postMessage({ ok: true, result }, result instanceof ArrayBuffer ? [result] : []);
  } catch (error) {
    scope.postMessage({ ok: false, error: error instanceof Error ? error.message : 'Unable to process the save.' });
  }
};
