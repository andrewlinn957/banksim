import { useEffect, useRef, useState } from 'react';
import type { BrowserPlayerSession } from '../application/playerSession';
import type { LoadedBrowserSession } from '../application/productionReplaySave';
import type { SparseMonth } from '../application/replaySavePrototype';
import { createOnlineSave, loadOnlineSave, onlineSavesAvailable } from '../ui/publicSaveClient';

export default function SaveCodeDialog({ mode, session, sparse, onClose, onRestore }: {
  mode: 'save' | 'load'; session: BrowserPlayerSession; sparse?: SparseMonth[]; onClose: () => void; onRestore: (session: LoadedBrowserSession) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  const submit = async () => {
    setError(''); setBusy(true);
    try {
      if (mode === 'save') setCode(await createOnlineSave(session, sparse));
      else onRestore(await loadOnlineSave(code));
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to complete the save request.'); }
    finally { setBusy(false); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); setCopied(true); }
    catch { ref.current?.querySelector('input')?.select(); setError('Select and copy the code manually.'); }
  };
  return <dialog ref={ref} className="save-code-dialog" aria-labelledby="save-code-title" onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2 id="save-code-title">{mode === 'save' ? 'Generate save code' : 'Load save code'}</h2>
    {mode === 'save'
      ? <p>Create an online save of your current game. Anyone with its code can load it. It expires after 365 days.</p>
      : <p>Enter a code to restore a saved bank. Loading replaces your browser autosave after confirmation.</p>}
    {!onlineSavesAvailable && <p role="status">Online save codes are unavailable until the save service is configured. Browser autosave still works.</p>}
    {mode === 'load' || code ? <label>Save code<input value={code} readOnly={mode === 'save'} onChange={event => setCode(event.target.value)} placeholder="BS-XXXX-XXXX-XXXX-XXXX-XXXX" autoComplete="off" spellCheck={false} maxLength={64}/></label> : null}
    {error && <p role="alert">{error}</p>}
    <div className="save-code-actions">
      {mode === 'save' && code ? <button className="button primary" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy code'}</button>
        : <button className="button primary" disabled={busy || !onlineSavesAvailable || (mode === 'load' && !code.trim())} onClick={() => void submit()}>{busy ? (mode === 'load' ? 'Restoring game…' : 'Preparing save…') : mode === 'save' ? 'Generate code' : 'Load game'}</button>}
      <button className="button" disabled={busy} onClick={onClose}>Close</button>
    </div>
  </dialog>;
}
