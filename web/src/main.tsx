import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';
import './workbench-ux.css';
import './testing/testing.css';
import './auth/auth.css';

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
