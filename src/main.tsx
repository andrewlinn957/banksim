import React from 'react';
import ReactDOM from 'react-dom/client';
import BrowserGame from './ui/BrowserGame';
import './styles.css';
import './capitalDashboard.css';
import './capitalDashboardTooltips.css';
import './lcrResponsive.css';
import './pokaYoke.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element not found');
}

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <BrowserGame />
  </React.StrictMode>
);
