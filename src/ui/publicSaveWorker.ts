import type { BrowserPlayerSession } from '../application/playerSession';
import { encodeProductionSave, decodeProductionSave, type LoadedBrowserSession } from '../application/productionReplaySave';
import type { SparseMonth } from '../application/replaySavePrototype';

type CodecRequest = { kind: 'compress'; session: BrowserPlayerSession; sparse?: SparseMonth[] } | { kind: 'expand'; bytes: ArrayBuffer };
type CodecResponse = { ok: true; result: ArrayBuffer | LoadedBrowserSession } | { ok: false; error: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CodecRequest>) => void) | null;
  postMessage: (response: CodecResponse, transfer?: Transferable[]) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    const result = data.kind === 'compress' ? await encodeProductionSave(data.session, data.sparse) : await decodeProductionSave(data.bytes);
    scope.postMessage({ ok: true, result }, result instanceof ArrayBuffer ? [result] : []);
  } catch (error) {
    scope.postMessage({ ok: false, error: error instanceof Error ? error.message : 'Unable to process the save.' });
  }
};
