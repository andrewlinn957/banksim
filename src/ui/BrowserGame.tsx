import { Component, useEffect, useState, type ReactNode } from 'react';
import App from '../App';
import type { LoadedBrowserSession } from '../application/productionReplaySave';
import { loadBrowserGame } from './browserAutosave';

class GameRecovery extends Component<{ children: ReactNode; onNew: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <section className="browser-save-recovery"><h1>Unable to open saved game</h1><p>The saved game may be incompatible with this version of BankSim.</p><button className="button" onClick={this.props.onNew}>Start new game</button></section>;
  }
}

export default function BrowserGame() {
  const [game, setGame] = useState<{ loaded: boolean; session?: LoadedBrowserSession; error?: boolean; generation: number }>({ loaded: false, generation: 0 });
  useEffect(() => {
    let active = true;
    void loadBrowserGame().then(
      session => { if (active) setGame({ loaded: true, session, generation: 0 }); },
      () => { if (active) setGame({ loaded: true, error: true, generation: 0 }); },
    );
    return () => { active = false; };
  }, []);
  const startNew = () => {
    if (window.confirm('Start a new game? This replaces the existing browser autosave if storage is available.')) {
      setGame(previous => ({ loaded: true, generation: previous.generation + 1 }));
    }
  };
  if (!game.loaded) return <section className="browser-save-recovery" role="status">Opening BankSim…</section>;
  if (game.error) return <section className="browser-save-recovery"><h1>Unable to read browser autosave</h1><p>Browser storage may be unavailable or the save may be incompatible. Start a new game to continue, or reload to retry.</p><button className="button" onClick={startNew}>Start new game</button></section>;
  return <GameRecovery key={game.generation} onNew={startNew}>
    <App initialSession={game.session} onRestore={session => setGame(previous => ({ loaded: true, session, generation: previous.generation + 1 }))}/>
  </GameRecovery>;
}
