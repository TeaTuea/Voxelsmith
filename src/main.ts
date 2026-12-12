import './style.css';
import { App } from './ui/App';

const app = new App(document.getElementById('app')!);
// handy for debugging from devtools
(window as unknown as { app: App }).app = app;
