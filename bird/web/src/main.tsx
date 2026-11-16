import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SpeakerPage } from './pages/SpeakerPage';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>{location.pathname.startsWith('/speaker') ? <SpeakerPage /> : <App />}</StrictMode>,
);
