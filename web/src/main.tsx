/// <reference types="vite/client" />

import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './app';
import { registerServiceWorker } from './platform';
import { applyUiThemeConfig, readStoredUiThemeConfig } from './theme-preset';
import './theme.css';
import './devices.css';
import './workspace.css';

applyUiThemeConfig(readStoredUiThemeConfig(), false);

const container = document.getElementById('root');
if (!container) {
  throw new Error('找不到 #root 挂载点，index.html 被改坏了');
}

createRoot(container).render(<BrowserRouter><App /></BrowserRouter>);

if (import.meta.env.PROD && import.meta.env.MODE !== 'desktop') {
  void registerServiceWorker().catch(() => {
    console.warn('网页离线缓存未能启用。');
  });
}
